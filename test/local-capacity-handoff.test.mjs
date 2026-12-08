import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMainConnection} from '../src/runtime/providers/main-connection.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {DatabaseSync} from 'node:sqlite';

// Deterministic protocol fixture: this is not Qwen quality, tokenizer or GPU evidence.
const original='Implement the complete answer=42 deliverable, verify it, preserve the original user requirements, and finish with its artifact receipt.';
const bad='export const answer=7;\r\n',good='export const answer=42;\r\n';
const failure='head\r\n'+'x'.repeat(9000)+'\r\nOMITTED FAILURE: expected answer 42, got 7\r\n'+'y'.repeat(9000)+'\r\nend';
function result(packet){return JSON.parse(packet.messages.findLast(m=>m.role==='tool').content);}
function reply(res,name,args,id){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({model:'Qwen3.8-27B',
 usage:{prompt_tokens:1000,completion_tokens:20,total_tokens:1020},choices:[name===null?{finish_reason:'stop',message:{role:'assistant',content:args}}:{finish_reason:'tool_calls',message:{role:'assistant',content:null,
 tool_calls:[{id:'tool-'+id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));}
async function setup(t,{enabled=true,initialPressure=false,onPlan,authorize}={}){
 const packets=[],errors=[],counts=[],state={old:'artifact-old'};
 const server=createServer(async(req,res)=>{try{
  const chunks=[];for await(const c of req)chunks.push(c);
  if(req.url==='/apply-template'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({prompt:'fixture'}));return;}
  // The adapter independently recounts before transport. Match the deterministic host
  // override's normal 1000-token packet; pressure packets stop before this endpoint.
  if(req.url==='/tokenize'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({tokens:Array(1000).fill(1)}));return;}
  const packet=JSON.parse(Buffer.concat(chunks));packets.push(packet);const step=packets.length;
  let name,args;
  switch(step){
   case 1:name='read_files';args={paths:['code.mjs']};break;
   case 2:assert.equal(result(packet).files[0].text,'export const answer=0;\r\n');name='write_files';args={files:[{path:'code.mjs',content:bad}]};break;
   case 3:
    // The first write failed its check, so nothing was written; the capacity stop rotated to a fresh context.
    assert.match(JSON.stringify(packet),/host-capacity-receipts-1/);assert.match(JSON.stringify(packet),/work_history/);
    assert.ok(JSON.stringify(packet).includes(original));assert.ok(!JSON.stringify(packet).includes('OMITTED FAILURE'));
    name='read_files';args={paths:['code.mjs']};break;
   case 4:assert.equal(result(packet).files[0].text,'export const answer=0;\r\n');name='write_files';args={files:[{path:'code.mjs',content:good}]};break;
   case 5:assert.deepEqual(result(packet).written,['code.mjs']);name=null;args='Checked complete deliverable.';break;
   default:throw Error('unexpected extra transport '+step);
  }
  reply(res,name,args,step);
 }catch(error){errors.push(error);res.writeHead(500);res.end(String(error));}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const directory=mkdtempSync(join(tmpdir(),'mira-local-capacity-')),root=join(directory,'project');mkdirSync(root);
 writeFileSync(join(root,'code.mjs'),'export const answer=0;\r\n');writeFileSync(join(root,'test.mjs'),'fixed test source');
 const connection=createMainConnection({provider:'local-openai',localMain:{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,
  model:'Qwen3.8-27B',contextWindow:98304,maxTokens:98304,reasoning:'xhigh',sampling:'qwen3.8-official-v1',
  generation:{mode:'adaptive',minOutputTokens:16384},thinkingBudget:{mode:'qwen3.8-adaptive-v1',thinkingRatio:0.5,maxThinkingTokens:16384,minVisibleTokens:8192}}});
 let checks=0,latest,service;
 const localContextCounter={...connection.localContextCounter,count:async context=>{
  const failedVerify=context.messages.some(m=>m.role==='toolResult'&&m.toolName==='write_files'&&m.content.some(b=>b.type==='text'&&/"result":"failed"/.test(b.text)));
  const inputTokens=initialPressure||failedVerify?98304:1000;counts.push({context:structuredClone(context),inputTokens});return inputTokens;
 }};
 const options={directory:join(directory,'main'),workId:'local',...connection,localContextCounter,connectionProfile:connection.configIdentity,
  thinking:'xhigh',sources:[],...(enabled?{localCapacityRecovery:{mode:'host-receipts-v1'}}:{}),
  grant:{id:'local-capacity-fixture',provider:'local-openai',model:'Qwen3.8-27B',maxCalls:30,expiresAt:Date.now()+60000},
  workspace:{root,files:['code.mjs','test.mjs'],writablePaths:['code.mjs'],execution:'trusted-local',
   checks:[{id:'test',description:'fixture checks answer',executable:process.execPath,args:['test.mjs'],timeoutMs:5000}]},
  checkRunner:async(_profile,scratch)=>{checks++;const content=readFileSync(join(scratch,'code.mjs'),'utf8');
   assert.equal(content,checks===1?bad:good);return checks===1?{state:'failed',exitCode:1,stdout:failure,stderr:'',wallMs:1}:
    {state:'passed',exitCode:0,stdout:'passed',stderr:'',wallMs:1};},
  ...(authorize?{authorize:async signal=>{await authorize(signal,latest,packets);return connection.authorize(signal);}}:{})};
// Old stored rows of the retired stage/verify tools: a staged candidate and failed/unconfirmed check receipts.
 // They are read-only history and must not block capacity rotation; Main retires the staged row whenever the work opens.
 const seeded=await openMain(options),oldBinding=seeded.binding;
 try{
  seeded.journal.fixed('checks:local:1:old-failed',{id:'old-failed',publicationId:'artifact-old',binding:oldBinding,profileId:'test',state:'failed',result:{state:'failed',exitCode:1,stdout:'old failure',stderr:''}});
  seeded.journal.fixed('checks:local:1:old-unknown',{id:'old-unknown',publicationId:'artifact-old',binding:oldBinding,profileId:'test',state:'unconfirmed',result:{state:'unconfirmed',exitCode:null,stdout:'',stderr:''}});
 }finally{await seeded.close();}
 const seedDb=new DatabaseSync(join(directory,'main','work.sqlite'));
 try{const plan={id:'artifact-old',binding:oldBinding,root,changes:[{path:'code.mjs',beforeHash:'a'.repeat(64),content:bad}]};
  seedDb.prepare('INSERT INTO mira_publications (id,workId,revision,plan,state,evidence) VALUES (?,?,?,?,?,?)').run(plan.id,'local',1,JSON.stringify(plan),'staged',null);}finally{seedDb.close();}
 const serviceOptions={inboxFile:join(directory,'inbox.sqlite'),openWork:async()=>{
  latest=await openMain(options);if(onPlan){const saved=latest.planContinuation.bind(latest);latest.planContinuation=phase=>{
   const plan=saved(phase);if(plan?.change.capacity)onPlan(latest,plan);return plan;};}return latest;
 }};
 service=new MainService(serviceOptions);
 t.after(async()=>{await service.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(directory,{recursive:true,force:true});});
 return {options,packets,errors,counts,state,root,get latest(){return latest;},get service(){return service;},get checks(){return checks;},
  async submit(){const item=await service.submit('chat','original','local',original,1);await service.waitForIdle();return service.inbox.get(item.id);},
  async reopen(){await service.close();service=new MainService(serviceOptions);}};
}

test('local service recovers a failed write check in fresh capacity context, with old stored rows present, and delivers whole root exactly once',{timeout:20000},async t=>{
 const f=await setup(t),item=await f.submit();assert.deepEqual(f.errors,[]);assert.equal(item.state,'answered',JSON.stringify({item,status:await f.service.status('local')}));
 assert.equal(f.packets.length,5);assert.equal(f.checks,2);assert.equal(readFileSync(join(f.root,'code.mjs'),'utf8'),good);
 assert.equal(f.latest.authority.publication(f.state.old).state,'discarded');assert.equal(f.latest.authority.publication(f.state.old).changes[0].content,bad);
 assert.equal(f.latest.journal.entries('workspace-write:local:').length,1);assert.equal(item.message,original);assert.equal(item.binding.revision,1);
 assert.equal(f.latest.binding.revision,2);assert.equal(f.latest.journal.workInputs('local',3)[0].origin,'user');
 assert.equal(f.latest.journal.workInputs('local',3)[1].origin,'host-continuation');assert.equal(f.latest.originalInput(item.id,1).message,original);
 const stops=f.latest.journal.entries('capacity-stop:local:'),snapshots=f.latest.journal.entries('capacity-snapshot:local:');
 assert.equal(stops.length,1);assert.equal(snapshots.length,1);assert.equal(stops[0].reservationAbsent,true);assert.equal(stops[0].executionDrained,true);
 assert.equal(f.latest.journal.calls().some(c=>c.id.startsWith(stops[0].generationPrefix)),false);
 assert.equal(f.latest.journal.calls().length,5);assert.ok(f.latest.journal.calls().every(c=>c.state==='completed'));
 const receipts=f.latest.journal.entries('checks:local:');assert.equal(receipts.length,2); // only the two old stored receipts; checks no longer journal receipts
 const before={calls:f.latest.journal.calls(),checks:receipts,history:f.latest.authority.publicationHistory('local')};
 assert.equal((await f.service.submit('chat','original','local',original,1)).state,'answered');await f.service.waitForIdle();await f.reopen();
 assert.equal((await f.service.submit('chat','original','local',original,1)).state,'answered');await f.service.waitForIdle();
 assert.equal(f.packets.length,5);assert.equal(f.checks,2);assert.deepEqual(f.latest.journal.calls(),before.calls);
 assert.deepEqual(f.latest.journal.entries('checks:local:'),before.checks);assert.deepEqual(f.latest.authority.publicationHistory('local'),before.history);
});

test('first packet pressure records one unsent stop and never rotates empty contexts',{timeout:10000},async t=>{
 const f=await setup(t,{initialPressure:true}),item=await f.submit();assert.equal(item.state,'blocked');assert.equal(f.packets.length,0);assert.equal(f.checks,0);
 assert.equal(f.latest.binding.revision,1);assert.equal(f.latest.journal.entries('capacity-stop:local:').length,1);
 assert.equal(f.latest.journal.entries('capacity-snapshot:local:').length,0);assert.deepEqual(f.latest.journal.calls(),[]);
 await f.reopen();await f.service.submit('chat','original','local',original,1);await f.service.waitForIdle();
 assert.equal(f.packets.length,0);assert.equal(f.latest.journal.entries('capacity-stop:local:').length,1);assert.equal(f.latest.binding.revision,1);
});

test('disabled recovery retains legacy blocking without stop or snapshot',{timeout:10000},async t=>{
 const f=await setup(t,{enabled:false}),item=await f.submit();assert.equal(item.state,'blocked');assert.equal(f.packets.length,2);assert.equal(f.checks,1);
 assert.equal(f.latest.binding.revision,1);assert.equal(f.latest.authority.publication(f.state.old).state,'discarded');
 assert.deepEqual(f.latest.journal.entries('capacity-stop:local:'),[]);assert.deepEqual(f.latest.journal.entries('capacity-snapshot:local:'),[]);
 assert.deepEqual(f.latest.journal.entries('continuation:local:'),[]);
});

test('owner stop during successor authorization prevents transport and preserves not-started accounting across reopen',{timeout:10000},async t=>{
 let entered;const ready=new Promise(resolve=>{entered=resolve;});
 const f=await setup(t,{authorize:async(signal,main)=>{
  if(main.binding.revision===2){entered();await new Promise((resolve,reject)=>{
   if(signal?.aborted)reject(Error('aborted'));else signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  });}return {apiKey:'fixture'};
 }});
 const item=await f.service.submit('chat','original','local',original,1);
 await Promise.race([ready,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('successor authorization not reached')),3000);timer.unref();})]);
 await f.service.stopWork('local');await f.service.waitForIdle();assert.equal(f.service.inbox.get(item.id).state,'blocked');
 assert.equal(f.packets.length,2);assert.equal(f.checks,1);assert.equal(f.latest.binding.revision,2);
 assert.equal(f.latest.authority.publication(f.state.old).state,'discarded');assert.equal(f.latest.journal.calls().at(-1).state,'not-started');
 const calls=f.latest.journal.calls();await f.reopen();f.service.resumeWork('local');
 await f.service.submit('chat','original','local',original,1);await f.service.waitForIdle();
 assert.equal(f.packets.length,2);assert.equal(f.checks,1);assert.deepEqual(f.latest.journal.calls(),calls);
});

for(const tamper of ['snapshot','check','input','sources'])test('capacity '+tamper+' tamper after saved plan prevents successor transport',{timeout:10000},async t=>{
 let changed=false;
 const f=await setup(t,{onPlan(main,plan){if(changed)return;changed=true;
  if(tamper==='snapshot'){
   const key='capacity-snapshot:local:'+plan.change.capacity.snapshotId;main.journal.put(key,{...main.journal.get(key),transcript:'forged'});
  }else if(tamper==='check'){
   const receipt=main.journal.entries('checks:local:')[0];main.journal.put('checks:local:1:'+receipt.id,{...receipt,result:{...receipt.result,stdout:'forged'}}); // an old stored receipt
  }else if(tamper==='input')main.journal.put('input:conversation:local:1:'+plan.previousRequestId,{message:'forged new requirements'});
  else writeFileSync(join(f.root,'code.mjs'),'externally changed before advance');
 }});
 const item=await f.submit();assert.equal(changed,true);assert.equal(item.state,'blocked');assert.deepEqual(f.errors,[]);
 assert.equal(f.packets.length,2);assert.equal(f.checks,1);assert.equal(f.latest.binding.revision,1);
 assert.equal(f.latest.authority.publication(f.state.old).state,'discarded');assert.equal(f.latest.journal.calls().length,2);
 assert.ok(f.latest.journal.calls().every(c=>c.state==='completed'));
});

test('owner amendment between committed plan and advance fences the stale capacity successor',{timeout:10000},async t=>{
 let changed=false;const f=await setup(t,{onPlan(main){if(!changed){changed=true;main.authority.amend('local',1);}}});
 const item=await f.submit();assert.equal(item.state,'blocked');assert.equal(changed,true);assert.equal(f.packets.length,2);assert.equal(f.checks,1);
 assert.equal(f.latest.authority.get('local').revision,2);assert.equal(f.latest.authority.contextTransition(
  f.latest.journal.entries('continuation:local:')[0].transitionId),undefined);
 assert.equal(readFileSync(join(f.root,'code.mjs'),'utf8'),'export const answer=0;\r\n');
});

test('profile changes cannot reopen a recorded local capacity handoff under a different connection',{timeout:10000},async t=>{
 const f=await setup(t);await f.submit();const calls=f.latest.journal.calls();await f.service.close();
 
 assert.equal(f.packets.length,5);assert.equal(f.checks,2);assert.equal(calls.length,5);
});

for(const cut of ['before-plan','after-plan','after-rotation-before-successor-input','reconstructed-stop-only'])
 test('stopped executor capacity recovery at '+cut+' resumes one root without replaying old effects',{timeout:15000},async t=>{
  const f=await setup(t),executor='stopped-capacity-fixture';let main=await openMain(f.options);
  const item=f.service.inbox.submit({conversationId:'chat',clientRequestId:'original',binding:main.binding,message:original});
  const claim=f.service.inbox.claimNext(executor);assert.equal(claim.request.id,item.id);
  let plan;
  try{
   const outcome=await main.run(item.id,item.message);assert.equal(outcome.state,'blocked');assert.equal(f.packets.length,2);assert.equal(f.checks,1);
   const phase=main.continuationPhase(item.id,1,item.message);
   assert.equal(main.receipt(item.id,1).outcome,undefined);assert.equal(main.journal.calls().length,2);
   assert.equal(main.journal.entries('capacity-stop:local:').length,1);
   if(cut==='reconstructed-stop-only'){
    // Reconstructed persisted cut, not an actual hard crash: remove the atomic snapshot/marker
    // bundle while retaining the real drained, reservation-absent stop and all executed receipts.
    main.journal.db.exec('BEGIN IMMEDIATE');
    try{
     main.journal.db.prepare('DELETE FROM state WHERE substr(key,1,?)=?').run('capacity-snapshot:local:'.length,'capacity-snapshot:local:');
     main.journal.db.prepare('DELETE FROM state WHERE key=?').run('context-change:conversation:local:1:'+item.id);
     main.journal.db.exec('COMMIT');
    }catch(error){main.journal.db.exec('ROLLBACK');throw error;}
    assert.equal(main.journal.entries('capacity-snapshot:local:').length,0);
    assert.equal(main.journal.get('context-change:conversation:local:1:'+item.id),undefined);
    assert.equal(main.journal.entries('capacity-stop:local:')[0].executionDrained,true);
    assert.equal(main.journal.entries('capacity-stop:local:')[0].reservationAbsent,true);
   }else{
    assert.equal(main.journal.entries('capacity-snapshot:local:').length,1);
    assert.ok(main.journal.get('context-change:conversation:local:1:'+item.id).capacity);
    if(cut!=='before-plan'){
     plan=main.planContinuation(phase);assert.ok(plan.change.capacity);
     assert.equal(main.journal.entries('continuation:local:').length,1);
     if(cut==='after-rotation-before-successor-input'){
      await main.amend(plan.transitionId);
      assert.equal(main.authority.get('local').revision,2);
      assert.equal(main.receipt(plan.requestId,2).input,undefined);
     }
    }
   }
   await main.close();await f.reopen();
   // A running inbox owner must first be proved stopped; recovery itself does not infer.
   const unproved=await f.service.recover();assert.deepEqual(unproved.needsInspection,[item.id]);
   assert.equal(f.packets.length,2);assert.equal(f.checks,1);
   f.service.inbox.executorStopped(executor);
   const recovered=await f.service.recover();assert.deepEqual(recovered,{recovered:[],requeued:[item.id],needsInspection:[]});
   assert.equal(f.packets.length,2);assert.equal(f.checks,1);
   const restored=f.latest.continuationPhase(item.id,1,item.message);assert.ok(restored.plan);assert.equal(restored.plan.ordinal,1);
   assert.equal(restored.plan.rootRequestId,item.id);assert.equal(restored.plan.rootRevision,1);
   if(plan)assert.deepEqual(restored.plan,plan);
   const proof=f.latest.journal.entries('capacity-stop:local:')[0];
   assert.equal(f.latest.journal.calls().some(c=>c.id.startsWith(proof.generationPrefix)),false);
   assert.equal(f.latest.journal.entries('capacity-snapshot:local:').length,1);
   assert.equal(f.latest.journal.entries('continuation:local:').length,1);
   f.service.wake();await f.service.waitForIdle();assert.deepEqual(f.errors,[]);
   const delivered=f.service.inbox.get(item.id);assert.equal(delivered.state,'answered');assert.equal(delivered.message,original);assert.equal(delivered.binding.revision,1);
   assert.equal(f.packets.length,5);assert.equal(f.checks,2);assert.equal(readFileSync(join(f.root,'code.mjs'),'utf8'),good);
   assert.equal(f.latest.binding.revision,2);assert.deepEqual({...f.latest.authority.contextTransition(restored.plan.transitionId)},{
    id:restored.plan.transitionId,workId:'local',fromRevision:1,toRevision:2});
   assert.equal(f.latest.journal.entries('continuation:local:').length,1);assert.equal(f.latest.journal.entries('checks:local:').length,2);
   assert.equal(f.latest.authority.publication(f.state.old).state,'discarded');assert.equal(f.latest.journal.entries('workspace-write:local:').length,1);
   assert.ok(f.latest.journal.calls().every(c=>c.state==='completed'));
   const effects={calls:f.latest.journal.calls(),checks:f.latest.journal.entries('checks:local:'),history:f.latest.authority.publicationHistory('local')};
   await f.reopen();assert.deepEqual(await f.service.recover(),{recovered:[],requeued:[],needsInspection:[]});
   assert.equal((await f.service.submit('chat','original','local',original,1)).state,'answered');await f.service.waitForIdle();
   assert.equal(f.packets.length,5);assert.equal(f.checks,2);assert.deepEqual(f.latest.journal.calls(),effects.calls);
   assert.deepEqual(f.latest.journal.entries('checks:local:'),effects.checks);assert.deepEqual(f.latest.authority.publicationHistory('local'),effects.history);
  }finally{await main.close();}
 });

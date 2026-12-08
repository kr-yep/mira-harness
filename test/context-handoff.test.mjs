import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';import {join,resolve,sep} from 'node:path';import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,fauxText} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';import {MainService} from '../src/runtime/main/main-service.ts';
import {DatabaseSync} from 'node:sqlite';import {createHash} from 'node:crypto';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
const request='Keep all work local. Complete the original repair.';
const checkpoint=()=>call('checkpoint_work',{note:'Repair is unfinished. Keep work local; recover existing receipts before new effects. Checked source A; next verify source B.',quotes:[{source:'current-request',quote:'Keep all work local.'}]});
const handoff=c=>call('request_context_handoff',{noteId:last(c).id,reason:'Retained thinking is growing; continue the same repair from this note.'});
const finish=(state='answered')=>fauxAssistantMessage('Reviewed original requirements and retained receipts.');
async function fixture(t,extra={}){
 const root=mkdtempSync(join(tmpdir(),'mira-context-handoff-')),faux=fauxProvider({api:'context-handoff-test',tokensPerSecond:Infinity});
 const models=createModels();models.setProvider(faux.provider);
 const config={directory:join(root,'main'),workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'grant',provider:'faux',model:'faux-1',expiresAt:Date.now()+120000,maxCalls:20},...extra};
 const options={inboxFile:join(root,'inbox.sqlite'),openWork:()=>openMain(config)};let service=new MainService(options);
 t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-context-handoff-'));rmSync(root,{recursive:true,force:true});});
 return {root,faux,config,options,get service(){return service;},async reopen(){await service.close();service=new MainService(options);}};
}

test('Main-requested handoff carries a short source-bound progress note and original input, then replays with zero new calls',async t=>{
 const f=await fixture(t);f.faux.setResponses([checkpoint,handoff,c=>{
  const text=JSON.stringify(c);assert.match(text,/Checked source A; next verify source B/);assert.match(text,/Keep all work local/);
  assert.match(text,/contextHandoff/);assert.match(text,/host-continuation/);
  return finish();}]);
 const item=await f.service.submit('chat','repair','work',request,1);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(item.id).state,'answered');assert.equal(f.faux.state.callCount,3);
 const state=await f.service.status('work');assert.equal(state.main.binding.revision,2);assert.equal(state.main.resources.main.remainingCalls,17);
 assert.equal(state.main.continuity.projectedTurns,0); // Short originals are retained alongside the note.
 assert.equal(f.service.inbox.get(item.id).message,request);assert.equal(f.service.inbox.get(item.id).binding.revision,1);
 await f.reopen();await f.service.submit('chat','repair','work',request,1);await f.service.waitForIdle();
 assert.equal(f.faux.state.callCount,3);assert.equal((await f.service.status('work')).main.binding.revision,2);
});

test('a missing note cannot request handoff or acquire a continuation marker',async t=>{
 const f=await fixture(t);f.faux.setResponses([()=>call('request_context_handoff',{noteId:'note-'+'0'.repeat(64),reason:'invented note'}),c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/context-handoff-note-not-current/);return finish();}]);
 await f.service.submit('chat','missing','work',request);await f.service.waitForIdle();
 const m=await openMain(f.config);try{assert.equal(m.binding.revision,1);assert.equal(m.journal.entries('context-change:').length,0);}finally{await m.close();}
});

test('an old staged candidate row does not block a handoff and is retired without writing it',async t=>{
 const f=await fixture(t);await f.service.close();writeFileSync(join(f.root,'code.mjs'),'original');
 f.config.workspace={root:f.root,files:['code.mjs'],writablePaths:['code.mjs'],execution:'trusted-local',checks:[{id:'check',description:'fixed check',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]};
 const main=await openMain(f.config);try{
  const plan={id:'artifact-pending',binding:main.binding,root:f.root,changes:[{path:'code.mjs',beforeHash:createHash('sha256').update('original').digest('hex'),content:'candidate'}]};
  const db=new DatabaseSync(join(f.config.directory,'work.sqlite'));
  try{db.prepare('INSERT INTO mira_publications (id,workId,revision,plan,state,evidence) VALUES (?,?,?,?,?,?)').run(plan.id,main.binding.workId,main.binding.revision,JSON.stringify(plan),'staged',null);}finally{db.close();}
  f.faux.setResponses([checkpoint,handoff,()=>finish()]);
  await main.run('repair',request);assert.equal(main.authority.publication('artifact-pending').state,'staged');
  assert.ok(main.journal.entries('context-change:').length>0);
  assert.equal(readFileSync(join(f.root,'code.mjs'),'utf8'),'original');
 }finally{await main.close();}
 const next=await openMain(f.config);try{
  assert.equal(next.authority.publication('artifact-pending').state,'discarded'); // retired when the work opens, never written
  assert.equal(readFileSync(join(f.root,'code.mjs'),'utf8'),'original');
 }finally{await next.close();}
});

for(const state of ['pending','unconfirmed'])test(`an old ${state} check row does not block a handoff and is left unchanged`,async t=>{
 const f=await fixture(t);await f.service.close();const main=await openMain(f.config);
 try{f.faux.setResponses([checkpoint,c=>{main.journal.put('checks:work:1:unknown',{state});return handoff(c);},()=>finish()]);
  await main.run('repair',request);assert.ok(main.journal.entries('context-change:').length>0);
  assert.equal(main.journal.get('checks:work:1:unknown').state,state);
 }finally{await main.close();}
});

test('stopping during successor authorization leaves the work paused after reopen',async t=>{
 let count=0,entered;const ready=new Promise(r=>entered=r);
 const f=await fixture(t,{authorize:async signal=>{if(++count===3){entered();await new Promise((resolve,reject)=>{
   if(signal.aborted)reject(Error('stopped'));else signal.addEventListener('abort',()=>reject(Error('stopped')),{once:true});});}return {apiKey:'test'};}});
 f.faux.setResponses([checkpoint,handoff,finish]);await f.service.submit('chat','stop','work',request);await ready;
 await f.service.stopWork('work');assert.equal(f.faux.state.callCount,2);await f.reopen();
 assert.equal((await f.service.status('work')).paused,true);await f.service.waitForIdle();assert.equal(f.faux.state.callCount,2);
});

test('three context handoffs stop the loop without renewing the grant',async t=>{
 const f=await fixture(t);f.faux.setResponses(Array.from({length:4},()=>[checkpoint,handoff]).flat());
 const item=await f.service.submit('chat','loop','work',request);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(item.id).state,'blocked');assert.match(f.service.inbox.get(item.id).outcome.message,/三次/);
 assert.equal((await f.service.status('work')).main.binding.revision,4);assert.equal(f.faux.state.callCount,8);
 await f.reopen();await f.service.submit('chat','loop','work',request,1);await f.service.waitForIdle();assert.equal(f.faux.state.callCount,8);
});

test('handoff terminates the old tool round before text written beside it can deliver',async t=>{
 const f=await fixture(t);f.faux.setResponses([checkpoint,c=>fauxAssistantMessage([
  fauxToolCall('request_context_handoff',{noteId:last(c).id,reason:'continue from verified checkpoint'}),
  fauxText('Stale delivery')
 ],{stopReason:'toolUse'}),()=>finish()]);
 const item=await f.service.submit('chat','batch','work',request);await f.service.waitForIdle();
 const result=f.service.inbox.get(item.id);const state=await f.service.status('work');
 assert.equal(result.state,'answered',JSON.stringify({result,revision:state.main.binding.revision,calls:f.faux.state.callCount}));assert.notEqual(result.outcome.message,'Stale delivery');
 const main=await openMain(f.config);try{assert.equal(main.journal.get('outcome:conversation:work:1:'+item.id),undefined);
  assert.equal(main.binding.revision,2);assert.equal(f.faux.state.callCount,3);}finally{await main.close();}
});

for(const cut of ['after-plan','after-rotation'])test('context handoff recovers at '+cut+' without repeating the original requests',async t=>{
 const f=await fixture(t);await f.service.close();f.faux.setResponses([checkpoint,handoff,()=>finish()]);
 const inbox=new ServiceInbox(f.options.inboxFile);let main=await openMain(f.config);
 const item=inbox.submit({conversationId:'chat',clientRequestId:'recover',binding:main.binding,message:request});inbox.claimNext('old-executor');
 try{await main.run(item.id,item.message);const plan=main.planContinuation(main.continuationPhase(item.id,1,item.message));assert.ok(plan.change.context);
  if(cut==='after-rotation'){await main.amend(plan.transitionId);await main.close();main=await openMain(f.config);}
  await main.close();await f.reopen();assert.deepEqual((await f.service.recover()).needsInspection,[item.id]);assert.equal(f.faux.state.callCount,2);
  inbox.executorStopped('old-executor');assert.deepEqual((await f.service.recover()).requeued,[item.id]);
  f.service.wake();await f.service.waitForIdle();assert.equal(f.service.inbox.get(item.id).state,'answered');
  assert.equal((await f.service.status('work')).main.binding.revision,2);assert.equal(f.faux.state.callCount,3);
 }finally{await main.close();inbox.close();}
});

test('a modified checkpoint is rejected before a successor model request',async t=>{
 const f=await fixture(t);await f.service.close();f.faux.setResponses([checkpoint,handoff,()=>finish()]);let main=await openMain(f.config);
 try{await main.run('tamper',request);const plan=main.planContinuation(main.continuationPhase('tamper',1,request));
  const key='work-note:work:'+plan.change.context.noteId;const note=main.journal.get(key);main.journal.put(key,{...note,note:'replacement'});
  await main.amend(plan.transitionId);await main.close();
  await assert.rejects(openMain(f.config),/context-handoff-note-not-current/);assert.equal(f.faux.state.callCount,2);
 }finally{await main.close();}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {DatabaseSync} from 'node:sqlite';
const finish=text=>fauxAssistantMessage(text);
function setup(t,auth=async()=>({apiKey:'test'})){
  const root=mkdtempSync(join(tmpdir(),'mira-main-service-')),file=join(root,'service.sqlite'),providers=new Map(),configs=new Map();
  for(const workId of ['work','other']){
    const faux=fauxProvider({api:'service-'+workId,tokensPerSecond:Infinity});
    faux.setResponses([finish('first'),finish('second'),finish('third')]);providers.set(workId,faux);
    const models=createModels();models.setProvider(faux.provider);
    configs.set(workId,{directory:join(root,workId),workId,models,authorize:auth,sources:[],
      grant:{id:'main-'+workId,provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10}});
  }
  const options={inboxFile:file,openWork:id=>{if(!configs.has(id))throw Error('work-not-allowed');return openMain(configs.get(id));}};
  let service=new MainService(options);
  t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-service-'));rmSync(root,{recursive:true,force:true});});
  return {root,file,providers,configs,options,get service(){return service;},
    async reopen(){await service.close();service=new MainService(options);}};
}
test('service intake reaches real Durable Main, preserves replies and deduplicates reconnect submissions',async t=>{
  const f=setup(t),a=await f.service.submit('chat','one','work','hello');
  const replay=await f.service.submit('chat','one','work','hello');assert.equal(replay.id,a.id);
  const b=await f.service.submit('chat','two','work','follow-up');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(a.id).outcome.message,'first');assert.equal(f.service.inbox.get(b.id).outcome.message,'second');
  const events=f.service.inbox.events('chat'),last=events.at(-1).sequence;assert.equal(events.filter(e=>e.kind==='started').length,2);
  await f.reopen();assert.equal((await f.service.submit('chat','one','work','hello')).state,'answered');
  await f.service.waitForIdle();assert.equal(f.providers.get('work').state.callCount,2);assert.deepEqual(f.service.inbox.events('chat',last),[]);
});

test('service correction after restart carries prior requirements without reissuing the original request',async t=>{
 const f=setup(t),provider=f.providers.get('work');provider.setResponses([finish('Keep the original accessibility requirement.'),c=>{
  const context=JSON.stringify(c);assert.match(context,/Keyboard navigation is required/);assert.match(context,/Make it green instead/);
  assert.match(context,/archivedReply/);assert.ok(!context.includes('Keep the original accessibility requirement.'),'prior reply is archived, while original user requirements remain');return finish('Updated color only.');
 }]);
 await f.service.submit('chat','one','work','Keyboard navigation is required; make it blue.');await f.service.waitForIdle();
 await f.reopen();await f.service.amend('work',1);
 const corrected=await f.service.submit('chat','two','work','Make it green instead.',2);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(corrected.id).outcome.message,'Updated color only.');
 await f.reopen();await f.service.submit('chat','two','work','Make it green instead.',2);await f.service.waitForIdle();
 assert.equal(provider.state.callCount,2);assert.equal((await f.service.status('work')).main.continuity.includedTurns,1);
 assert.equal((await f.service.submit('chat','one','work','Keyboard navigation is required; make it blue.')).outcome.message,'Keep the original accessibility requirement.');assert.equal(provider.state.callCount,2);
});
test('completed Main receipt repairs an interrupted inbox commit, without inference or live owner takeover',async t=>{
  const f=setup(t);await f.service.close();const inbox=new ServiceInbox(f.file);
  const a=inbox.submit({conversationId:'chat',clientRequestId:'one',binding:{workId:'work',revision:1},message:'hello'});
  const claim=inbox.claimNext('old-executor');const main=await openMain(f.configs.get('work'));
  await main.run(a.id,a.message);await main.close();
  const service=new MainService(f.options);
  try{
    assert.deepEqual((await service.recover()).needsInspection,[a.id]);assert.equal(f.providers.get('work').state.callCount,1);
    inbox.executorStopped('old-executor');
    const recovered=await service.recover();assert.deepEqual(recovered.recovered,[a.id]);
    assert.equal(service.inbox.get(a.id).state,'answered');assert.equal(f.providers.get('work').state.callCount,1);
    assert.equal(inbox.settle(claim,{state:'answered',message:'first'}).state,'answered');
    assert.equal(service.inbox.events('chat').filter(e=>e.kind==='settled').length,1);
  }finally{await service.close();inbox.close();}
});
test('a Main outcome stored with the retired waiting_user state replays, recovers and settles as answered without inference',async t=>{
  const f=setup(t);await f.service.close();const inbox=new ServiceInbox(f.file);
  const a=inbox.submit({conversationId:'chat',clientRequestId:'one',binding:{workId:'work',revision:1},message:'hello'});
  const claim=inbox.claimNext('old-executor');let main=await openMain(f.configs.get('work'));
  await main.run(a.id,a.message);await main.close();
  const legacy={state:'waiting_user',message:'Which file?',evidence:['source-old'],diagnostics:[{requestId:'agy-old',state:'unconfirmed',revision:1}]};
  const answered={state:'answered',message:'Which file?',evidence:['source-old']};
  const journal=new DatabaseSync(join(f.configs.get('work').directory,'main.sqlite'));
  try{assert.equal(journal.prepare('UPDATE state SET value=? WHERE key=?').run(JSON.stringify(legacy),'outcome:conversation:work:1:'+a.id).changes,1);}
  finally{journal.close();}
  main=await openMain(f.configs.get('work'));
  try{assert.deepEqual(await main.run(a.id,a.message),answered);assert.deepEqual(main.receipt(a.id).outcome,answered);}finally{await main.close();}
  const service=new MainService(f.options);
  try{
    inbox.executorStopped('old-executor');assert.deepEqual((await service.recover()).recovered,[a.id]);
    assert.equal(service.inbox.get(a.id).state,'answered');assert.equal(service.inbox.get(a.id).outcome.message,'Which file?');
    assert.equal(inbox.settle(claim,answered).state,'answered');
    const rows=new DatabaseSync(f.file);
    try{rows.prepare('UPDATE inbox_requests SET state=?,outcome=? WHERE id=?').run('waiting_user',JSON.stringify(legacy),a.id);}finally{rows.close();}
    assert.equal(inbox.settle(claim,answered).state,'answered');
    assert.equal((await service.submit('chat','one','work','hello')).state,'answered');
    assert.equal(f.providers.get('work').state.callCount,1);
  }finally{await service.close();inbox.close();}
});
test('crash before a formal receipt stays blocked from resend while another work can progress',async t=>{
  const f=setup(t);await f.service.close();const inbox=new ServiceInbox(f.file);
  const a=inbox.submit({conversationId:'chat',clientRequestId:'one',binding:{workId:'work',revision:1},message:'uncertain'});
  inbox.claimNext('stopped-executor');inbox.executorStopped('stopped-executor');inbox.close();
  const service=new MainService(f.options);
  try{
    const recovered=await service.recover();assert.deepEqual(recovered.needsInspection,[a.id]);
    assert.equal(f.providers.get('work').state.callCount,0);
    await service.submit('chat','two','work','do not resend earlier input');
    const independent=await service.submit('other-chat','one','other','independent');await service.waitForIdle();
    assert.equal(service.inbox.get(a.id).state,'running');assert.equal(service.inbox.get(independent.id).state,'answered');
    assert.equal(f.providers.get('work').state.callCount,0);
  }finally{await service.close();}
});
test('stop persists queued work; explicit amendment rejects stale queued input and executes the new revision',async t=>{
  let entered;const started=new Promise(resolve=>entered=resolve);let hold=true;
  const f=setup(t,signal=>{if(!hold)return Promise.resolve({apiKey:'test'});entered();return new Promise((resolve,reject)=>{
    const abort=()=>reject(Error('cancelled admission'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
  });});
  const a=await f.service.submit('chat','one','work','original');await started;
  const b=await f.service.submit('chat','two','work','queued old request');await f.service.stopWork('work');
  assert.equal(f.service.inbox.get(a.id).state,'blocked');assert.equal(f.service.inbox.get(b.id).state,'queued');
  await f.reopen();f.service.wake();await f.service.waitForIdle();assert.equal((await f.service.status('work')).paused,true);
  assert.equal(f.service.inbox.get(b.id).state,'queued');assert.equal(f.providers.get('work').state.callCount,0);
  hold=false;assert.deepEqual(await f.service.amend('work',1),{workId:'work',revision:2});
  const c=await f.service.submit('chat','three','work','complete restated requirement');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(b.id).state,'blocked');assert.equal(f.service.inbox.get(c.id).state,'answered');
  assert.equal(f.providers.get('work').state.callCount,1);assert.equal((await f.service.status('work')).paused,false);
});

test('background children keep running after a reply; stop cancels them and reopen never resends them',async t=>{
  const f=setup(t);let childCalls=0,aborted=false;
  f.configs.get('work').workerGrant={id:'background-child',expiresAt:Date.now()+60000,maxCalls:4,
    executable:process.execPath,cwd:f.root,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:1000};
  f.configs.get('work').approveWorker=()=>true;
  f.configs.get('work').runWorker=async({signal})=>{childCalls++;
    return new Promise(resolve=>{const stop=()=>{aborted=true;resolve({state:'unconfirmed',reason:'aborted',
      wallMs:1,stdout:'',stderr:'',exitCode:null});};signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();});};
  f.providers.get('work').setResponses([
    fauxAssistantMessage(fauxToolCall('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'Read the bounded sources'}),{stopReason:'toolUse'}),
    fauxAssistantMessage('Which output format?'),
    fauxAssistantMessage('Markdown is fine.'),
  ]);
  const input=await f.service.submit('chat','one','work','Prepare a document');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(input.id).state,'answered');assert.equal(f.service.activeWorkCount,0);
  assert.equal(aborted,false);assert.equal((await f.service.status('work')).main.workers[0].state,'running');
  // The next owner message is answered while the child is still running.
  const next=await f.service.submit('chat','two','work','Markdown, please');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(next.id).state,'answered');assert.equal(f.service.inbox.get(next.id).outcome.message,'Markdown is fine.');
  assert.equal((await f.service.status('work')).main.workers[0].state,'running');
  await f.service.stopWork('work');
  assert.equal(aborted,true);assert.equal(childCalls,1);
  assert.equal((await f.service.status('work')).main.workers[0].state,'unconfirmed');
  await f.reopen();f.service.wake();await f.service.waitForIdle();
  assert.equal((await f.service.status('work')).paused,true);
  await f.service.submit('chat','one','work','Prepare a document');await f.service.waitForIdle();
  assert.equal(childCalls,1);assert.equal(f.providers.get('work').state.callCount,3);
  assert.equal(f.service.inbox.get(input.id).state,'answered');
});
test('stale amendment does not discard input or alter the active revision',async t=>{
  const f=setup(t);await assert.rejects(f.service.amend('work',2),/stale-service-revision/);
  assert.equal((await f.service.status('work')).main.binding.revision,1);
  const a=await f.service.submit('chat','one','work','still usable');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(a.id).state,'answered');
});

test('host input reconciliation respects work and executor boundaries without inference or clearing Main accounting',async t=>{
  const f=setup(t);await f.service.close();const inbox=new ServiceInbox(f.file);
  const a=inbox.submit({conversationId:'chat',clientRequestId:'one',binding:{workId:'work',revision:1},message:'interrupted'});
  inbox.claimNext('old-executor');const service=new MainService(f.options);
  const decision={executionStopped:true,evidence:'verified stopped executor; unresolved provider receipts retained'};
  try{
    await assert.rejects(service.reconcile('other','input',a.id,decision),/outside-work/);
    await assert.rejects(service.reconcile('work','main',a.id,decision),/provider-recovery-decision-required/);
    await assert.rejects(service.reconcile('work','input',a.id,decision),/still-live/);
    const before=(await service.status('work')).main;
    inbox.executorStopped('old-executor');await service.reconcile('work','input',a.id,decision);
    assert.equal(service.inbox.get(a.id).state,'blocked');
    const after=(await service.status('work')).main;
    assert.ok(after.resources.observedAt>=before.resources.observedAt);
    // Observation time advances; reconciliation must not change any ledger or capacity field.
    assert.deepEqual({...after,resources:{...after.resources,observedAt:before.resources.observedAt}},before);
    assert.equal(f.providers.get('work').state.callCount,0);
  }finally{await service.close();inbox.close();}
});

test('a local model gate wakes the model before each message, reports quiet, and a failed wake sends nothing',async t=>{
  const f=setup(t),calls=[];let fail=false;
  const detach=f.service.attachLocalModel({async ready(){calls.push('ready');if(fail)throw Error('docker down');},
    settled(){calls.push('settled');},get state(){return fail?'failed':'running';}});
  const a=await f.service.submit('chat','one','work','hello');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(a.id).outcome.message,'first');assert.deepEqual(calls,['ready','settled']);
  assert.equal(f.service.localModelState,'running');
  fail=true;const b=await f.service.submit('chat','two','work','again');await f.service.waitForIdle();
  const blocked=f.service.inbox.get(b.id).outcome;assert.equal(blocked.state,'blocked');assert.match(blocked.message,/沒能叫醒/);
  assert.equal(f.providers.get('work').state.callCount,1,'no model request after a failed wake');
  detach();assert.equal(f.service.localModelState,undefined);
});

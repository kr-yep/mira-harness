import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

const finish=message=>fauxAssistantMessage(message);
function setup(t,authorize=async()=>({apiKey:'test'})){
  const directory=mkdtempSync(join(tmpdir(),'mira-stopped-turn-'));
  const faux=fauxProvider({api:'stopped-turn',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  const options={directory,workId:'work',models,authorize,sources:[],
    grant:{id:'test',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+60000}};
  const serviceOptions={inboxFile:join(directory,'service.sqlite'),openWork:()=>openMain(options)};
  let service=new MainService(serviceOptions);
  t.after(async()=>{await service.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-stopped-turn-'));rmSync(directory,{recursive:true,force:true});});
  return {directory,faux,options,serviceOptions,get service(){return service;},
    async reopen(){await service.close();service=new MainService(serviceOptions);}};
}

test('proved pre-send failure accepts ordinary follow-up after restart without retrying the old request',async t=>{
  let authorized=false,authCalls=0;
  const f=setup(t,async()=>{authCalls++;if(!authorized)throw Error('temporary authentication unavailable');return {apiKey:'test'};});
  f.faux.setResponses([context=>{assert.match(JSON.stringify(context),/Keep every file local/);return finish('continued');}]);
  const first=await f.service.submit('chat','first','work','Keep every file local');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(first.id).state,'blocked');assert.equal(f.faux.state.callCount,0);
  assert.match(f.service.inbox.get(first.id).outcome.message,/這輪沒有送出去/);
  assert.equal((await f.service.status('work')).main.calls[0].state,'not-started');
  await f.reopen();authorized=true;
  await f.service.submit('chat','first','work','Keep every file local');await f.service.waitForIdle();
  assert.equal(authCalls,1);
  const next=await f.service.submit('chat','next','work','Continue');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(next.id).outcome.message,'continued');assert.equal(authCalls,2);
  assert.equal((await f.service.status('work')).main.binding.revision,2);
  assert.deepEqual((await f.service.status('work')).main.calls.map(c=>c.state),['not-started','completed']);
  await f.reopen();await f.service.submit('chat','next','work','Continue');await f.service.waitForIdle();
  assert.equal(f.faux.state.callCount,1);
});

test('a plain final reply is the answer, and the next user turn still carries the earlier requirement',async t=>{
  const f=setup(t);f.faux.setResponses([fauxAssistantMessage('Keyboard navigation kept.'),context=>{
    const text=JSON.stringify(context);assert.match(text,/Keep keyboard navigation/);assert.match(text,/Keyboard navigation kept\./);
    return finish('properly delivered');
  }]);
  const first=await f.service.submit('chat','first','work','Keep keyboard navigation');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(first.id).state,'answered');assert.equal(f.service.inbox.get(first.id).outcome.message,'Keyboard navigation kept.');
  const next=await f.service.submit('chat','next','work','Continue');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(next.id).state,'answered');assert.equal(f.faux.state.callCount,2);
});

test('post-send unknown remains blocked across restart and ordinary follow-up',async t=>{
  const f=setup(t);f.faux.setResponses([fauxAssistantMessage('',{stopReason:'error',errorMessage:'transport lost'}),finish('must not run')]);
  await f.service.submit('chat','first','work','Do work');await f.service.waitForIdle();await f.reopen();
  const next=await f.service.submit('chat','next','work','Continue');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(next.id).state,'blocked');assert.equal(f.faux.state.callCount,1);
  assert.equal((await f.service.status('work')).main.binding.revision,1);
  assert.equal((await f.service.status('work')).main.calls[0].state,'unconfirmed');
});

test('a concurrent work respects the shared pending hold and preserves pre-send classification',async t=>{
  let entered,release;
  const ready=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
  const f=setup(t,async()=>{entered();await gate;throw Error('authentication unavailable');});
  f.options.isolatedConversationStorage=true;f.faux.setResponses([finish('other completed')]);
  const main=await openMain(f.options),other=await openMain({...f.options,workId:'other',authorize:async()=>({apiKey:'test'})});
  try{
    const attempt=main.run('first','Keep files local');await ready;
    assert.equal((await other.run('other','An independent task')).state,'blocked');release();
    const result=await attempt;assert.match(result.message,/這輪沒有送出去/);
    assert.equal(main.status().active.stopped.recovery.reason,'not-sent');assert.equal(f.faux.state.callCount,0);
  }finally{release();await main.close();await other.close();}
});

test('stopped model receipt cannot rotate past an unknown Main call outcome',async t=>{
  const f=setup(t);f.faux.setResponses([fauxAssistantMessage('unfinished'),finish('must not run')]);
  const main=await openMain(f.options);
  try{
    await main.run('first','Keep constraints');
    main.journal.db.prepare("INSERT INTO calls VALUES (?,?,?,'unconfirmed',NULL)").run('unknown',f.options.grant.id,'hash');
  }finally{await main.close();}
  const next=await f.service.submit('chat','next','work','Continue');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(next.id).state,'blocked');assert.equal(f.faux.state.callCount,1);
  assert.equal((await f.service.status('work')).main.binding.revision,1);
});

test('recover restores stopped-attempt status after an inbox interruption without inference',async t=>{
  const f=setup(t);f.faux.setResponses([fauxAssistantMessage('unfinished'),finish('later')]);
  await f.service.close();const inbox=new ServiceInbox(f.serviceOptions.inboxFile);
  const first=inbox.submit({conversationId:'chat',clientRequestId:'first',binding:{workId:'work',revision:1},message:'Keep original requirements'});
  inbox.claimNext('old-executor');const main=await openMain(f.options);
  try{await main.run(first.id,first.message);}finally{await main.close();}
  inbox.executorStopped('old-executor');inbox.close();await f.reopen();
  const recovery=await f.service.recover();assert.deepEqual(recovery.recovered,[first.id]);
  assert.equal(f.service.inbox.get(first.id).state,'answered');assert.equal(f.faux.state.callCount,1);
  const next=await f.service.submit('chat','next','work','Continue');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(next.id).state,'answered');assert.equal(f.faux.state.callCount,2);
});

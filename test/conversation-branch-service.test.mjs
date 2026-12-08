import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
const finish=text=>fauxAssistantMessage(text);
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
function setup(t,{responses=[finish('source'),finish('branch'),finish('rerun')],maxCalls=5,workspace}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-branch-service-')),faux=fauxProvider({api:'branch-test',tokensPerSecond:Infinity});
  faux.setResponses(responses);const models=createModels();models.setProvider(faux.provider);
  const options={directory:root,models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,...(workspace?{workspace}:{}),
    grant:{id:'shared-grant',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls}};
  const mains=new Map();let service;
  const serviceOptions={inboxFile:join(root,'service.sqlite'),openWork:async workId=>{const main=await openMain({...options,workId});mains.set(workId,main);return main;}};
  service=new MainService(serviceOptions);const source=service.createConversation('source');
  t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-branch-service-'));rmSync(root,{recursive:true,force:true});});
  return {root,faux,mains,source,get service(){return service;},async original(){const row=await service.submit(source.id,'original',source.workId,'Please write the requested text.');await service.waitForIdle();return service.inbox.get(row.id);},
    async reopen(){await service.close();service=new MainService(serviceOptions);}};
}
test('real Durable Main branch shares the original grant, executes once and replays after reopen',async t=>{
  const f=setup(t,{maxCalls:2}),original=await f.original();assert.equal(original.state,'answered');
  const {conversation,branch}=f.service.createBranch('branch',f.source.id,original.id,[original.id]);
  assert.equal(f.faux.state.callCount,1);assert.equal(f.service.inbox.list(conversation.workId).length,0);
  const input=await f.service.submit(conversation.id,'first',conversation.workId,branch.draftText);await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(input.id).state,'answered');assert.equal(f.faux.state.callCount,2);
  assert.equal((await f.service.status(conversation.workId)).main.resources.main.counted,2);
  const lineage=f.service.inbox.branch(conversation.id);assert.equal(lineage.activatedRequestId,input.id);
  assert.equal(Object.hasOwn(f.service.branchDraft(conversation.id),'activation'),false,'polling never returns the full activation history');
  assert.ok(lineage.activation.actions.some(item=>item.kind==='call'));assert.ok(lineage.activation.actions.some(item=>item.id===original.id));
  await f.reopen();await f.service.submit(conversation.id,'first',conversation.workId,branch.draftText);await f.service.waitForIdle();
  assert.equal(f.faux.state.callCount,2);
  const rerun=await f.service.submit(conversation.id,'new-intent',conversation.workId,branch.draftText,undefined,undefined,input.id);
  await f.service.waitForIdle();assert.equal(f.faux.state.callCount,2,'new work cannot refresh the shared grant');
  assert.equal(f.service.inbox.get(rerun.id).state,'blocked');assert.equal(f.service.inbox.get(original.id).state,'answered');
});
test('provider unknown and reconciled-sent-unknown prevent branch send without clearing the original count',async t=>{
  const f=setup(t,{responses:[fauxAssistantMessage('',{stopReason:'error'})]}),original=await f.original();
  const {conversation,branch}=f.service.createBranch('branch',f.source.id,original.id,[original.id]);
  await assert.rejects(f.service.submit(conversation.id,'first',conversation.workId,branch.draftText),/source-unsettled/);
  const status=(await f.service.status(f.source.workId)).main,call=status.recoveryCalls[0];
  await f.service.reconcile(f.source.workId,'main',call.id,{outcome:'sent-unknown',executionStopped:true,evidence:'Synthetic provider stopped; result remains unknown.'});
  await assert.rejects(f.service.submit(conversation.id,'first',conversation.workId,branch.draftText),/source-unsettled/);
  assert.equal(f.faux.state.callCount,1);assert.equal(f.service.inbox.find(conversation.id,'first'),undefined);
  assert.equal((await f.service.status(f.source.workId)).main.recoveryCalls[0].state,'reconciled-sent-unknown');
});

test('opening a paused source for branch admission does not resume its work or invoke a model',async t=>{
  const f=setup(t),original=await f.original();await f.service.stopWork(f.source.workId);await f.reopen();
  const {conversation,branch}=f.service.createBranch('branch',f.source.id,original.id,[original.id]);
  await f.service.submit(conversation.id,'first',conversation.workId,branch.draftText);await f.service.waitForIdle();
  assert.equal(f.service.inbox.isPaused(f.source.workId),true);
  assert.equal(f.service.inbox.list(f.source.workId).length,1);assert.equal(f.faux.state.callCount,2,'only original and branch execute');
});
test('stop during source drain cancels admission and preserves the draft; concurrent source submit is refused',async t=>{
  const f=setup(t),original=await f.original(),main=f.mains.get(f.source.workId);
  let release,entered;const waiting=new Promise(done=>{entered=done;}),drain=new Promise(done=>{release=done;});
  const real=main.closeIdleForBranch;main.closeIdleForBranch=async()=>{entered();await drain;return real();};
  const {conversation,branch}=f.service.createBranch('branch',f.source.id,original.id,[original.id]);
  const sending=f.service.submit(conversation.id,'first',conversation.workId,branch.draftText);sending.catch(()=>{});await waiting;
  await assert.rejects(f.service.submit(f.source.id,'interleaving',f.source.workId,'new requirement'),/transition-in-progress/);
  await f.service.stopWork(f.source.workId);release();await assert.rejects(sending,/service-state-changed/);
  assert.equal(f.service.branchDraft(conversation.id).activatedRequestId,null);
  assert.equal(f.service.inbox.find(conversation.id,'first'),undefined);assert.equal(f.faux.state.callCount,1);
});

test('service rechecks source receipts after asynchronous drain before committing activation',async t=>{
  const f=setup(t),original=await f.original(),main=f.mains.get(f.source.workId);
  const snapshot=main.branchSnapshot,close=main.closeIdleForBranch;let drained=false;
  main.closeIdleForBranch=async()=>{const result=await close();drained=true;return result;};
  main.branchSnapshot=()=>drained?{...snapshot(),workers:[{id:'late-worker',state:'unconfirmed'}]}:snapshot();
  const {conversation,branch}=f.service.createBranch('branch',f.source.id,original.id,[original.id]);
  await assert.rejects(f.service.submit(conversation.id,'first',conversation.workId,branch.draftText),/source-unsettled/);
  assert.equal(drained,true);assert.equal(f.service.branchDraft(conversation.id).activatedRequestId,null);
  assert.equal(f.service.inbox.find(conversation.id,'first'),undefined);assert.equal(f.faux.state.callCount,1);
});

test('branches share the workspace: a branch write after another branch changed the file is refused',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-branch-files-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'summary.txt'),'original');
  const lastText=c=>c.messages.at(-1);
  const f=setup(t,{maxCalls:12,workspace:{root,files:['summary.txt'],writablePaths:['summary.txt'],execution:'trusted-local',
    checks:[{id:'node',description:'node runs',executable:process.execPath,args:['--version'],timeoutMs:5000}]},
    responses:[finish('source'),
      call('read_files',{paths:['summary.txt']}),finish('B read'),
      call('read_files',{paths:['summary.txt']}),call('write_files',{files:[{path:'summary.txt',content:'branch A'}]}),c=>{assert.deepEqual(JSON.parse(lastText(c).content[0].text).written,['summary.txt']);return finish('A wrote');},
      call('write_files',{files:[{path:'summary.txt',content:'branch B'}]}),c=>{assert.match(JSON.stringify(lastText(c)),/changed-on-disk/);return finish('B refused');}]});
  const original=await f.original();
  const a=f.service.createBranch('branch-a',f.source.id,original.id,[original.id]),b=f.service.createBranch('branch-b',f.source.id,original.id,[original.id]);
  const run=async(entry,id)=>{const row=await f.service.submit(entry.conversation.id,id,entry.conversation.workId,entry.branch.draftText);await f.service.waitForIdle();return f.service.inbox.get(row.id);};
  assert.equal((await run(b,'first')).state,'answered');
  assert.equal((await run(a,'first')).state,'answered');assert.equal(readFileSync(join(root,'summary.txt'),'utf8'),'branch A');
  const second=await f.service.submit(b.conversation.id,'second',b.conversation.workId,'Write branch B text.');await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(second.id).state,'answered');assert.equal(readFileSync(join(root,'summary.txt'),'utf8'),'branch A');
});

test('an already pending rerun is rejected before draining any source session',async t=>{
  const f=setup(t),original=await f.original(),main=f.mains.get(f.source.workId);let drains=0;
  const close=main.closeIdleForBranch;main.closeIdleForBranch=async()=>{drains++;return close();};
  f.service.inbox.submit({conversationId:f.source.id,clientRequestId:'pending-rerun',binding:main.binding,
    message:'Pending explicit rerun',rerunOf:original.id,
    executionGate:()=>({sources:[{...main.binding,receiptHash:'a'.repeat(64)}],actions:[]})});
  await assert.rejects(f.service.submit(f.source.id,'another-rerun',f.source.workId,'New text',undefined,undefined,original.id),/rerun-already-pending/);
  assert.equal(drains,0);assert.equal(f.faux.state.callCount,1);
});

test('the dispatcher leaves queued later source input untouched while branch activation holds its transition',async t=>{
  const f=setup(t),original=await f.original(),main=f.mains.get(f.source.workId);
  const later=f.service.inbox.submit({conversationId:f.source.id,clientRequestId:'later',binding:main.binding,message:'Later source work'});
  let release,entered;const waiting=new Promise(done=>{entered=done;}),drain=new Promise(done=>{release=done;});
  const close=main.closeIdleForBranch;main.closeIdleForBranch=async()=>{entered();await drain;return close();};
  const {conversation,branch}=f.service.createBranch('branch',f.source.id,original.id,[original.id]);
  const pending=f.service.submit(conversation.id,'first',conversation.workId,branch.draftText);
  await waiting;f.service.wake();await new Promise(done=>setImmediate(done));
  assert.equal(f.service.inbox.get(later.id).state,'queued');assert.equal(f.faux.state.callCount,1);
  release();await pending;await f.service.waitForIdle();assert.equal(f.service.inbox.get(later.id).state,'answered');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {Worker} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
const sha='a'.repeat(64);
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'mira-branch-inbox-')),file=join(root,'service.sqlite');
  let inbox=new ServiceInbox(file);const source=inbox.createConversation('source',{id:'documents',profileHash:sha});
  const input=(id,message)=>inbox.submit({conversationId:source.id,clientRequestId:id,binding:{workId:source.workId,revision:1},message});
  const finish=()=>{const claim=inbox.claimNext('test-executor');assert.ok(claim);inbox.settle(claim,{state:'answered',message:'Historical answer must not become a new instruction',evidence:[]});};
  t.after(()=>{inbox.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-branch-inbox-'));rmSync(root,{recursive:true,force:true});});
  return {file,source,input,finish,get inbox(){return inbox;},reopen(){inbox.close();inbox=new ServiceInbox(file);}};
}
const gate=(...workIds)=>()=>({sources:workIds.map(workId=>({workId,revision:1,receiptHash:sha})),actions:[]});
const send=(f,branch,id='send',extra={})=>f.inbox.submit({conversationId:branch.conversationId,clientRequestId:id,
  binding:{workId:f.inbox.conversation(branch.conversationId).workId,revision:1},message:branch.draftText,...extra});

test('schema 6 upgrades the real SQLite file without changing historical messages or events',t=>{
  const f=setup(t),original=f.input('before-upgrade','Keep this original request');f.finish();
  const before=f.inbox.get(original.id),events=f.inbox.events(f.source.id);f.inbox.close();
  const db=new DatabaseSync(f.file);
  try{db.exec('DROP TABLE conversation_branches; DROP TABLE inbox_rerun_intents; PRAGMA user_version=6;');}finally{db.close();}
  f.reopen();assert.deepEqual(f.inbox.get(original.id),before);assert.deepEqual(f.inbox.events(f.source.id),events);
  const branch=f.inbox.createBranch('after-upgrade',f.source.id,original.id,[original.id]);
  const saved=send(f,branch,'first',{executionGate:gate(f.source.workId)});
  f.reopen();assert.equal(f.inbox.branch(branch.conversationId).activatedRequestId,saved.id);
});

test('draft polling excludes large execution history while the original activation stays intact',t=>{
  const f=setup(t),original=f.input('one','A short requirement');f.finish();
  const branch=f.inbox.createBranch('branch',f.source.id,original.id,[original.id]);
  const activation=gate(f.source.workId)();
  activation.actions=Array.from({length:3000},(_,i)=>({workId:f.source.workId,kind:'call',id:'completed-'+i,state:'completed',receiptHash:sha}));
  send(f,branch,'first',{executionGate:()=>activation});
  const full=JSON.stringify(f.inbox.branch(branch.conversationId)),draft=JSON.stringify(f.inbox.branchDraft(branch.conversationId));
  assert.ok(Buffer.byteLength(full)>500000);assert.ok(Buffer.byteLength(draft)<1000);
  assert.deepEqual(f.inbox.branch(branch.conversationId).activation,activation);
});
test('branch persists the chosen user text and profile; creation never copies requests or outcomes',t=>{
  const f=setup(t),first=f.input('first','Keep the budget and the original evidence.');f.finish();
  const cutoff=f.input('cutoff','Write the document in Traditional Chinese.');f.finish();
  f.input('later','Do not inherit this later request.');
  const branch=f.inbox.createBranch('branch',f.source.id,cutoff.id,[cutoff.id,first.id]);
  assert.equal(branch.spec.sourceWorkId,f.source.workId);
  assert.deepEqual(branch.spec.carried.map(v=>v.requestId),[first.id,cutoff.id]);
  assert.equal(f.inbox.conversation(branch.conversationId).project.profileHash,sha);
  assert.ok(branch.draftText.includes(first.message)&&branch.draftText.includes(cutoff.message));
  assert.doesNotMatch(branch.draftText,/Historical answer|later request/);
  assert.deepEqual(f.inbox.list(f.inbox.conversation(branch.conversationId).workId),[]);
  f.reopen();assert.deepEqual(f.inbox.createBranch('branch',f.source.id,cutoff.id,[first.id,cutoff.id]),branch);
  assert.throws(()=>f.inbox.createBranch('branch',f.source.id,cutoff.id,[first.id]),/branch-request-conflict/);
  assert.throws(()=>f.inbox.createConversation('branch'),/creation-kind-conflict/);
  assert.throws(()=>f.inbox.createBranch('source',f.source.id,cutoff.id,[first.id]),/creation-kind-conflict/);
});
test('unsettled source blocks send; callback failure rolls back activation and the submitted row',t=>{
  const f=setup(t),original=f.input('one','A real requirement'),branch=f.inbox.createBranch('branch',f.source.id,original.id,[original.id]);
  assert.throws(()=>send(f,branch),/source-input-unfinished/);f.finish();
  assert.throws(()=>send(f,branch),/execution-lineage-gate-required/);
  assert.throws(()=>send(f,branch,'send',{executionGate:()=>{throw Error('source-provider-result-unknown');}}),/provider-result-unknown/);
  assert.equal(f.inbox.branch(branch.conversationId).activatedRequestId,null);
  assert.equal(f.inbox.find(branch.conversationId,'send'),undefined);
  const saved=send(f,branch,'send',{executionGate:gate(f.source.workId)});
  assert.equal(f.inbox.branch(branch.conversationId).activatedRequestId,saved.id);
  f.reopen();assert.deepEqual(send(f,branch),saved);
  assert.equal(f.inbox.list(saved.binding.workId).length,1);
});
test('selection respects source, cutoff, duplicate IDs and the exact draft limit',t=>{
  const f=setup(t),first=f.input('one','before'),later=f.input('two','after');
  assert.throws(()=>f.inbox.createBranch('bad',f.source.id,first.id,[later.id]),/outside-cutoff/);
  assert.throws(()=>f.inbox.createBranch('bad',f.source.id,first.id,[first.id,first.id]),/invalid-branch-selection/);
  const other=f.inbox.createConversation('other'),foreign=f.inbox.submit({conversationId:other.id,clientRequestId:'one',binding:{workId:other.workId,revision:1},message:'other'});
  assert.throws(()=>f.inbox.createBranch('bad',f.source.id,first.id,[foreign.id]),/outside-cutoff/);
  const large=f.input('large','x'.repeat(65536));
  assert.throws(()=>f.inbox.createBranch('oversized',f.source.id,large.id,[large.id]),/draft-too-large/);
  assert.equal(f.inbox.conversations().items.length,2);
});
test('lineage follows completed routes and ancestor branches, and detects source trash',t=>{
  const f=setup(t),original=f.input('one','route me'),claim=f.inbox.claimNext('test-executor');
  const routed=f.inbox.settleProjectRoute(claim,{id:'notes',profileHash:sha});
  const target=f.inbox.get(routed.target.id);f.finish();
  const first=f.inbox.createBranch('branch',f.source.id,original.id,[original.id]);
  assert.deepEqual(new Set(f.inbox.branchSources(first.conversationId).map(r=>r.id)),new Set([original.id,target.id]));
  assert.ok(f.inbox.branchSources(first.conversationId).every(row=>!Object.hasOwn(row,'message')&&!Object.hasOwn(row,'outcome')));
  assert.throws(()=>send(f,first,'one',{executionGate:gate(f.source.workId)}),/invalid-execution-lineage-receipt/);
  const sent=send(f,first,'one',{executionGate:gate(f.source.workId,target.binding.workId)});f.finish();
  const second=f.inbox.createBranch('child',first.conversationId,sent.id,[sent.id]);
  assert.deepEqual(new Set(f.inbox.branchSources(second.conversationId).map(r=>r.id)),new Set([original.id,target.id,sent.id]));
  f.inbox.setConversationTrashed(f.source.id,true);
  assert.throws(()=>send(f,second,'one',{executionGate:gate(f.source.workId)}),/source-unavailable/);
});
test('rerun is a new explicit intent; saved retries retain identity and pending reruns cannot duplicate',t=>{
  const f=setup(t),original=f.input('one','Run the task');f.finish();
  const input={conversationId:f.source.id,clientRequestId:'rerun',binding:original.binding,message:original.message,rerunOf:original.id};
  assert.throws(()=>f.inbox.submit(input),/execution-lineage-gate-required/);
  const saved=f.inbox.submit({...input,executionGate:gate(f.source.workId)});
  assert.notEqual(saved.id,original.id);assert.equal(saved.rerunOf,original.id);
  assert.deepEqual(f.inbox.submit(input),saved);
  assert.throws(()=>f.inbox.submit({...input,rerunOf:undefined}),/inbox-request-conflict/);
  assert.throws(()=>f.inbox.submit({...input,clientRequestId:'second',executionGate:gate(f.source.workId)}),/rerun-already-pending/);
  f.finish();f.reopen();assert.equal(f.inbox.get(saved.id).rerunOf,original.id);
  assert.deepEqual(f.inbox.rerunReceipt(saved.id),{ofRequestId:original.id,activation:gate(f.source.workId)()});
  assert.notEqual(f.inbox.submit({...input,clientRequestId:'second',executionGate:gate(f.source.workId)}).id,saved.id);
  assert.equal(f.inbox.get(original.id).state,'answered');
});
test('concurrent native writers produce one branch and one durable draft',async t=>{
  const f=setup(t),original=f.input('one','Preserve this exact request');f.finish();
  const moduleUrl=new URL('../src/runtime/main/service-inbox.ts',import.meta.url).href;
  const workers=Array.from({length:2},()=>new Worker(`const {parentPort,workerData}=require('node:worker_threads');
    import(workerData.moduleUrl).then(({ServiceInbox})=>{const inbox=new ServiceInbox(workerData.file);parentPort.postMessage('ready');
      parentPort.once('message',()=>{try{parentPort.postMessage(inbox.createBranch('concurrent',workerData.source,workerData.cutoff,[workerData.cutoff]));}
        finally{inbox.close();parentPort.close();}});});`,{eval:true,workerData:{moduleUrl,file:f.file,source:f.source.id,cutoff:original.id}}));
  t.after(async()=>{await Promise.all(workers.map(w=>w.terminate()));});
  await Promise.all(workers.map(w=>new Promise((res,rej)=>{w.once('message',m=>{assert.equal(m,'ready');res();});w.once('error',rej);} )));
  const replies=workers.map(w=>new Promise((res,rej)=>{w.once('message',res);w.once('error',rej);}));workers.forEach(w=>w.postMessage('create'));
  const [a,b]=await Promise.all(replies);assert.deepEqual(a,b);assert.equal(f.inbox.conversations().items.length,2);
});

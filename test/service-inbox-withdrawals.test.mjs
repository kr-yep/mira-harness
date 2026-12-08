import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

const hash='a'.repeat(64),project={id:'project',profileHash:'b'.repeat(64)};
const proof={transitionId:'withdraw-transition',fromRevision:10,toRevision:11};
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'mira-withdrawals-')),path=join(dir,'inbox.sqlite');let store=new ServiceInbox(path);
  store.registerConversation('chat','work',project);
  store.registerConversation('other','other-work',{id:'other-project',profileHash:'c'.repeat(64)});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {path,get store(){return store;},reopen(){store.close();store=new ServiceInbox(path);},
    sql(fn){const db=new DatabaseSync(path);try{return fn(db);}finally{db.close();}}};
}
function draft(store,id='file',conversationId='chat'){
  return store.registerFileDraft({conversationId,clientUploadId:id,name:'raw.txt',format:'.txt',observedMediaType:'text/plain',
    sha256:hash,byteLength:4,blob:{datasetId:'raw',sourceId:id,version:1,hash}});
}
function submit(store,id,file,conversationId='chat',workId='work'){
  return store.submit({conversationId,clientRequestId:id,binding:{workId,revision:1},message:'literal message',
    ...(file?{attachments:[{uploadId:file.uploadId,sha256:file.sha256}]}:{})});
}
function accepted(store,id='file') {const file=draft(store,id);return {file,item:submit(store,'input-'+id,file)};}
const messageHash=message=>createHash('sha256').update(message,'utf8').digest('hex');
const resolution=(item,disposition='queued',evidenceHash='e'.repeat(64))=>({requestId:item.id,disposition,evidenceHash});

test('intent survives crash boundary and blocks admission/claims without changing file or old events',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),otherDraft=draft(f.store,'fresh');
  const before=f.store.fileDraft('chat',file.uploadId),events=f.sql(db=>db.prepare('SELECT * FROM inbox_events').all());
  const intent=f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  assert.equal(intent.state,'pending');assert.equal(intent.wasPaused,false);assert.equal(intent.sha256,hash);
  assert.deepEqual(intent.project,project);assert.equal(intent.workId,'work');
  assert.deepEqual(f.store.fileDraft('chat',file.uploadId),before);assert.equal(f.store.isPaused('work'),false);
  f.reopen();assert.deepEqual(f.store.fileWithdrawal('withdraw'),intent);
  assert.deepEqual(f.store.pendingFileWithdrawals(),[intent]);assert.deepEqual(f.store.pendingFileWithdrawals('work'),[intent]);
  assert.deepEqual(f.store.pendingFileWithdrawals('other-work'),[]);
  assert.deepEqual(f.store.fileWithdrawalForUpload('chat',file.uploadId),intent);
  assert.equal(f.store.fileWithdrawalForUpload('other',file.uploadId),undefined);
  assert.deepEqual(f.store.attachmentAvailability(item.id),[{uploadId:file.uploadId,status:'accepted',revision:2,available:false}]);
  assert.throws(()=>submit(f.store,'new-attachment',file),/file-unavailable/);
  assert.throws(()=>submit(f.store,'new-draft',otherDraft),/file-unavailable/);
  assert.equal(f.store.fileDraft('chat',otherDraft.uploadId).status,'draft');
  assert.deepEqual(submit(f.store,'input-file',file),item);assert.equal(f.store.claimNext('owner'),undefined);
  assert.throws(()=>f.store.pauseWork('work',false),/file-withdrawal-pending/);
  const after=f.sql(db=>db.prepare('SELECT * FROM inbox_events').all());
  assert.deepEqual(after.slice(0,events.length),events);assert.equal(after.length,events.length+1);
  assert.equal(after.at(-1).kind,'source-invalidated');assert.equal(JSON.parse(after.at(-1).data).id,item.id);
  const other=submit(f.store,'other-input',undefined,'other','other-work');
  assert.equal(f.store.claimNext('owner').request.id,other.id);
  assert.equal(f.sql(db=>db.prepare('PRAGMA user_version').get().user_version),7);
});

test('operation retries are exact, reject scope/revision/hash conflicts and never accept drafts/discards',t=>{
  const f=fixture(t),{file}=accepted(f.store),{file:second}=accepted(f.store,'second');
  const intent=f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  assert.deepEqual(f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw'),intent);
  for(const args of [['chat',file.uploadId,3,'withdraw'],['chat',second.uploadId,2,'withdraw'],
    ['other',file.uploadId,2,'withdraw'],['chat',file.uploadId,2,'different-operation']])
    assert.throws(()=>f.store.beginFileWithdrawal(...args),/file-withdrawal-conflict/);
  const raw=draft(f.store,'draft');assert.throws(()=>f.store.beginFileWithdrawal('chat',raw.uploadId,1,'draft-op'),/file-not-accepted/);
  f.store.discardFileDraft('chat',raw.uploadId,1);
  assert.throws(()=>f.store.beginFileWithdrawal('chat',raw.uploadId,2,'discard-op'),/file-not-accepted/);
  assert.throws(()=>f.store.beginFileWithdrawal('chat',second.uploadId,1,'stale'),/file-revision-conflict/);
  const original=f.sql(db=>db.prepare('SELECT metadata FROM inbox_file_drafts WHERE id=?').get(file.uploadId).metadata);
  f.sql(db=>{const changed=JSON.parse(original);changed.sha256='d'.repeat(64);
    db.prepare('UPDATE inbox_file_drafts SET metadata=? WHERE id=?').run(JSON.stringify(changed),file.uploadId);});
  assert.throws(()=>f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw'),/file-withdrawal-conflict/);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof),/file-withdrawal-conflict/);
  f.sql(db=>db.prepare('UPDATE inbox_file_drafts SET metadata=? WHERE id=?').run(original,file.uploadId));
  const other=draft(f.store,'other-file','other');submit(f.store,'other-attached',other,'other','other-work');
  assert.throws(()=>f.store.beginFileWithdrawal('other',other.uploadId,2,'withdraw'),/file-withdrawal-conflict/);
  assert.throws(()=>f.store.beginFileWithdrawal('other',file.uploadId,2,'wrong-scope'),/file-withdrawal-conflict/);
  f.sql(db=>{const changed=JSON.parse(original);changed.workId='other-work';
    db.prepare('UPDATE inbox_file_drafts SET metadata=? WHERE id=?').run(JSON.stringify(changed),file.uploadId);});
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof),/file-scope-conflict/);
  f.sql(db=>db.prepare('UPDATE inbox_file_drafts SET metadata=? WHERE id=?').run(original,file.uploadId));
  f.sql(db=>db.prepare('UPDATE conversation_projects SET projectId=? WHERE conversationId=?').run('changed','chat'));
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof),/file-scope-conflict/);
  assert.equal(f.store.fileWithdrawal('withdraw').state,'pending');
});

test('completion preserves immutable manifest, raw metadata and old events with an idempotent receipt',t=>{
  const f=fixture(t),{file,item}=accepted(f.store);
  const raw=f.sql(db=>db.prepare('SELECT canonical,metadata FROM inbox_file_drafts WHERE id=?').get(file.uploadId));
  const events=f.sql(db=>db.prepare('SELECT * FROM inbox_events').all());
  f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  const receipt=f.store.completeFileWithdrawal('withdraw',proof);
  assert.equal(receipt.state,'completed');assert.deepEqual(receipt.proof,proof);
  assert.deepEqual(f.store.completeFileWithdrawal('withdraw',{toRevision:11,transitionId:proof.transitionId,fromRevision:10}),receipt);
  assert.deepEqual(f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw'),receipt);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',{...proof,transitionId:'another'}),/file-withdrawal-conflict/);
  assert.equal(f.store.fileDraft('chat',file.uploadId).status,'withdrawn');assert.equal(f.store.fileDraft('chat',file.uploadId).revision,3);
  assert.deepEqual(f.store.pendingFileWithdrawals(),[]);assert.deepEqual(f.store.fileWithdrawalForUpload('chat',file.uploadId),receipt);
  assert.throws(()=>submit(f.store,'new',file),/file-unavailable/);assert.deepEqual(submit(f.store,'input-file',file),item);
  assert.deepEqual(f.store.get(item.id),item);
  assert.deepEqual(f.sql(db=>db.prepare('SELECT canonical,metadata FROM inbox_file_drafts WHERE id=?').get(file.uploadId)),raw);
  const after=f.sql(db=>db.prepare('SELECT * FROM inbox_events').all());
  assert.deepEqual(after.slice(0,events.length),events);assert.equal(after.length,events.length+1);
  assert.equal(after.at(-1).kind,'source-invalidated');assert.equal(JSON.parse(after.at(-1).data).id,item.id);
  f.reopen();assert.deepEqual(f.store.fileWithdrawal('withdraw'),receipt);
  assert.deepEqual(f.store.fileWithdrawalForUpload('chat',file.uploadId),receipt);
  assert.equal(f.store.attachmentAvailability(item.id)[0].available,false);
});

test('invalid proof is rejected atomically, completion storage failure retains pending gate',t=>{
  const f=fixture(t),{file}=accepted(f.store);f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  for(const invalid of [null,{...proof,toRevision:12},{...proof,fromRevision:0,toRevision:1},{...proof,extra:true},
    {...proof,transitionId:''},{...proof,fromRevision:1.5,toRevision:2.5},{...proof,fromRevision:Number.MAX_SAFE_INTEGER,toRevision:Number.MAX_SAFE_INTEGER+1}])
    assert.throws(()=>f.store.completeFileWithdrawal('withdraw',invalid),/invalid-file-withdrawal-proof/);
  assert.throws(()=>f.store.completeFileWithdrawal('missing',proof),/file-withdrawal-not-found/);
  f.sql(db=>db.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE ON inbox_file_withdrawals BEGIN SELECT RAISE(ABORT,'private'); END"));
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof),/inbox-storage-failure/);
  assert.equal(f.store.fileDraft('chat',file.uploadId).status,'accepted');assert.equal(f.store.fileDraft('chat',file.uploadId).revision,2);
  f.reopen();assert.equal(f.store.fileWithdrawal('withdraw').state,'pending');assert.equal(f.store.claimNext('owner'),undefined);
});

test('failed intent transaction leaves accepted admission unchanged and can retry',t=>{
  const f=fixture(t),{file,item}=accepted(f.store);
  f.sql(db=>db.exec("CREATE TRIGGER fail_intent BEFORE INSERT ON inbox_file_withdrawals BEGIN SELECT RAISE(ABORT,'private'); END"));
  assert.throws(()=>f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw'),/inbox-storage-failure/);
  assert.equal(f.store.fileWithdrawal('withdraw'),undefined);assert.deepEqual(f.store.pendingFileWithdrawals(),[]);
  assert.equal(f.store.attachmentAvailability(item.id)[0].available,true);assert.equal(f.store.isPaused('work'),false);
  f.sql(db=>db.exec('DROP TRIGGER fail_intent'));
  assert.equal(f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw').state,'pending');
  f.store.pauseWork('work');f.store.completeFileWithdrawal('withdraw',proof);
  assert.equal(f.store.isPaused('work'),true);
});

test('user pauses remain independent, multiple pending uploads keep work gated until all complete',t=>{
  const f=fixture(t),{file}=accepted(f.store),{file:second}=accepted(f.store,'second');
  f.store.pauseWork('work');
  assert.equal(f.store.beginFileWithdrawal('chat',file.uploadId,2,'one').wasPaused,true);
  f.store.beginFileWithdrawal('chat',second.uploadId,2,'two');f.store.completeFileWithdrawal('one',proof);
  assert.throws(()=>f.store.pauseWork('work',false),/file-withdrawal-pending/);
  f.store.completeFileWithdrawal('two',{...proof,transitionId:'two-transition'});
  assert.equal(f.store.isPaused('work'),true);assert.equal(f.store.claimNext('owner'),undefined);
  f.store.pauseWork('work',false);assert.ok(f.store.claimNext('owner'));
});

test('running executor and recovery state are preserved but continuation resume is gated',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),claim=f.store.claimNext('owner');
  f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  assert.deepEqual(f.store.running(),[claim.request]);
  assert.throws(()=>f.store.requeueContinuation(item.id),/inbox-executor-still-live/);
  f.store.executorStopped('owner');assert.throws(()=>f.store.requeueContinuation(item.id),/file-withdrawal-pending/);
  f.store.completeFileWithdrawal('withdraw',proof);assert.equal(f.store.requeueContinuation(item.id).state,'queued');
});

test('no-file request shape and property ordering remain unchanged',t=>{
  const f=fixture(t),item=submit(f.store,'legacy');
  assert.deepEqual(Object.keys(item),['id','sequence','conversationId','clientRequestId','binding','message','state']);
  assert.deepEqual(submit(f.store,'legacy'),item);assert.deepEqual(f.store.attachmentAvailability(item.id),[]);
  assert.deepEqual(f.store.events('chat')[0].data,item);assert.equal(f.store.claimNext('owner').request.id,item.id);
});

test('intent snapshots only the original queued/running roots with exact binding and UTF8 message hashes',t=>{
  const f=fixture(t),finished=submit(f.store,'finished'),finishedClaim=f.store.claimNext('owner');
  f.store.settle(finishedClaim,{state:'answered',message:'Known result',evidence:[]});
  const {file,item}=accepted(f.store),running=f.store.claimNext('owner');assert.equal(running.request.id,item.id);
  const queued=f.store.submit({conversationId:'chat',clientRequestId:'unicode',binding:{workId:'work',revision:9},message:'原始\r\n要求 😀'});
  submit(f.store,'other-queued',undefined,'other','other-work');
  const intent=f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  assert.deepEqual(intent.affectedRoots,[{requestId:item.id,binding:item.binding,messageHash:messageHash(item.message),state:'running'},
    {requestId:queued.id,binding:queued.binding,messageHash:messageHash(queued.message),state:'queued'}]);
  assert.ok(!intent.affectedRoots.some(root=>root.requestId===finished.id));
  const later=submit(f.store,'later');f.reopen();
  assert.deepEqual(f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw'),intent);
  assert.ok(!f.store.fileWithdrawal('withdraw').affectedRoots.some(root=>root.requestId===later.id));
});

test('blocked operational root is requeued atomically with retained old events and user pause',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),claim=f.store.claimNext('owner'),queued=submit(f.store,'queued');
  f.store.pauseWork('work');f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  f.store.settle(claim,{state:'blocked',message:'Local work stopped for source rotation',evidence:['old-operational-receipt']});
  const events=f.sql(db=>db.prepare('SELECT * FROM inbox_events ORDER BY sequence').all()),resolutions=[resolution(item),resolution(queued)];
  const receipt=f.store.completeFileWithdrawal('withdraw',proof,resolutions);
  assert.equal(receipt.state,'completed');assert.equal(f.store.get(item.id).state,'queued');assert.equal(f.store.get(item.id).outcome,undefined);
  assert.deepEqual({...f.sql(db=>db.prepare('SELECT executorId,token,outcome FROM inbox_requests WHERE id=?').get(item.id))},
    {executorId:null,token:null,outcome:null});
  assert.equal(f.store.isPaused('work'),true);assert.equal(f.store.claimNext('new-owner'),undefined);
  const after=f.sql(db=>db.prepare('SELECT * FROM inbox_events ORDER BY sequence').all());
  assert.deepEqual(after.slice(0,events.length),events);assert.equal(after.length,events.length+1);
  assert.equal(after.at(-1).kind,'resumed');assert.equal(JSON.parse(after.at(-1).data).id,item.id);
  assert.deepEqual(f.store.fileWithdrawalResolutions('withdraw'),resolutions);
  f.reopen();assert.deepEqual(f.store.fileWithdrawalResolutions('withdraw'),resolutions);assert.equal(f.store.isPaused('work'),true);
  f.store.pauseWork('work',false);const resumed=f.store.claimNext('new-owner');assert.equal(resumed.request.id,item.id);
  f.store.settle(resumed,{state:'answered',message:'Fresh phase completed',evidence:[]});
  const doneEvents=f.store.events('chat'),done=f.store.get(item.id);
  assert.deepEqual(f.store.completeFileWithdrawal('withdraw',proof,resolutions),receipt);
  assert.deepEqual(f.store.get(item.id),done);assert.deepEqual(f.store.events('chat'),doneEvents);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof),/file-withdrawal-resolution-conflict/);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[resolution(item,'not-resumed'),resolution(queued)]),/file-withdrawal-resolution-conflict/);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[resolution(item,'queued','f'.repeat(64)),resolution(queued)]),/file-withdrawal-resolution-conflict/);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[...resolutions].reverse()),/file-withdrawal-resolution-conflict/);
});

test('queued resolution rejects live ownership; known stopped running root is safely requeued',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),claim=f.store.claimNext('owner');f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  const before=f.store.events('chat');
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[resolution(item)]),/inbox-executor-still-live/);
  assert.equal(f.store.fileWithdrawal('withdraw').state,'pending');assert.equal(f.store.fileDraft('chat',file.uploadId).status,'accepted');
  assert.equal(f.store.fileWithdrawalResolutions('withdraw'),undefined);assert.deepEqual(f.store.get(item.id),claim.request);assert.deepEqual(f.store.events('chat'),before);
  f.store.executorStopped('owner');f.store.completeFileWithdrawal('withdraw',proof,[resolution(item)]);
  assert.equal(f.store.get(item.id).state,'queued');assert.equal(f.store.events('chat').at(-1).kind,'resumed');
});

test('not-resumed preserves a live root for inspection while completing the irreversible tombstone',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),claim=f.store.claimNext('owner');f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  const before=f.store.events('chat'),resolutions=[resolution(item,'not-resumed')];
  f.store.completeFileWithdrawal('withdraw',proof,resolutions);
  assert.equal(f.store.fileDraft('chat',file.uploadId).status,'withdrawn');assert.deepEqual(f.store.get(item.id),claim.request);
  assert.deepEqual(f.store.events('chat'),before);assert.deepEqual(f.store.fileWithdrawalResolutions('withdraw'),resolutions);
});

test('resolution validation and invalid queue targets roll back the entire final transaction',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),claim=f.store.claimNext('owner'),queued=submit(f.store,'queued');
  f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  const resolutions=[resolution(item),resolution(queued)];
  for(const invalid of [null,[],[resolution(item)],[resolution(item),resolution(item)],
    [resolution(item),{...resolution(queued),evidenceHash:'bad'}],[resolution(item),{...resolution(queued),requestId:'../bad'}],
    [resolution(item),{...resolution(queued),disposition:'answered'}],[resolution(item),{...resolution(queued),extra:true}],
    [resolution(item),{...resolution(queued),requestId:'non-original-root'}]])
    assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,invalid),/invalid-file-withdrawal-resolutions|file-withdrawal-root-conflict/);
  f.store.settle(claim,{state:'blocked',message:'Stopped locally',evidence:[]});
  // Inject terminal states to exercise the Inbox CAS boundary, independently of trusted service evidence.
  for(const state of ['answered','waiting_user','routed']){
    f.sql(db=>db.prepare('UPDATE inbox_requests SET state=? WHERE id=?').run(state,queued.id));
    const events=f.store.events('chat');
    assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,resolutions),/file-withdrawal-root-not-resumable/);
    assert.equal(f.store.get(item.id).state,'blocked');assert.deepEqual(f.store.events('chat'),events);
    assert.equal(f.store.fileDraft('chat',file.uploadId).status,'accepted');assert.equal(f.store.fileWithdrawal('withdraw').state,'pending');
    assert.equal(f.store.fileWithdrawalResolutions('withdraw'),undefined);
  }
  f.sql(db=>db.prepare("UPDATE inbox_requests SET state='queued',message='changed original text' WHERE id=?").run(queued.id));
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,resolutions),/file-withdrawal-root-conflict/);
  f.sql(db=>db.prepare('UPDATE inbox_requests SET message=?,revision=2 WHERE id=?').run(queued.message,queued.id));
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,resolutions),/file-withdrawal-root-conflict/);
});

test('resolution insert failure rolls back requeue, resumed events, tombstone and proof',t=>{
  const f=fixture(t),{file,item}=accepted(f.store),claim=f.store.claimNext('owner');f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  f.store.settle(claim,{state:'blocked',message:'Stopped locally',evidence:[]});const before=f.store.events('chat');
  f.sql(db=>db.exec("CREATE TRIGGER fail_resolution BEFORE INSERT ON inbox_file_withdrawal_resolutions BEGIN SELECT RAISE(ABORT,'private'); END"));
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[resolution(item)]),/inbox-storage-failure/);
  assert.equal(f.store.get(item.id).state,'blocked');assert.deepEqual(f.store.events('chat'),before);
  assert.equal(f.store.fileWithdrawal('withdraw').state,'pending');assert.equal(f.store.fileDraft('chat',file.uploadId).status,'accepted');
  assert.equal(f.store.fileWithdrawalResolutions('withdraw'),undefined);
});

test('legacy intents have no reconstructed roots and default completion remains unchanged',t=>{
  const f=fixture(t),{file,item}=accepted(f.store);f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');
  f.sql(db=>{const row=db.prepare('SELECT intent FROM inbox_file_withdrawals WHERE operationId=?').get('withdraw'),intent=JSON.parse(row.intent);
    delete intent.affectedRoots;db.prepare('UPDATE inbox_file_withdrawals SET intent=? WHERE operationId=?').run(JSON.stringify(intent),'withdraw');
    db.exec('DROP TABLE inbox_file_withdrawal_resolutions');});
  const before=f.sql(db=>db.prepare('SELECT intent FROM inbox_file_withdrawals WHERE operationId=?').get('withdraw').intent);
  f.reopen();assert.equal(f.store.fileWithdrawal('withdraw').affectedRoots,undefined);
  assert.equal(f.sql(db=>db.prepare('SELECT intent FROM inbox_file_withdrawals WHERE operationId=?').get('withdraw').intent),before);
  assert.equal(f.sql(db=>db.prepare('PRAGMA user_version').get().user_version),7);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[resolution(item)]),/file-withdrawal-root-conflict/);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof,[]),/file-withdrawal-root-conflict/);
  const events=f.store.events('chat'),receipt=f.store.completeFileWithdrawal('withdraw',proof);
  assert.deepEqual(f.store.completeFileWithdrawal('withdraw',proof),receipt);assert.deepEqual(f.store.get(item.id),item);
  assert.deepEqual(f.store.events('chat'),events);assert.equal(f.store.fileWithdrawalResolutions('withdraw'),undefined);
});

test('explicit empty root resolution is stored distinctly from omitted default completion',t=>{
  const f=fixture(t),{file}=accepted(f.store),claim=f.store.claimNext('owner');f.store.settle(claim,{state:'answered',message:'Done',evidence:[]});
  const intent=f.store.beginFileWithdrawal('chat',file.uploadId,2,'withdraw');assert.deepEqual(intent.affectedRoots,[]);
  const receipt=f.store.completeFileWithdrawal('withdraw',proof,[]);assert.deepEqual(f.store.fileWithdrawalResolutions('withdraw'),[]);
  assert.deepEqual(f.store.completeFileWithdrawal('withdraw',proof,[]),receipt);
  assert.throws(()=>f.store.completeFileWithdrawal('withdraw',proof),/file-withdrawal-resolution-conflict/);
});

test('withdrawal executor stop inspection validates running and settled roots without requiring absent outcome',t=>{
  const f=fixture(t),queued=submit(f.store,'queued');
  assert.throws(()=>f.store.assertWithdrawalExecutorStopped(queued.id),/inbox-recovery-owner-unverified/);
  const claim=f.store.claimNext('owner');
  assert.throws(()=>f.store.assertWithdrawalExecutorStopped(queued.id),/inbox-executor-still-live/);
  f.store.settle(claim,{state:'blocked',message:'Known local stop before plan record',evidence:[]});
  assert.throws(()=>f.store.assertWithdrawalExecutorStopped(queued.id),/inbox-executor-still-live/);
  f.store.executorStopped('owner');assert.doesNotThrow(()=>f.store.assertWithdrawalExecutorStopped(queued.id));
  const outcome=f.store.get(queued.id);f.reopen();assert.doesNotThrow(()=>f.store.assertWithdrawalExecutorStopped(queued.id));
  assert.deepEqual(f.store.get(queued.id),outcome);
});

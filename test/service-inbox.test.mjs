import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

const input=(id,extra={})=>({conversationId:'chat',clientRequestId:id,binding:{workId:'work',revision:1},message:'Original requirement\nwith formatting',...extra});
const outcome={state:'answered',message:'Verified result',evidence:['artifact-one']};
function fixture(t){
  const directory=mkdtempSync(join(tmpdir(),'mira-service-inbox-')),file=join(directory,'inbox.sqlite');
  let store=new ServiceInbox(file);
  t.after(()=>{store.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-service-inbox-'));rmSync(directory,{recursive:true,force:true});});
  return {file,get store(){return store;},reopen(){store.close();store=new ServiceInbox(file);}};
}
test('input and event are durable, duplicated browser submissions do not duplicate work',t=>{
  const f=fixture(t),first=f.store.submit(input('one'));f.reopen();
  assert.deepEqual(f.store.submit(input('one')),first);assert.equal(f.store.events('chat').length,1);
  for(const change of [{message:'changed'},{binding:{workId:'work',revision:2}},{binding:{workId:'other',revision:1}}])
    assert.throws(()=>f.store.submit(input('one',change)),/request-conflict/);
  assert.equal(f.store.get(first.id).message,input('one').message);
  assert.notEqual(f.store.submit(input('one',{conversationId:'other-chat'})).id,first.id);
});

test('rows stored with the retired waiting_user state still load, list, replay and rerun as answered',t=>{
 const f=fixture(t),item=f.store.submit(input('question')),claim=f.store.claimNext('executor');
 f.store.settle(claim,{state:'answered',message:'Which file?'});f.store.close();
 const legacy={state:'waiting_user',message:'Which file?',evidence:['source-old'],diagnostics:[{requestId:'agy-old',state:'unconfirmed',revision:1}]};
 const db=new DatabaseSync(f.file);
 try{db.prepare('UPDATE inbox_requests SET state=?,outcome=? WHERE id=?').run('waiting_user',JSON.stringify(legacy),item.id);
  for(const row of db.prepare('SELECT sequence,data FROM inbox_events WHERE requestId=?').all(item.id)){
   const data=JSON.parse(row.data);if(data.outcome)db.prepare('UPDATE inbox_events SET data=? WHERE sequence=?').run(JSON.stringify({...data,state:'waiting_user',outcome:legacy}),row.sequence);}
 }finally{db.close();}
 f.reopen();
 const loaded=f.store.get(item.id);assert.equal(loaded.state,'answered');assert.equal(loaded.outcome.state,'answered');assert.equal(loaded.outcome.message,'Which file?');
 const settled=f.store.events('chat').find(e=>e.kind==='settled');assert.equal(settled.data.state,'answered');assert.equal(settled.data.outcome.state,'answered');
 assert.equal(f.store.rerunSource('chat','work',item.id).id,item.id);
});
test('same work is serialized across clients and revisions; independent work is eligible',t=>{
  const f=fixture(t);const a=f.store.submit(input('a')),b=f.store.submit(input('b',{conversationId:'phone',binding:{workId:'work',revision:2}}));
  const c=f.store.submit(input('c',{binding:{workId:'other-work',revision:1}}));
  const first=f.store.claimNext('executor-a');assert.equal(first.request.id,a.id);
  const independent=f.store.claimNext('executor-b');assert.equal(independent.request.id,c.id);
  assert.equal(f.store.claimNext('executor-c'),undefined);
  f.store.settle(first,outcome);assert.equal(f.store.claimNext('executor-d').request.id,b.id);
});
test('settlement is owned and idempotent, and event replay excludes internal fencing tokens',t=>{
  const f=fixture(t);f.store.submit(input('one'));const claim=f.store.claimNext('executor');
  assert.throws(()=>f.store.settle({...claim,token:'wrong'},outcome),/owner-conflict/);
  assert.throws(()=>f.store.settle({...claim,executorId:'other'},outcome),/owner-conflict/);
  const done=f.store.settle(claim,outcome);f.reopen();assert.deepEqual(f.store.settle(claim,outcome),done);
  assert.throws(()=>f.store.settle(claim,{...outcome,message:'changed'}),/outcome-conflict/);
  const events=f.store.events('chat');assert.deepEqual(events.map(e=>e.kind),['submitted','started','settled']);
  assert.deepEqual(events.map(e=>e.data.state),['queued','running','answered']);
  assert.ok(!JSON.stringify(events).includes(claim.token));assert.ok(!JSON.stringify(events).includes('executorId'));
  assert.deepEqual(f.store.events('chat',events[0].sequence,1),[events[1]]);
  assert.deepEqual(f.store.events('chat',events[2].sequence),[]);assert.deepEqual(f.store.events('unrelated'),[]);
});
test('invalid input, outcomes and cursors leave no extra records or events',t=>{
  const f=fixture(t);
  for(const change of [{message:''},{message:'x'.repeat(65537)},{clientRequestId:'bad/id'},{binding:{workId:'work',revision:0}}])
    assert.throws(()=>f.store.submit(input('one',change)),/invalid/);
  assert.deepEqual(f.store.events('chat'),[]);f.store.submit(input('one'));const claim=f.store.claimNext('executor');
  assert.throws(()=>f.store.settle(claim,{state:'completed',message:'fake',evidence:[]}),/invalid/);
  assert.equal(f.store.get(claim.request.id).state,'running');assert.equal(f.store.events('chat').length,2);
  for(const [after,limit] of [[-1,10],[0,0],[0,501],[1.1,10]])assert.throws(()=>f.store.events('chat',after,limit),/invalid/);
});
function claimInChild(file,id){
  const moduleUrl=new URL('../src/runtime/main/service-inbox.ts',import.meta.url).href;
  const code=`import {ServiceInbox} from ${JSON.stringify(moduleUrl)};const store=new ServiceInbox(process.argv[1]);
    const claim=store.claimNext(process.argv[2]);console.log(JSON.stringify(claim?.request.id??null));process.exit(0);`;
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,file,id],{windowsHide:true});
    let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
    child.on('error',reject);child.on('close',code=>code===0?resolve(JSON.parse(stdout)):reject(Error(stderr)));
  });
}
test('competing processes claim once; exit without settlement remains running across reopen',async t=>{
  const f=fixture(t),a=f.store.submit(input('a'));f.store.submit(input('b'));
  const claims=await Promise.all([claimInChild(f.file,'process-a'),claimInChild(f.file,'process-b'),claimInChild(f.file,'process-c')]);
  assert.deepEqual(claims.filter(Boolean),[a.id]);f.reopen();
  assert.equal(f.store.running().length,1);assert.equal(f.store.running()[0].id,a.id);
  assert.equal(f.store.claimNext('restarted-service'),undefined);
  assert.deepEqual(f.store.events('chat').map(e=>e.kind),['submitted','submitted','started']);
});

test('interrupted-input reconciliation requires stopped owner and evidence; retains input and rejects conflicting replay',t=>{
  const f=fixture(t),a=f.store.submit(input('a'));const claim=f.store.claimNext('owner');
  const decision={executionStopped:true,evidence:'host verified executor and transports stopped; provider state still unknown'};
  assert.throws(()=>f.store.reconcileInterrupted(a.id,decision),/still-live/);
  for(const invalid of [undefined,{}, {...decision,evidence:''}, {...decision,executionStopped:false}])
    assert.throws(()=>f.store.reconcileInterrupted(a.id,invalid),/evidence-required/);
  f.store.executorStopped('owner');const done=f.store.reconcileInterrupted(a.id,decision);
  assert.equal(done.state,'blocked');assert.equal(done.message,a.message);f.reopen();
  assert.deepEqual(f.store.reconcileInterrupted(a.id,decision),done);
  assert.throws(()=>f.store.reconcileInterrupted(a.id,{...decision,evidence:'changed'}),/conflict/);
  assert.throws(()=>f.store.settle(claim,outcome),/outcome-conflict/);
  assert.equal(f.store.events('chat').filter(e=>e.kind==='settled').length,1);
  assert.equal(f.store.list('work')[0].id,a.id);assert.deepEqual(f.store.list('other'),[]);
  assert.throws(()=>f.store.list('work',501),/invalid/);
});


test('trash is durable and reversible without losing history, bindings or original creation receipt',t=>{
 const f=fixture(t),chat=f.store.createConversation('trash-test');
 f.store.setConversationTrashed(chat.id,true);f.store.setConversationTrashed(chat.id,true);f.reopen();
 assert.equal(f.store.conversations().items.length,0);assert.equal(f.store.conversations(undefined,true).items[0].id,chat.id);
 assert.deepEqual(f.store.createConversation('trash-test'),chat);
 assert.throws(()=>f.store.submit(input('blocked',{conversationId:chat.id,binding:{workId:chat.workId,revision:1}})),/conversation-trashed/);
 f.store.setConversationTrashed(chat.id,false);assert.equal(f.store.conversations().items[0].id,chat.id);
 f.store.submit(input('queued',{conversationId:chat.id,binding:{workId:chat.workId,revision:1}}));
 assert.throws(()=>f.store.setConversationTrashed(chat.id,true),/conversation-work-active/);
 assert.equal(f.store.conversationTrashed(chat.id),false);assert.equal(f.store.events(chat.id).length,1);
});


test('accepted request replay survives trash while new requests and changed replays remain rejected',t=>{
 const f=fixture(t),chat=f.store.createConversation('replay-trash');
 const original=input('accepted',{conversationId:chat.id,binding:{workId:chat.workId,revision:1}});
 const row=f.store.submit(original),claim=f.store.claimNext('executor');f.store.settle(claim,outcome);
 f.store.setConversationTrashed(chat.id,true);f.reopen();const events=f.store.events(chat.id).length;
 assert.equal(f.store.submit(original).id,row.id);assert.equal(f.store.submit(original).state,'answered');
 assert.equal(f.store.events(chat.id).length,events);assert.equal(f.store.conversationTrashed(chat.id),true);
 assert.throws(()=>f.store.submit({...original,message:'changed'}),/request-conflict/);
 assert.throws(()=>f.store.submit({...original,clientRequestId:'new'}),/conversation-trashed/);
});


test('rename survives reopen, first-message titling and trash without changing work identity',t=>{
 const f=fixture(t),chat=f.store.createConversation('rename-test');
 const renamed=f.store.renameConversation(chat.id,'  研究  筆記  ',chat.title);
 assert.equal(renamed.title,'研究 筆記');assert.equal(renamed.workId,chat.workId);
 f.reopen();assert.equal(f.store.conversation(chat.id).title,'研究 筆記');
 f.store.submit(input('first',{conversationId:chat.id,binding:{workId:chat.workId,revision:1}}));
 assert.equal(f.store.conversation(chat.id).title,'研究 筆記');
 assert.deepEqual(f.store.renameConversation(chat.id,'研究 筆記',chat.title),renamed);
 assert.throws(()=>f.store.renameConversation(chat.id,'舊頁面覆寫',chat.title),/conversation-title-changed/);
 for(const bad of ['', '  ', 'a'.repeat(121), 'line\nbreak', '\0'])assert.throws(()=>f.store.renameConversation(chat.id,bad,renamed.title),/invalid-conversation-title/);
 assert.throws(()=>f.store.renameConversation('missing','名稱','before'),/conversation-not-found/);
 const claim=f.store.claimNext('executor');f.store.settle(claim,outcome);const events=f.store.events(chat.id);f.store.setConversationTrashed(chat.id,true);
 f.store.renameConversation(chat.id,'已歸檔','研究 筆記');f.store.setConversationTrashed(chat.id,false);
 assert.equal(f.store.conversations().items[0].title,'已歸檔');assert.deepEqual(f.store.events(chat.id),events);
});


test('automatic titles strip control characters without altering original user text',t=>{
 const f=fixture(t),chat=f.store.createConversation('control-title');
 const first=f.store.submit(input('control',{conversationId:chat.id,binding:{workId:chat.workId,revision:1},message:'\x01'}));
 assert.equal(f.store.conversation(chat.id).title,'新對話');assert.equal(first.message,'\x01');
 f.store.submit(input('legacy-control',{conversationId:'legacy',binding:{workId:'legacy-work',revision:1},message:'甲\x01乙'}));
 assert.equal(f.store.registerConversation('legacy','legacy-work').title,'甲 乙');
});


test('NUL text is rejected before persistence instead of accepting a truncated SQLite string',t=>{
 const f=fixture(t),chat=f.store.createConversation('nul-rejected');
 assert.throws(()=>f.store.submit(input('nul',{conversationId:chat.id,binding:{workId:chat.workId,revision:1},message:'甲\0乙'})),/input-contains-nul/);
 assert.equal(f.store.events(chat.id).length,0);assert.equal(f.store.conversation(chat.id).title,chat.title);
});

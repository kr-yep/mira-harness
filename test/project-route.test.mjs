import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

const projectA={id:'a',profileHash:'a'.repeat(64)},projectB={id:'b',profileHash:'b'.repeat(64)};
const answer={state:'answered',message:'Actual destination delivery',evidence:[]};
function fixture(t){
  const directory=mkdtempSync(join(tmpdir(),'mira-project-route-')),file=join(directory,'inbox.sqlite');
  let store=new ServiceInbox(file);
  t.after(()=>{store.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-project-route-'));rmSync(directory,{recursive:true,force:true});});
  return {file,get store(){return store;},reopen(){store.close();store=new ServiceInbox(file);}};
}
function source(f,message='  Original\r\n繁體中文 🧪\n\tkeep spaces  '){
  const chat=f.store.createConversation('source',projectA);
  const item=f.store.submit({conversationId:chat.id,clientRequestId:'input',binding:{workId:chat.workId,revision:7},message});
  return {chat,item,claim:f.store.claimNext('owner')};
}
test('route atomically preserves exact input and immutable scopes without claiming task completion',t=>{
  const f=fixture(t),{chat,item,claim}=source(f);
  const routed=f.store.settleProjectRoute(claim,projectB);
  assert.equal(routed.source.state,'routed');assert.equal(routed.source.outcome,undefined);
  assert.deepEqual(routed.source.route,{conversationId:routed.conversation.id,requestId:routed.target.id,project:projectB});
  assert.equal(routed.target.message,item.message);assert.equal(routed.target.routedFrom,item.id);
  assert.equal(routed.target.state,'queued');assert.equal(routed.target.binding.revision,1);
  assert.notEqual(routed.target.binding.workId,item.binding.workId);
  assert.deepEqual(f.store.conversation(chat.id).project,projectA);
  assert.deepEqual(routed.conversation.project,projectB);
  assert.deepEqual(f.store.events(chat.id).map(e=>e.kind),['submitted','started','routed']);
  assert.deepEqual(f.store.events(routed.conversation.id).map(e=>e.kind),['submitted']);
  f.reopen();assert.deepEqual(f.store.settleProjectRoute(claim,projectB),routed);
  const child=f.store.claimNext('child-owner');assert.equal(child.request.id,routed.target.id);
  f.store.settle(child,answer);
  const replay=f.store.settleProjectRoute(claim,projectB);
  assert.equal(replay.source.state,'routed');assert.deepEqual(replay.target.outcome,answer);
  assert.equal(f.store.conversations().items.length,2);assert.equal(f.store.events(chat.id).length,3);
});
test('changed destinations, ownership, ordinary settlement, and forwarded reroutes cannot overwrite a route',t=>{
  const f=fixture(t),{claim}=source(f);
  for(const forged of [{...claim,token:'forged'},{...claim,executorId:'other'}])
    assert.throws(()=>f.store.settleProjectRoute(forged,projectB),/owner-conflict/);
  assert.throws(()=>f.store.settleProjectRoute(claim,projectA),/same-project/);
  for(const p of [undefined,{...projectB,profileHash:'x'},{...projectB,path:'untrusted'}])
    assert.throws(()=>f.store.settleProjectRoute(claim,p),/invalid-conversation-project/);
  assert.equal(f.store.conversations().items.length,1);
  const route=f.store.settleProjectRoute(claim,projectB);
  for(const p of [projectA,{...projectB,profileHash:'c'.repeat(64)}])
    assert.throws(()=>f.store.settleProjectRoute(claim,p),/project-conflict/);
  assert.throws(()=>f.store.settle(claim,answer),/not-running/);
  assert.throws(()=>f.store.recoverCompleted(claim.request.id,claim.request.message,answer),/not-running/);
  const child=f.store.claimNext('child');
  assert.throws(()=>f.store.settleProjectRoute(child,projectA),/already-forwarded/);
  f.store.settle(child,{state:'answered',message:'Need clarification',evidence:[]});
  // A later human input has independent routing authority, unlike a model-forwarded input.
  f.store.submit({conversationId:route.conversation.id,clientRequestId:'new-human-input',binding:route.target.binding,message:'Now work in project A'});
  const followup=f.store.claimNext('child');
  assert.equal(f.store.settleProjectRoute(followup,projectA).conversation.project.id,'a');
});
test('source and child pauses survive restart and do not convert queued work into a terminal result',t=>{
  const f=fixture(t),{chat,claim}=source(f);
  f.store.pauseWork(chat.workId);
  assert.throws(()=>f.store.settleProjectRoute(claim,projectB),/work-paused/);
  assert.equal(f.store.conversations().items.length,1);f.store.pauseWork(chat.workId,false);
  const route=f.store.settleProjectRoute(claim,projectB);
  f.store.pauseWork(chat.workId);f.reopen();assert.equal(f.store.claimNext('child'),undefined);
  assert.equal(f.store.get(route.target.id).state,'queued');
  f.store.pauseWork(route.conversation.workId);f.store.pauseWork(chat.workId,false);
  assert.equal(f.store.claimNext('child'),undefined);
  f.store.pauseWork(route.conversation.workId,false);
  assert.equal(f.store.claimNext('child').request.id,route.target.id);
  // A pause committed after a claim is not a transport cancellation receipt.
  f.store.pauseWork(chat.workId);assert.equal(f.store.get(route.target.id).state,'running');
});
test('recovery requires a stopped executor and the original input, then replays one durable destination',t=>{
  const f=fixture(t),{item,claim}=source(f);
  assert.throws(()=>f.store.recoverProjectRoute(item.id,item.message,projectB),/still-live/);
  f.store.executorStopped('owner');f.reopen();
  assert.throws(()=>f.store.recoverProjectRoute(item.id,'altered input',projectB),/input-conflict/);
  assert.equal(f.store.conversations().items.length,1);
  const route=f.store.recoverProjectRoute(item.id,item.message,projectB);f.reopen();
  assert.deepEqual(f.store.recoverProjectRoute(item.id,item.message,projectB),route);
  assert.deepEqual(f.store.settleProjectRoute(claim,projectB),route);
  assert.equal(f.store.events(item.conversationId).filter(e=>e.kind==='routed').length,1);
});
test('failure at the final route event rolls back source, destination, binding, queue and both events',t=>{
  const f=fixture(t),{item,claim}=source(f),db=new DatabaseSync(f.file);
  try{
    db.exec(`CREATE TRIGGER fail_route_event BEFORE INSERT ON inbox_events WHEN NEW.kind='submitted' AND NEW.conversationId<>'${item.conversationId}'
      BEGIN SELECT RAISE(ABORT,'injected-route-failure'); END;`);
    assert.throws(()=>f.store.settleProjectRoute(claim,projectB),error=>{
      assert.equal(error.message,'inbox-storage-failure');assert.doesNotMatch(error.message,/injected-route-failure/);return true;
    });
    assert.equal(f.store.get(item.id).state,'running');assert.equal(f.store.get(item.id).route,undefined);
    for(const [table,count] of [['service_conversations',1],['conversation_projects',1],['inbox_requests',1],['inbox_events',2]])
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,count);
    db.exec('DROP TRIGGER fail_route_event');
    assert.equal(f.store.settleProjectRoute(claim,projectB).target.state,'queued');
  }finally{db.close();}
});
function recoverChild(file,item,project){
  const code=`import {ServiceInbox} from ${JSON.stringify(new URL('../src/runtime/main/service-inbox.ts',import.meta.url).href)};
    const store=new ServiceInbox(process.argv[1]);try{const r=store.recoverProjectRoute(process.argv[2],process.argv[3],JSON.parse(process.argv[4]));
    console.log(JSON.stringify({id:r.target.id}));}catch(e){console.log(JSON.stringify({error:e.message}));}finally{store.close();}`;
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,file,item.id,item.message,JSON.stringify(project)],{windowsHide:true});
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    child.on('error',reject);child.on('close',code=>code===0?resolve(JSON.parse(stdout)):reject(Error(stderr)));
  });
}
test('competing recovery processes agree on exactly one destination even after a lost acknowledgement',async t=>{
  const f=fixture(t),{item}=source(f);f.store.executorStopped('owner');
  const results=await Promise.all(Array.from({length:3},()=>recoverChild(f.file,item,projectB)));
  assert.ok(results.every(r=>r.id),JSON.stringify(results));assert.equal(new Set(results.map(r=>r.id)).size,1);
  f.reopen();assert.equal(f.store.conversations().items.length,2);
  assert.equal(f.store.get(item.id).route.requestId,results[0].id);
  assert.equal(f.store.events(item.conversationId).filter(e=>e.kind==='routed').length,1);
});
test('schema 4 migration preserves original input, delivery and event bytes',t=>{
  const f=fixture(t);f.store.close();const db=new DatabaseSync(f.file);
  try{
    db.exec('DROP TABLE conversation_branches; DROP TABLE inbox_rerun_intents; DROP INDEX one_project_route_child; ALTER TABLE inbox_requests DROP COLUMN route; ALTER TABLE inbox_requests DROP COLUMN routedFrom; PRAGMA user_version=4;');
    const original='  Legacy\r\n原話',outcome=JSON.stringify(answer),event=' { "untouched": true } ';
    db.prepare('INSERT INTO inbox_requests(id,conversationId,clientRequestId,workId,revision,message,state,outcome) VALUES (?,?,?,?,?,?,?,?)')
      .run('legacy','chat','first','work',3,original,'answered',outcome);
    db.prepare('INSERT INTO inbox_events(conversationId,requestId,kind,data,at) VALUES (?,?,?,?,?)').run('chat','legacy','settled',event,123);
    f.reopen();assert.equal(f.store.get('legacy').message,original);assert.deepEqual(f.store.get('legacy').outcome,answer);
    assert.equal(db.prepare('SELECT data FROM inbox_events').get().data,event);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,7);
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_branches').get().n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM inbox_rerun_intents').get().n,0);
  }finally{db.close();}
});

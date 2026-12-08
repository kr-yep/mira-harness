import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {MainContinuations} from '../src/runtime/main/main-continuation.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';

function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-continuation-bundle-')),file=join(root,'journal.sqlite'),authorityFile=join(root,'authority.sqlite');
 const grant={id:'fixture',provider:'fixture',model:'fixture',expiresAt:Date.now()+60000,maxCalls:4};
 let journal=new MainJournal(file,grant),authority=new WorkAuthority(authorityFile);authority.create('work');
 const message='Keep every original requirement. Implement and verify the whole local deliverable.';
 const binding=()=>({workId:'work',revision:authority.get('work').revision});
 const continuation=()=>new MainContinuations(journal,authority,binding());
 journal.beginInput('conversation:work:1','request',message);
 t.after(()=>{journal.close();authority.close();rmSync(root,{recursive:true,force:true});});
 return {get journal(){return journal;},get authority(){return authority;},grant,message,binding,continuation,
  phase(){return continuation().phase('request',1,message);},
  change(phase,change){journal.fixed((change.memory?'memory-change:':change.knowledge?'knowledge-change:':'context-change:')+
    'conversation:work:'+phase.revision+':'+phase.requestId,change);},
  reopen(){journal.close();authority.close();journal=new MainJournal(file,grant);authority=new WorkAuthority(authorityFile);}};
}
const capacity={hash:'capacity-change',capacity:{stopId:'stop',snapshotId:'snapshot',snapshotHash:'a'.repeat(64)}};
const context={hash:'context-change',context:{noteId:'note',noteHash:'b'.repeat(64),reason:'capacity-independent note'}};

for(const [name,change] of [['capacity',capacity],['context',context]])for(const cut of [1,2,3])
 test(name+' bundle rolls back when fixed write '+cut+' throws after writing',t=>{
  const f=fixture(t),phase=f.phase();f.change(phase,change);
  const original=f.journal.fixed.bind(f.journal);let writes=0;
  f.journal.fixed=(key,value)=>{original(key,value);if(++writes===cut)throw Error('injected-after-write-'+cut);};
  assert.throws(()=>f.continuation().plan(phase),new RegExp('injected-after-write-'+cut));
  assert.equal(writes,cut);assert.deepEqual(f.journal.entries('continuation:work:'),[]);
  assert.deepEqual(f.journal.entries('continuation-input:work:'),[]);assert.deepEqual(f.journal.entries('context-handoff-view:work:'),[]);
  assert.deepEqual(f.journal.entries('capacity-handoff-view:work:'),[]);assert.equal(f.authority.get('work').revision,1);
  f.journal.fixed=original;f.reopen();const plan=f.continuation().plan(f.phase());assert.equal(plan.ordinal,1);
  assert.deepEqual(f.continuation().input(plan.requestId),plan);assert.equal(f.journal.calls().length,0);
 });

test('fixedBatch conflicts roll back earlier writes and nested rejection preserves the unrelated transaction',t=>{
 const f=fixture(t);f.journal.fixed('existing',{answer:1});
 assert.throws(()=>f.journal.fixedBatch([['first',{answer:2}],['existing',{answer:3}],['last',{answer:4}]]),/main-state-conflict/);
 assert.equal(f.journal.get('first'),undefined);assert.equal(f.journal.get('last'),undefined);assert.deepEqual(f.journal.get('existing'),{answer:1});
 // Open an independent transaction to prove the rejected nested operation cannot roll it back.
 f.journal.db.exec('BEGIN IMMEDIATE');f.journal.put('outer',{retained:true});
 assert.throws(()=>f.journal.fixedBatch([['nested',{forbidden:true}]]),/main-state-nested-transaction/);
 assert.equal(f.journal.db.isTransaction,true);assert.deepEqual(f.journal.get('outer'),{retained:true});assert.equal(f.journal.get('nested'),undefined);
 f.journal.db.exec('COMMIT');f.reopen();assert.deepEqual(f.journal.get('outer'),{retained:true});
});

test('capacity bundle reopens with stable map/view, replays one transition, and remains host input',t=>{
 const f=fixture(t),phase=f.phase();f.change(phase,capacity);const plan=f.continuation().plan(phase);
 assert.match(plan.transitionId,/^capacity-/);assert.match(plan.message,/Host capacity continuation/);
 assert.match(plan.message,/original user requirements in work_history/);assert.match(plan.message,/read_files and list_files/);assert.match(plan.message,/not a model working note or a new user request/);
 assert.match(plan.message,/no new permission/);assert.match(plan.message,/does not change the model, grant, usage or authorization/);
 const view={...capacity.capacity,fromRevision:1,transitionId:plan.transitionId};
 assert.deepEqual(f.journal.get('capacity-handoff-view:work:2'),view);assert.equal(f.journal.get('context-handoff-view:work:2'),undefined);
 const bytes=JSON.stringify(plan);f.reopen();
 assert.equal(JSON.stringify(f.continuation().input(plan.requestId)),bytes);assert.deepEqual(f.journal.get('capacity-handoff-view:work:2'),view);
 assert.equal(JSON.stringify(f.continuation().plan(phase)),bytes);assert.equal(f.authority.get('work').revision,1);
 f.authority.amendContext('work',1,plan.transitionId);f.authority.amendContext('work',1,plan.transitionId);
 assert.equal(f.authority.get('work').revision,2);f.journal.beginInput('conversation:work:2',plan.requestId,plan.message);
 const resumed=f.phase();assert.equal(resumed.requestId,plan.requestId);assert.equal(resumed.rootRequestId,'request');
 assert.equal(f.continuation().userSource(plan),'input:conversation:work:1:request');
 assert.deepEqual(f.journal.workInputs('work',3).map(({requestId,origin,message})=>({requestId,origin,message})),[
  {requestId:'request',origin:'user',message:f.message},{requestId:plan.requestId,origin:'host-continuation',message:plan.message}]);
 assert.deepEqual(f.journal.grant,f.grant);assert.deepEqual(f.journal.calls(),[]);assert.equal(f.continuation().plan(resumed),undefined);
 f.reopen();assert.equal(f.authority.get('work').revision,2);assert.equal(f.phase().requestId,plan.requestId);assert.deepEqual(f.journal.calls(),[]);
});

test('legacy memory plan keeps its serialized property order, IDs, message and two-record shape',t=>{
 const f=fixture(t),phase=f.phase(),change={hash:'memory-hash',memory:{id:'preference',version:2,status:'retracted'}};f.change(phase,change);
 const identity=digest({work:'work',root:'request',fromRevision:1}),expected={rootRequestId:'request',rootRevision:1,ordinal:1,fromRevision:1,
  revision:2,previousRequestId:'request',requestId:'continue-'+identity.slice(0,40),transitionId:'memory-'+identity,
  message:'Host continuation of the same unfinished user request. The recorded memory change has already succeeded; do not repeat it. Use the retained user requirements in work_history and current memory to complete the remaining work, or ask a focused question for a real missing condition. This host message grants no new permissions.',change,artifacts:[]};
 const plan=f.continuation().plan(phase);assert.equal(JSON.stringify(plan),JSON.stringify(expected));
 const stored=f.journal.db.prepare('SELECT value FROM state WHERE key=?').get('continuation:work:request:1');
 assert.equal(stored.value,JSON.stringify(expected));assert.deepEqual(f.journal.entries('context-handoff-view:work:'),[]);
 assert.deepEqual(f.journal.entries('capacity-handoff-view:work:'),[]);assert.deepEqual(f.continuation().input(plan.requestId),expected);
});

test('capacity, memory and context variants share one root and three-ordinal limit; an outcome prohibits a successor',t=>{
 const f=fixture(t),changes=[capacity,{hash:'memory',memory:{id:'preference',version:1,status:'active'}},context];
 for(const [index,change] of changes.entries()){
  const phase=f.phase();f.change(phase,change);const plan=f.continuation().plan(phase);
  assert.equal(plan.ordinal,index+1);assert.equal(plan.rootRequestId,'request');assert.equal(plan.rootRevision,1);
  f.authority.amendContext('work',phase.revision,plan.transitionId);
  f.journal.beginInput('conversation:work:'+plan.revision,plan.requestId,plan.message);
 }
 const phase=f.phase();f.change(phase,{...capacity,hash:'second-capacity',capacity:{...capacity.capacity,stopId:'second-stop'}});
 assert.throws(()=>f.continuation().plan(phase),/memory-continuation-limit/);
 assert.equal(f.journal.entries('continuation:work:request:').length,3);assert.equal(f.authority.get('work').revision,4);assert.deepEqual(f.journal.calls(),[]);
 f.journal.fixed('outcome:conversation:work:4:'+phase.requestId,{state:'blocked',message:'authoritative outcome',evidence:[]});
 assert.equal(f.continuation().plan(phase),undefined);assert.equal(f.journal.entries('continuation:work:request:').length,3);
 f.reopen();assert.equal(f.continuation().plan(f.phase()),undefined);assert.equal(f.authority.get('work').revision,4);
});

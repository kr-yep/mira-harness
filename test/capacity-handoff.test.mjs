import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {DatabaseSync} from 'node:sqlite';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {createHash} from 'node:crypto';
import {localContextBudget} from '../src/runtime/providers/local-context-budget.ts';
import {recordCapacityHandoff,validateCapacityHandoff,retainedCapacityStop,capacityHandoffView,validateCapacityRecovery} from '../src/runtime/context/capacity-handoff.ts';

function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'mira-capacity-snapshot-')),root=join(directory,'project');mkdirSync(root);
 writeFileSync(join(root,'file.mjs'),'original');
 const grant={id:'grant',provider:'local-openai',model:'Qwen3.8-27B',maxCalls:20,expiresAt:Date.now()+60000};
 const journal=new MainJournal(join(directory,'main.sqlite'),grant),authority=new WorkAuthority(join(directory,'work.sqlite'));
 authority.create('work');const binding={workId:'work',revision:1},message='Keep unknown calls. Do not publish twice. Repair the original work.';
 journal.beginInput('conversation:work:1','owner',message);
 const db=new DatabaseSync(join(directory,'main.sqlite'));
 db.prepare('INSERT INTO calls VALUES (?,?,?, ?,?)').run('main:1:request:1:0','grant','hash','completed','{}');
 journal.fixed('call-binding:main:1:request:1:0',binding);
 // An old stored staging row, as written by the retired stage tools; the snapshot only reads it.
 const old={id:'artifact-original',binding,root,changes:[{path:'file.mjs',beforeHash:createHash('sha256').update('original').digest('hex'),content:'retained candidate'}]};
 const seed=new DatabaseSync(join(directory,'work.sqlite'));
 try{seed.prepare('INSERT INTO mira_publications (id,workId,revision,plan,state,evidence) VALUES (?,?,?,?,?,?)').run(old.id,'work',1,JSON.stringify(old),'staged',null);}finally{seed.close();}
 const check={id:'check-fixture',publicationId:'artifact-original',binding,profileId:'fixed',state:'failed',result:{state:'failed',exitCode:1,stdout:'original failure\r\n',stderr:''}};
 journal.fixed('checks:work:1:fixture',check);
 const budget=localContextBudget(98304,98304,'a'.repeat(64),16384);
 const proof={generationPrefix:'main:2:request:',viewHash:'b'.repeat(64),capacity:{...budget,state:'blocked',inputTokens:81166,extraInferenceCalls:0}};
 const options={journal,authority,binding,requestId:'owner',rootRequestId:'owner',message,proof,environmentHash:'c'.repeat(64),transcript:'original-durable-conversation',sourceHashesHash:'d'.repeat(64),assertSafe:()=>{}};
 const validate=(change,extra={})=>validateCapacityHandoff({journal,authority,binding:{workId:'work',revision:2},change,fromRevision:1,
   environmentHash:options.environmentHash,sourceHashesHash:options.sourceHashesHash,...extra});
 t.after(()=>{db.close();journal.close();authority.close();rmSync(directory,{recursive:true,force:true});});
 return {directory,root,journal,authority,db,binding,options,check,validate};
}
function advance(f){f.authority.amendContext('work',1,'capacity-transition');f.authority.discardPublication('artifact-original','superseded-proved-unwritten');}

test('receipt snapshot preserves original sources and exact immutable references without storing thought/body summaries',t=>{
 const f=fixture(t),before=f.journal.calls(),change=recordCapacityHandoff(f.options);assert.ok(change);
 assert.deepEqual(f.journal.calls(),before);assert.equal(readFileSync(join(f.root,'file.mjs'),'utf8'),'original');
 const stop=f.journal.get('capacity-stop:work:'+change.stopId);assert.equal(stop.reservationAbsent,true);assert.equal(stop.executionDrained,true);
 assert.equal(stop.inputHash,digest(f.options.message));assert.equal(stop.capacity.inputTokens,81166);
 const snapshot=f.journal.get('capacity-snapshot:work:'+change.snapshotId);assert.equal(digest(snapshot),change.snapshotHash);
 assert.equal(snapshot.inputs[0].hash,digest(f.options.message));assert.equal(snapshot.inputs[0].origin,'user');
 assert.equal(snapshot.checks[0].receiptHash,digest(f.check));assert.equal(snapshot.transcript,'original-durable-conversation');
 assert.doesNotMatch(JSON.stringify(snapshot),/retained candidate|original failure|reasoning_content|workingNote/);
 assert.deepEqual(retainedCapacityStop(f.journal,f.binding,'owner',f.options.message),f.options.proof);
 assert.equal(retainedCapacityStop(f.journal,f.binding,'owner','changed owner input'),undefined);
 advance(f);assert.deepEqual(f.validate(change),snapshot);
 const view=capacityHandoffView(snapshot);assert.equal(view.semanticCompletenessProven,false);assert.match(view.protocol,/Fresh context/);
 assert.doesNotMatch(JSON.stringify(view),/Keep unknown calls|original failure|retained candidate/);
});

test('pre-send proof refuses an existing reservation and unavailable counters, with no rotation or accounting cleanup',t=>{
 const f=fixture(t),before=f.journal.calls();
 assert.throws(()=>recordCapacityHandoff({...f.options,proof:{...f.options.proof,generationPrefix:'main:1:request:'}}),/proved-unsent/);
 for(const capacity of [{...f.options.proof.capacity,state:'unavailable',inputTokens:null},{...f.options.proof.capacity,state:'above-target',inputTokens:50000}])
   assert.throws(()=>recordCapacityHandoff({...f.options,proof:{...f.options.proof,capacity}}),/proved-unsent/);
 assert.deepEqual(f.journal.calls(),before);assert.equal(f.authority.get('work').revision,1);
 assert.equal(f.journal.entries('capacity-snapshot:work:').length,0);
});

test('drained stop survives failure before snapshot and can be recovered without resending the rejected generation',t=>{
 const f=fixture(t),before=f.journal.calls(),original=f.journal.fixedBatch.bind(f.journal);
 f.journal.fixedBatch=()=>{throw Error('snapshot-commit-interrupted');};
 assert.throws(()=>recordCapacityHandoff(f.options),/snapshot-commit-interrupted/);
 assert.equal(f.journal.entries('capacity-stop:work:').length,1);
 assert.equal(f.journal.entries('capacity-snapshot:work:').length,0);
 assert.equal(f.journal.get('context-change:conversation:work:1:owner'),undefined);
 f.journal.fixedBatch=original;
 const proof=retainedCapacityStop(f.journal,f.binding,'owner',f.options.message);
 const change=recordCapacityHandoff({...f.options,proof});assert.ok(change);
 assert.deepEqual(f.journal.calls(),before);advance(f);assert.ok(f.validate(change));
});

test('a first packet with no completed generation cannot loop empty contexts',t=>{
 const f=fixture(t);f.db.prepare('DELETE FROM calls').run();
 assert.equal(recordCapacityHandoff(f.options),undefined);assert.equal(f.authority.get('work').revision,1);
 assert.equal(f.journal.entries('capacity-stop:work:').length,1);
 assert.equal(f.journal.entries('capacity-snapshot:work:').length,0);
});

test('identical substantive evidence in a successor does not rotate merely for fresh task IDs or thoughts',t=>{
 const f=fixture(t),first=recordCapacityHandoff(f.options);advance(f);
 f.journal.beginInput('conversation:work:2','continuation','Host continuation, not a user request.');
 f.journal.fixed('continuation-input:work:continuation',{rootRequestId:'owner'});
 f.db.prepare('INSERT INTO calls VALUES (?,?,?, ?,?)').run('main:3:request:1:0','grant','hash','completed','{}');
 f.journal.fixed('call-binding:main:3:request:1:0',{workId:'work',revision:2});
 assert.equal(recordCapacityHandoff({...f.options,binding:{workId:'work',revision:2},requestId:'continuation',message:'Host continuation, not a user request.',
   proof:{...f.options.proof,generationPrefix:'main:4:request:'}}),undefined);
 assert.equal(f.journal.entries('capacity-snapshot:work:').length,1);assert.ok(first);
});

test('a new owner request or correction is not suppressed by an earlier root with identical execution evidence',t=>{
 const f=fixture(t);assert.ok(recordCapacityHandoff(f.options));advance(f);
 const binding={workId:'work',revision:2},message='Corrected owner requirement: keep the same sources and inspect again.';
 f.journal.beginInput('conversation:work:2','new-owner',message);
 f.db.prepare('INSERT INTO calls VALUES (?,?,?, ?,?)').run('main:3:request:1:0','grant','hash','completed','{}');
 f.journal.fixed('call-binding:main:3:request:1:0',binding);
 const second=recordCapacityHandoff({...f.options,binding,requestId:'new-owner',rootRequestId:'new-owner',message,
   proof:{...f.options.proof,generationPrefix:'main:4:request:'}});
 assert.ok(second);assert.equal(f.journal.entries('capacity-snapshot:work:').length,2);
 assert.equal(f.journal.get('capacity-snapshot:work:'+second.snapshotId).rootRequestId,'new-owner');
});

for(const field of ['snapshot','stop','input','candidate','check','calls','currentSources'])test('successor rejects changed '+field+' before inference',t=>{
 const f=fixture(t),change=recordCapacityHandoff(f.options);advance(f);
 if(field==='snapshot'){const key='capacity-snapshot:work:'+change.snapshotId;f.journal.put(key,{...f.journal.get(key),transcript:'changed'});}
 if(field==='stop'){const key='capacity-stop:work:'+change.stopId;f.journal.put(key,{...f.journal.get(key),reservationAbsent:false});}
 if(field==='input')f.journal.put('input:conversation:work:1:owner',{message:'changed original requirement'});
 if(field==='candidate'){const row=f.authority.publication('artifact-original');const rawDb=new DatabaseSync(join(f.directory,'work.sqlite'));
   try{row.changes[0].content='corrupted candidate';rawDb.prepare('UPDATE mira_publications SET plan=? WHERE id=?').run(JSON.stringify(row),'artifact-original');}finally{rawDb.close();}}
 if(field==='check')f.journal.put('checks:work:1:fixture',{...f.check,result:{...f.check.result,stdout:'changed failure'}});
 if(field==='calls')f.db.prepare('UPDATE calls SET state=? WHERE id=?').run('unconfirmed','main:1:request:1:0');
 const extra=field==='currentSources'?{sourceHashesHash:'e'.repeat(64)}:{};
 assert.throws(()=>f.validate(change,extra),/capacity-handoff/);assert.equal(readFileSync(join(f.root,'file.mjs'),'utf8'),'original');
});

test('policy is opt-in and rejects additional options or implied model overrides',()=>{
 assert.deepEqual(validateCapacityRecovery({mode:'host-receipts-v1'}),{mode:'host-receipts-v1'});
 for(const value of [null,{},[],{mode:'other'},{mode:'host-receipts-v1',model:'astra'}])assert.throws(()=>validateCapacityRecovery(value),/invalid-local-capacity-recovery/);
});

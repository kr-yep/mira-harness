import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainContinuations} from '../src/runtime/main/main-continuation.ts';
function fixture(t){const directory=mkdtempSync(join(tmpdir(),'mira-withdraw-plan-')),
 authority=new WorkAuthority(join(directory,'authority.sqlite')),
 journal=new MainJournal(join(directory,'journal.sqlite'),{id:'fixture',provider:'faux',model:'faux',maxCalls:20,expiresAt:Date.now()+60000});
 authority.create('work');journal.beginInput('conversation:work:1','root','Original requirements');
 const manager=()=>new MainContinuations(journal,authority,{workId:'work',revision:authority.get('work').revision});
 const phase=()=>manager().phase('root',1,'Original requirements');
 const fence=operationId=>authority.fenceInputWithdrawal({workId:'work',revision:authority.get('work').revision},{operationId,uploadId:operationId,sha256:'a'.repeat(64)});
 const plan=proof=>{const current=phase(),anchor=manager().executionAnchor(current);return manager().withdrawalPlan(current,proof,
  {kind:'service-job-joined',operationId:proof.operationId,rootRequestId:'root',anchor,proofHash:digest(proof)});};
 t.after(()=>{journal.close();authority.close();rmSync(directory,{recursive:true,force:true});});
 return {authority,journal,manager,phase,fence,plan};}
test('five owner withdrawals retain one real execution anchor and only the newest unsent plan executes',t=>{
 const f=fixture(t);let latest;
 for(let i=0;i<5;i++){const proof=f.fence('withdraw-'+i);latest=f.plan(proof);
  assert.equal(latest.ordinal,i+1);assert.equal(latest.revision,i+2);assert.equal(latest.change,undefined);
  assert.equal(latest.withdrawal.executionAnchor.requestId,'root');assert.equal(latest.withdrawal.executionAnchor.revision,1);
  assert.equal(f.phase().requestId,latest.requestId);assert.deepEqual(f.plan(proof),latest);
  assert.equal(f.journal.workInputs('work',20).length,1);}
 f.journal.beginInput('conversation:work:6',latest.requestId,latest.message);
 const change={hash:'b'.repeat(64),context:{noteId:'note',noteHash:'c'.repeat(64),reason:'New useful checkpoint'}};
 f.journal.fixed('context-change:conversation:work:6:'+latest.requestId,change);
 const automatic=f.manager().plan(f.phase());assert.equal(automatic.ordinal,6);assert.equal(automatic.revision,7);
 assert.deepEqual(automatic.change,change);assert.equal(f.journal.workInputs('work',20).length,2);
});
for(const committed of [false,true])test('withdrawal supersedes an unstarted automatic head '+(committed?'after':'before')+' its authority commit',t=>{
 const f=fixture(t),change={hash:'b'.repeat(64),memory:{id:'memo',version:1,status:'active'}};
 f.journal.fixed('memory-change:conversation:work:1:root',change);const automatic=f.manager().plan(f.phase());
 if(committed)f.authority.amendContext('work',1,automatic.transitionId);
 const proof=f.fence('withdraw'),head=f.plan(proof);
 assert.equal(head.ordinal,2);assert.equal(head.previousRequestId,automatic.requestId);
 assert.equal(head.fromRevision,committed?2:1);assert.equal(head.revision,committed?3:2);
 assert.equal(head.withdrawal.executionAnchor.requestId,'root');assert.equal(f.phase().requestId,head.requestId);
 assert.equal(f.journal.get('input:conversation:work:2:'+automatic.requestId),undefined);
});
test('owner withdrawals do not reset the existing three automatic-plan limit',t=>{
 const f=fixture(t);for(let i=0;i<3;i++){
  const current=f.phase();f.journal.fixed('memory-change:conversation:work:'+current.revision+':'+current.requestId,
   {hash:digest(i),memory:{id:'memo',version:i+1,status:'active'}});
  const next=f.manager().plan(current);f.authority.amendContext('work',current.revision,next.transitionId);
  f.journal.beginInput('conversation:work:'+next.revision,next.requestId,next.message);
 }
 const head=f.plan(f.fence('withdraw'));f.journal.beginInput('conversation:work:'+head.revision,head.requestId,head.message);
 f.journal.fixed('memory-change:conversation:work:'+head.revision+':'+head.requestId,{hash:digest(4),memory:{id:'memo',version:4,status:'active'}});
 assert.throws(()=>f.manager().plan(f.phase()),/memory-continuation-limit/);
});
for(const state of ['answered','waiting_user','routed'])test('a raw formal '+state+' is terminal even if its current source view would be blocked',t=>{
 const f=fixture(t);f.journal.fixed('outcome:conversation:work:1:root',{state,message:'Old answer',evidence:[]});
 const proof=f.fence('withdraw');assert.throws(()=>f.plan(proof),/already-delivered/);
 assert.equal(f.journal.entries('continuation:work:root:').length,0);
});
test('an explicit user amendment cannot be crossed by a withdrawal plan',t=>{
 const f=fixture(t);f.authority.amend('work',1);const proof=f.fence('withdraw');assert.throws(()=>f.plan(proof),/stop-unverified/);
 assert.equal(f.journal.entries('continuation:work:root:').length,0);
});

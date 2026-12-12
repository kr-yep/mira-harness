import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,sep } from 'node:path';
import {fileURLToPath} from 'node:url';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { AgyWorker } from '../src/runtime/delegation/agy-worker.ts';
import {runAgyTurn} from '../src/runtime/delegation/agy-process.ts';
const model='claude-sonnet-5-5-high';
const completed={state:'completed',conversationId:'01234567-89ab-cdef-0123-456789abcdef',
 response:'candidate',numTurns:1,usage:{input_tokens:2,output_tokens:3,total_tokens:5},
 stdout:'raw',stderr:'',wallMs:10,exitCode:0};
const unfinished={outcome:'sent-unknown',executionStopped:true,evidence:'Owner verified that the old execution stopped'};
function setup(t,{run=async()=>completed,maxCalls=5,approve=()=>true,now=Date.now,window,expiresAt=now()+60000}={}){
 const dir=mkdtempSync(join(tmpdir(),'mira-agy-test-'));
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');authority.create('other');
 const grant={id:'pilot',expiresAt,maxCalls,executable:process.execPath,cwd:dir,
  models:{[model]:'claude','gemini-3.8-flash-medium':'gemini'},timeoutMs:3000,...(window?{window}:{})};
 let calls=0;
 const runner=async input=>{calls++;return run(input);};
 let worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,approve,runner,now);
 t.after(()=>{worker.close();authority.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-agy-test-'));rmSync(dir,{recursive:true,force:true});});
 return {get worker(){return worker;},authority,grant,dir,get calls(){return calls;},
 reopen(){worker.close();worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,approve,runner,now);},
 attempt(id,extra={}){return {id,binding:{workId:'work',revision:1},model,prompt:'bounded brief',...extra};}};
}

test('worker daily count is shared across instances and new work can use the next day without resetting history',async t=>{
 let now=Date.UTC(2026,9,8,23,59,59);const f=setup(t,{window:'utc-day',maxCalls:1,now:()=>now,expiresAt:now+3*86400000});
 await f.worker.dispatch(f.attempt('one'));
 const peer=new AgyWorker(join(f.dir,'agy.sqlite'),f.authority,f.grant,()=>true,async()=>completed,()=>now);
 try{await assert.rejects(peer.dispatch(f.attempt('two')),/call-limit/);}finally{peer.close();}
 now+=1000;f.reopen();await f.worker.dispatch(f.attempt('one'));assert.equal(f.calls,1);
 await f.worker.dispatch(f.attempt('two',{binding:{workId:'other',revision:1}}));assert.equal(f.calls,2);
 assert.equal(f.worker.resources().counted,1);assert.equal(f.worker.resources().lifetimeCounted,2);
 now-=86400000;assert.equal(f.worker.resources().remainingCalls,0);await assert.rejects(f.worker.dispatch(f.attempt('three')),/clock-regressed/);
});

// The day boundary must not clear a hold. A rate-limit hold now also ends by itself after its backoff, so the boundary is
// crossed 20 s after the failure, inside the 60 s hold.
for(const reason of ['transport-failed','quota-exhausted','rate-limited'])test(`daily rollover preserves worker ${reason} holds`,async t=>{
 let now=Date.UTC(2026,9,8,23,59,50);const f=setup(t,{window:'utc-day',now:()=>now,expiresAt:now+3*86400000,
  run:async()=>({...completed,state:'unconfirmed',reason})});
 await f.worker.dispatch(f.attempt('one'));now+=20000;f.reopen();
 assert.equal(f.worker.resources().counted,0);assert.equal(f.worker.resources().lifetimeCounted,1);
 const expected={
  'transport-failed':/^worker-pool-needs-reconciliation: pool "claude" .*reconcile\/unlock it in the web UI$/,
  'quota-exhausted':/^agy-pool-exhausted: pool "claude" .*switch to another vendor\/route or wait for quota refresh$/,
  'rate-limited':/^agy-pool-rate-limited: pool "claude" is temporarily rate-limited until 2026-10-09T00:00:50\.000Z; .*wait for cooldown$/,
 };
 await assert.rejects(f.worker.dispatch(f.attempt('two')),{message:expected[reason]});assert.equal(f.calls,1);
});

test('resource view preserves cross-grant pool failures without exposing another work or resetting counts',async t=>{
 const f=setup(t,{run:async()=>({...completed,state:'unconfirmed',reason:'quota-exhausted'})});
 await f.worker.dispatch(f.attempt('private-request',{prompt:'private prompt'}));
 const next=new AgyWorker(join(f.dir,'agy.sqlite'),f.authority,{...f.grant,id:'next'},()=>true,async()=>completed);
 try{
  const view=next.resources();assert.equal(view.counted,0);assert.equal(view.remainingCalls,5);
  assert.equal(view.pools.claude.quotaExhausted,true);assert.equal(view.pools.gemini.quotaExhausted,false);
  assert.equal(view.accountQuota,'not-observed');assert.ok(!JSON.stringify(view).includes('private'));
  await assert.rejects(next.dispatch(f.attempt('denied')),/pool-exhausted/);
  await next.dispatch(f.attempt('permitted',{model:'gemini-3.8-flash-medium'}));
  assert.equal(next.resources().counted,1);
 }finally{next.close();}
 f.reopen();assert.equal(f.worker.resources().counted,1);assert.equal(f.worker.resources().pools.claude.quotaExhausted,true);
});

test('resource view counts unknown holds across grants, keeps pool scope and expiry exact',async t=>{
 const f=setup(t,{run:async()=>({...completed,state:'unconfirmed',reason:'transport-failed'})});
 await f.worker.dispatch(f.attempt('unknown'));
 const view=f.worker.resources();assert.equal(view.counted,1);assert.equal(view.remainingCalls,4);
 assert.equal(view.totalHeld,1);assert.equal(view.pools.claude.held,1);assert.equal(view.pools.claude.needsReconciliation,true);
 assert.equal(view.pools.gemini.needsReconciliation,false);
 assert.equal(f.worker.resources(f.grant.expiresAt).expired,true);
 assert.equal(f.worker.resources(f.grant.expiresAt-1).expired,false);
 f.reopen();assert.equal(f.worker.resources().totalHeld,1);assert.equal(f.worker.resources().counted,1);
});

test('resource view distinguishes owned running work from a foreign executor and observes settlement',async t=>{
 let release;const pending=new Promise(resolve=>{release=resolve;});const f=setup(t,{run:()=>pending});
 f.worker.launch(f.attempt('live'));const view=f.worker.resources();
 assert.equal(view.running,1);assert.equal(view.totalHeld,1);assert.equal(view.pools.claude.needsReconciliation,false);
 const other=new AgyWorker(join(f.dir,'agy.sqlite'),f.authority,{...f.grant,id:'observer'},()=>true,async()=>completed);
 try{assert.equal(other.resources().running,0);assert.equal(other.resources().totalHeld,1);
  assert.equal(other.resources().pools.claude.needsReconciliation,true);
  assert.deepEqual(f.worker.unconfirmedPoolHolds(),[]);
  assert.throws(()=>f.worker.reconcile('live',unfinished),{message:'recovery-executor-still-live'});
  assert.throws(()=>other.reconcile('live',unfinished),{message:'recovery-executor-still-live'});
 }finally{other.close();release(completed);await f.worker.collect('live',{workId:'work',revision:1},1000);}
 assert.equal(f.worker.resources().totalHeld,0);assert.equal(f.worker.resources().counted,1);
});
test('host can unlock a foreign work hold from a prior grant in its own pool and preserves the original attempt',async t=>{
 const f=setup(t,{run:async()=>({...completed,state:'unconfirmed',reason:'timeout'})});
 await f.worker.dispatch(f.attempt('prior',{binding:{workId:'other',revision:1},prompt:'private brief'}));
 await f.worker.dispatch(f.attempt('outside',{model:'gemini-3.8-flash-medium'}));
 const next=new AgyWorker(join(f.dir,'agy.sqlite'),f.authority,{...f.grant,id:'next',models:{[model]:'claude','claude-alias':'claude'}},
  ()=>true,async()=>completed);
 try{
  assert.deepEqual(next.unconfirmedPoolHolds(),[{id:'prior',pool:'claude',workId:'other',state:'unconfirmed',reason:'timeout'}]);
  assert.throws(()=>next.reconcile('outside',unfinished),{message:'unknown-worker-attempt'});
  next.reconcile('prior',unfinished);
  assert.deepEqual(next.unconfirmedPoolHolds(),[]);
  assert.equal(next.resources().pools.claude.needsReconciliation,false);
  assert.equal(f.worker.inspect('prior').state,'reconciled-sent-unknown');
  assert.equal(f.worker.inspect('prior').result.reason,'timeout');
  assert.equal(f.worker.resources().counted,2);
  const [{id,originalState,decision}]=f.worker.recoveryDecisions();
  assert.deepEqual({id,originalState,decision},{id:'prior',originalState:'unconfirmed',decision:unfinished});
  await next.dispatch(f.attempt('fresh'));
 }finally{next.close();}
});
test('completed replay survives reopening without a second call; conflicts rejected',async t=>{
 const f=setup(t);await f.worker.dispatch(f.attempt('one'));f.reopen();
 assert.equal((await f.worker.dispatch(f.attempt('one'))).response,'candidate');assert.equal(f.calls,1);
 await assert.rejects(f.worker.dispatch(f.attempt('one',{prompt:'changed'})),/conflict/);
});

test('unknown outcome blocks another id in the same pool after reopen',async t=>{
 const f=setup(t,{run:async()=>({...completed,state:'unconfirmed',reason:'timeout'})});
 await f.worker.dispatch(f.attempt('one'));f.reopen();
 await assert.rejects(f.worker.dispatch(f.attempt('two')),/reconciliation/);assert.equal(f.calls,1);
});
test('a persisted pre-inference rejection releases the Gemini pool but keeps the counted attempt',async t=>{
 const fixture=fileURLToPath(new URL('./fixtures/agy-persistent-child.mjs',import.meta.url));
 const gemini='gemini-3.8-flash-medium',nextModel='gemini-3.8-pro-high';
 const f=setup(t,{run:input=>input.model===gemini?runAgyTurn(input,(file,args,options)=>
  spawn(file,[fixture,'--reject-model=result',...args],options)):completed});
 f.grant.models[nextModel]='gemini';
 const rejected=f.attempt('rejected',{model:gemini});
 const result=await f.worker.dispatch(rejected);
 assert.equal(result.reason,'invalid-model-selection');
 f.reopen();
 assert.equal(f.worker.inspect(rejected.id).state,'not-started');
 assert.equal(f.worker.resources().pools.gemini.needsReconciliation,false);
 assert.equal(f.worker.resources().pools.gemini.held,0);
 assert.equal(f.worker.resources().counted,1);
 assert.equal((await f.worker.dispatch(f.attempt('next',{model:nextModel}))).state,'completed');
 assert.equal(f.calls,2);
});
test('continuation uses exact parent conversation; no branching or cross-work reuse',async t=>{
 let observed;
 const f=setup(t,{run:async input=>{observed=input;return {...completed,numTurns:input.conversationId?2:1};}});
 await f.worker.dispatch(f.attempt('one'));
 await assert.rejects(f.worker.dispatch(f.attempt('bad',{binding:{workId:'other',revision:1},previousRequestId:'one'})),/continuation/);
 await f.worker.dispatch(f.attempt('two',{previousRequestId:'one'}));
 assert.equal(observed.conversationId,completed.conversationId);
 await assert.rejects(f.worker.dispatch(f.attempt('three',{previousRequestId:'one'})),/already-used/);
});
test('call limit persists and not-started attempts are counted conservatively',async t=>{
 const f=setup(t,{maxCalls:1,run:async()=>({...completed,state:'not-started'})});
 await f.worker.dispatch(f.attempt('one'));f.reopen();
 await assert.rejects(f.worker.dispatch(f.attempt('two')),/call-limit/);
});
test('packet rejection, unknown model, and stale revision send nothing',async t=>{
 const f=setup(t,{approve:()=>false});
 await assert.rejects(f.worker.dispatch(f.attempt('one')),/not-approved/);
 await assert.rejects(f.worker.dispatch(f.attempt('two',{model:'invented'})),/invalid/);
 f.authority.amend('work',1);
 await assert.rejects(f.worker.dispatch(f.attempt('three')),/stale/);assert.equal(f.calls,0);
});
test('amended work keeps response evidence but does not deliver stale results',async t=>{
 let f;f=setup(t,{run:async()=>{f.authority.amend('work',1);return completed;}});
 await assert.rejects(f.worker.dispatch(f.attempt('one')),/stale/);
 assert.equal(f.worker.inspect('one').result.response,'candidate');
});
test('concurrent attempts in one pool cannot both launch',async t=>{
 let release;
 const f=setup(t,{run:()=>new Promise(resolve=>{release=resolve;})});
 const first=f.worker.dispatch(f.attempt('one'));
 try{
  await assert.rejects(f.worker.dispatch(f.attempt('two')),{message:/^agy-pool-busy-collect-existing-worker: pool "claude" .*call collect_agent on the running worker/});
 }finally{release(completed);await first;}
 assert.equal(f.calls,1);
});
test('quota exhaustion stops this pool but not a different authorized pool',async t=>{
 const f=setup(t,{run:async()=>({...completed,state:'unconfirmed',reason:'quota-exhausted'})});
 await f.worker.dispatch(f.attempt('one'));
 await assert.rejects(f.worker.dispatch(f.attempt('two')),/pool-exhausted/);
 await f.worker.dispatch(f.attempt('three',{model:'gemini-3.8-flash-medium'}));
 assert.equal(f.calls,2);
});
test('a continuation must advance the cumulative turn count',async t=>{
 const f=setup(t);await f.worker.dispatch(f.attempt('one'));
 const r=await f.worker.dispatch(f.attempt('two',{previousRequestId:'one'}));
 assert.equal(r.state,'unconfirmed');assert.equal(r.reason,'continuation-not-advanced');
 await assert.rejects(f.worker.dispatch(f.attempt('three')),/reconciliation/);
});
test('new attempts reject an expired grant but completed output can replay',async t=>{
 const f=setup(t);await f.worker.dispatch(f.attempt('one'));
 // Injected clock is covered by a separate durable grant, without rewriting the stored grant.
 f.grant.expiresAt=0;
 const expired=new AgyWorker(join(f.grant.cwd,'expired.sqlite'),f.authority,{...f.grant,id:'expired'},()=>true);
 try{await assert.rejects(expired.dispatch(f.attempt('two')),/expired/);}finally{expired.close();}
 assert.equal((await f.worker.dispatch(f.attempt('one'))).state,'completed');
});

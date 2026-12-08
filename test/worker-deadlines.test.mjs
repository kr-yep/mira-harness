import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';

test('selected deadline is admitted, fingerprinted and recovered without resending or changing grant',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-deadline-')),authority=new WorkAuthority(join(dir,'work.sqlite'));
 authority.create('work');let now=10000,calls=0;
 const grant={id:'deadline',expiresAt:999999,maxCalls:4,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:2000};
 const run=async input=>{calls++;assert.equal(input.timeoutMs,1500);now+=250;
  return {state:'completed',response:'candidate',wallMs:250,stdout:'',stderr:'',exitCode:0};};
 const file=join(dir,'worker.sqlite');let worker=new SubscriptionWorker(file,authority,grant,()=>true,run,()=>now);
 t.after(async()=>{await worker.shutdown();authority.close();assert.ok(dir.startsWith(join(tmpdir(),'mira-deadline-')));rmSync(dir,{recursive:true,force:true});});
 const attempt={id:'once',binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium',prompt:'bounded',timeoutMs:1500,timeoutReason:'Small source packet and one candidate.'};
 for(const extra of [{timeoutMs:2001},{timeoutMs:99},{timeoutReason:''},{timeoutReason:' '.repeat(3)}])
  await assert.rejects(worker.dispatch({...attempt,...extra}),/invalid-worker-deadline/);
 assert.equal(calls,0);assert.equal(worker.attempts().length,0);
 await worker.dispatch(attempt);const timing=worker.timing('once');assert.equal(timing.timeoutMs,1500);assert.equal(timing.startedAt,10000);
 assert.equal(timing.deadlineAt,11500);assert.equal(timing.finishedAt,10250);assert.equal(timing.remainingMs,null);
 await assert.rejects(worker.dispatch({...attempt,timeoutMs:1400}),/request-conflict/);
 worker.close();worker=new SubscriptionWorker(file,authority,grant,()=>true,run,()=>now);
 await worker.dispatch(attempt);assert.equal(calls,1);assert.deepEqual(worker.timing('once'),timing);
});

test('default remains the grant deadline; stopped unknown request stays counted and cannot be retried',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-deadline-')),authority=new WorkAuthority(join(dir,'work.sqlite'));
 authority.create('work');let calls=0,seen;
 const grant={id:'unknown',expiresAt:Date.now()+60000,maxCalls:4,models:{'gpt-6-luna':'pi'},timeoutMs:1800};
 const worker=new SubscriptionWorker(join(dir,'worker.sqlite'),authority,grant,()=>true,async input=>{
  calls++;seen=input;return new Promise(resolve=>input.signal.addEventListener('abort',()=>resolve({state:'unconfirmed',reason:'aborted',response:'partial',wallMs:10,stdout:'',stderr:'',exitCode:null}),{once:true}));});
 t.after(async()=>{await worker.shutdown();authority.close();assert.ok(dir.startsWith(join(tmpdir(),'mira-deadline-')));rmSync(dir,{recursive:true,force:true});});
 const binding={workId:'work',revision:1},attempt={id:'unknown-once',binding,model:'gpt-6-luna',prompt:'task'};
 worker.launch(attempt);assert.equal(seen.timeoutMs,grant.timeoutMs);assert.equal(worker.timing(attempt.id).state,'running');
 assert.ok(worker.timing(attempt.id).remainingMs<=1800);
 await worker.cancel(attempt.id,binding);assert.equal(worker.timing(attempt.id).state,'unconfirmed');
 assert.equal(worker.launch(attempt).state,'unconfirmed');assert.equal(calls,1);assert.equal(worker.attempts().length,1);
 assert.throws(()=>worker.launch({...attempt,id:'new-id'}),/reconciliation/);
 assert.equal(worker.inspect(attempt.id).result.response,'partial');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {QuotaReserveGate} from '../src/runtime/usage/quota-reserve.ts';
import {DatabaseSync} from 'node:sqlite';
const model='gemini-3.8-flash-medium';
const completed={state:'completed',response:'candidate',conversationId:'01234567-89ab-cdef-0123-456789abcdef',numTurns:1,stdout:'private trace',stderr:'',wallMs:1,exitCode:0};
function controlled(){let calls=0;const pending=[];return {pending,get calls(){return calls;},run:input=>{
 calls++;return new Promise(resolve=>{const done=r=>{input.signal?.removeEventListener('abort',abort);resolve(r);};
 const abort=()=>done({...completed,state:'unconfirmed',reason:'aborted'});input.signal?.addEventListener('abort',abort,{once:true});
 pending.push(()=>done(completed));if(input.signal?.aborted)abort();});}};}
function directory(t){const dir=mkdtempSync(join(tmpdir(),'mira-async-'));const closers=[];
 t.after(async()=>{for(const close of closers.reverse())await close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-async-'));rmSync(dir,{recursive:true,force:true});});return {dir,closers};}
function fixture(t,concurrency=1){const f=directory(t),c=controlled(),authority=new WorkAuthority(join(f.dir,'work.sqlite'));
 authority.create('work');f.closers.push(()=>authority.close());const grant={id:'test',maxCalls:4,expiresAt:Date.now()+60000,
 executable:process.execPath,cwd:f.dir,models:{[model]:'gemini','claude-sonnet-5-5-high':'claude'},timeoutMs:3000,maxConcurrent:concurrency};
 const open=()=>new AgyWorker(join(f.dir,'agy.sqlite'),authority,grant,()=>true,c.run);let worker=open();f.closers.push(()=>worker.shutdown());
 const binding={workId:'work',revision:1},attempt=(id,extra={})=>({id,binding,model,prompt:'bounded evidence',...extra});
 return {...f,c,authority,grant,binding,attempt,get worker(){return worker;},open,reopen:async()=>{await worker.shutdown();worker=open();}};}
test('launch returns before completion; IDs deduplicate and completion survives reopen',async t=>{
 const f=fixture(t);assert.equal(f.worker.launch(f.attempt('one')).state,'running');
 assert.equal(f.worker.launch(f.attempt('one')).state,'running');assert.equal(f.c.calls,1);
 assert.throws(()=>f.worker.launch(f.attempt('one',{prompt:'changed'})),/conflict/);
 assert.equal((await f.worker.collect('one',f.binding,0)).state,'running');f.c.pending[0]();
 assert.equal((await f.worker.collect('one',f.binding,1000)).result.response,'candidate');
 await f.reopen();assert.equal(f.worker.launch(f.attempt('one')).state,'completed');assert.equal(f.c.calls,1);
});
test('another open neither resends nor takes over a live worker',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('one'));const other=f.open();
 try{const r=other.launch(f.attempt('one'));assert.equal(r.ownedHere,false);assert.equal(r.needsHostInspection,true);
  assert.equal(f.c.calls,1);assert.throws(()=>other.reconcile('one',{outcome:'not-sent',executionStopped:true,evidence:'guess'}),/still-live/);
 }finally{other.close();}f.c.pending[0]();await f.worker.collect('one',f.binding,1000);
});
test('shutdown drains cancellation before closing; unknown attempts remain counted',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('one'));assert.throws(()=>f.worker.close(),/workers-active/);
 await f.reopen();assert.equal(f.worker.inspect('one').state,'unconfirmed');assert.equal(f.worker.attempts().length,1);
 assert.equal(f.worker.launch(f.attempt('one')).state,'unconfirmed');assert.equal(f.c.calls,1);
 assert.throws(()=>f.worker.launch(f.attempt('two')),/reconciliation/);
});
test('amend retains late result without allowing old-version use',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('one'));f.authority.amend('work',1);f.c.pending[0]();
 await f.worker.cancelAll();assert.equal(f.worker.inspect('one').state,'completed');
 await assert.rejects(f.worker.collect('one',f.binding,0),/stale-work/);
 assert.throws(()=>f.worker.ticket('one',{workId:'work',revision:2}),/outside-current-work/);
});
test('bounded waits and host concurrency do not create extra calls',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('one'));
 assert.throws(()=>f.worker.launch(f.attempt('two',{model:'claude-sonnet-5-5-high'})),/concurrency/);
 await assert.rejects(f.worker.collect('one',f.binding,30001),/invalid-worker-wait/);
 assert.equal((await f.worker.collect('one',f.binding,1)).state,'running');assert.equal(f.c.calls,1);
 const abort=new AbortController();abort.abort();await assert.rejects(f.worker.collect('one',f.binding,100,abort.signal));
 assert.equal(f.worker.inspect('one').state,'running');await f.worker.cancel('one',f.binding);
 assert.equal(f.worker.inspect('one').state,'unconfirmed');
});
test('host may allow independent pools concurrently',async t=>{
 const f=fixture(t,2);f.worker.launch(f.attempt('one'));f.worker.launch(f.attempt('two',{model:'claude-sonnet-5-5-high'}));
 assert.equal(f.c.calls,2);f.c.pending.forEach(done=>done());await f.worker.collect('two',f.binding,1000);
});

test('a stopped unknown attempt keeps its pool blocked while another admitted pool can work',async t=>{
 const f=fixture(t,2);
 f.worker.launch(f.attempt('original'));await f.worker.cancel('original',f.binding);
 const original=f.worker.inspect('original');assert.equal(original.state,'unconfirmed');
 assert.throws(()=>f.worker.launch(f.attempt('same-pool-retry')),/reconciliation/);
 assert.equal(f.worker.launch(f.attempt('other-pool',{model:'claude-sonnet-5-5-high'})).state,'running');
 f.c.pending[1]();assert.equal((await f.worker.collect('other-pool',f.binding,1000)).state,'completed');
 assert.deepEqual(f.worker.inspect('original'),original,'unknown record must not be settled or erased by alternate work');
 assert.equal(f.worker.attempts().length,2);assert.equal(f.c.calls,2);
 await f.reopen();
 assert.equal(f.worker.inspect('original').state,'unconfirmed');
 assert.equal(f.worker.inspect('other-pool').state,'completed');
 assert.throws(()=>f.worker.launch(f.attempt('same-pool-after-reopen')),/reconciliation/);
 assert.equal(f.c.calls,2);
});
test('Main reads useful independent context before worker resolves, then collects and finishes',async t=>{
 const f=directory(t),c=controlled();let requestId,readWhileRunning=false;
 const source=join(f.dir,'source.txt');writeFileSync(source,'Independent requirement: preserve user edits.');
 const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
 const last=context=>JSON.parse(context.messages.findLast(m=>m.role==='toolResult').content[0].text);
 const faux=fauxProvider({api:'async-main',tokensPerSecond:Infinity});faux.setResponses([
  call('start_agent',{agent:'gemini',model,brief:'bounded independent review',role:'review'}),
  context=>{const r=last(context);requestId=r.requestId;assert.equal(r.state,'running');assert.equal(c.calls,1);return call('read_context',{id:'source'});},
  context=>{assert.match(last(context).text,/preserve user edits/);readWhileRunning=true;c.pending[0]();return call('collect_agent',{requestId,waitMs:1000});},
  context=>{assert.equal(last(context).state,'completed');assert.ok(!JSON.stringify(last(context)).includes('private trace'));
    return fauxAssistantMessage('delivered');}
 ]);const models=createModels();models.setProvider(faux.provider);
 const main=await openMain({directory:f.dir,workId:'work',models,authorize:async()=>({apiKey:'test'}),
  grant:{id:'main',maxCalls:6,expiresAt:Date.now()+60000,provider:'faux',model:'faux-1'},sources:[{id:'source',description:'independent requirement',path:source}],
  workerGrant:{id:'worker',maxCalls:1,expiresAt:Date.now()+60000,executable:process.execPath,cwd:f.dir,models:{[model]:'gemini'},timeoutMs:3000},
  approveWorker:()=>true,runWorker:c.run});f.closers.push(()=>main.close());
 const result=await main.run('one','Review the task and read the independent requirement.');
 assert.equal(result.state,'answered');assert.equal(readWhileRunning,true);assert.equal(c.calls,1);
});

test('a Gemini start is refused before sending once the agy pool reaches the 20% reserve',async t=>{
 const f=directory(t),c=controlled();let refused;
 const source=join(f.dir,'source.txt');writeFileSync(source,'req');
 const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
 const snapshot={kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:Date.now(),clockRegressed:false,
  maxAgeMs:600000,refreshAllowedInMs:0,routes:{agy:{state:'observed',stale:false,windows:[{id:'week',usedPercent:85}]}}};
 const monitor={view:()=>snapshot,viewForAdmission:()=>snapshot,refresh:async()=>snapshot};
 const faux=fauxProvider({api:'async-main',tokensPerSecond:Infinity});faux.setResponses([
  call('start_agent',{agent:'gemini',model,brief:'bounded work'}),
  context=>{refused=JSON.stringify(context.messages.at(-1));return fauxAssistantMessage('reserve reached');}]);
 const models=createModels();models.setProvider(faux.provider);
 const main=await openMain({directory:f.dir,workId:'work',models,authorize:async()=>({apiKey:'test'}),
  grant:{id:'main',maxCalls:4,expiresAt:Date.now()+60000,provider:'faux',model:'faux-1'},sources:[{id:'source',description:'req',path:source}],
  workerGrant:{id:'worker',maxCalls:1,expiresAt:Date.now()+60000,executable:process.execPath,cwd:f.dir,models:{[model]:'gemini'},timeoutMs:3000},
  providerUsage:monitor,quotaReserve:new QuotaReserveGate(monitor),approveWorker:()=>true,runWorker:c.run});f.closers.push(()=>main.close());
 assert.equal((await main.run('one','Ask Gemini.')).state,'answered');
 assert.match(refused,/quota-reserve-reached/);assert.equal(c.calls,0,'nothing is sent at the reserve');
});

for(const operation of ['close','amend'])test('Main '+operation+' drains background work and rejects premature answered delivery',async t=>{
 const f=directory(t),c=controlled();const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
 const faux=fauxProvider({api:'lifecycle-'+operation,tokensPerSecond:Infinity});faux.setResponses([
  call('start_agent',{agent:'gemini',model,brief:'bounded review'}),
  fauxAssistantMessage('premature'),
  context=>{assert.match(JSON.stringify(context.messages.at(-1)),/workers-still-running/);
    return fauxAssistantMessage('stopping this task');}
 ]);const models=createModels();models.setProvider(faux.provider);
 const main=await openMain({directory:f.dir,workId:'work',models,authorize:async()=>({apiKey:'test'}),sources:[],
 grant:{id:'main',maxCalls:4,expiresAt:Date.now()+60000,provider:'faux',model:'faux-1'},
 workerGrant:{id:'worker',maxCalls:1,expiresAt:Date.now()+60000,executable:process.execPath,cwd:f.dir,models:{[model]:'gemini'},timeoutMs:3000},
 approveWorker:()=>true,runWorker:c.run});f.closers.push(()=>main.close());
 assert.equal((await main.run('one','start review')).state,'answered');assert.equal(c.calls,1);
 await main[operation]();
 const db=new DatabaseSync(join(f.dir,'agy.sqlite'),{readOnly:true});
 try{assert.equal(db.prepare('SELECT state FROM agy_attempts').get().state,'unconfirmed');
  assert.equal(db.prepare('SELECT count(*) AS n FROM agy_attempts').get().n,1);
 }finally{db.close();}
 if(operation==='close')await assert.rejects(main.run('two','new work'),/main-closing/);
});

test('same-pool concurrency follows the grant, while an explicit per-pool cap is respected',async t=>{
 const f=fixture(t,2);f.worker.launch(f.attempt('one'));f.worker.launch(f.attempt('two'));
 assert.equal(f.c.calls,2);assert.throws(()=>f.worker.launch(f.attempt('three')),/pool-busy/);
 f.c.pending.forEach(done=>done());await f.worker.collect('two',f.binding,1000);
 const other=new AgyWorker(join(f.dir,'capped.sqlite'),f.authority,{...f.grant,maxPerPool:{gemini:1}},()=>true,f.c.run);
 try{other.launch(f.attempt('capped-one'));assert.throws(()=>other.launch(f.attempt('capped-two')),/pool-busy/);}
 finally{await other.shutdown();}
});

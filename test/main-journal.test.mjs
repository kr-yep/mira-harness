import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage} from '@earendil-works/pi-ai';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
function setup(t,{responses=[fauxAssistantMessage('ok')],maxCalls=3,authorize=async()=>({apiKey:'test'}),now=Date.now,window,expiresAt=now()+60000}={}){
 const dir=mkdtempSync(join(tmpdir(),'mira-main-ledger-'));
 const a=new WorkAuthority(join(dir,'work.sqlite'));a.create('work');a.bind('main:1',{workId:'work',revision:1});
 const grant={id:'test',provider:'faux',model:'faux-1',expiresAt,maxCalls,...(window?{window}:{})};
 const f=fauxProvider({api:'gate-test',tokensPerSecond:0});f.setResponses(responses);const models=createModels();models.setProvider(f.provider);
 let j=new MainJournal(join(dir,'main.sqlite'),grant,now);
 t.after(()=>{j.close();a.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-main-ledger-'));rmSync(dir,{recursive:true,force:true});});
 return {a,f,grant,dir,get j(){return j;},run(id,context={messages:[]},options={},conversation='main:1'){return j.guard(models,a,conversation,()=>id,authorize).completeSimple(models.getModel('faux','faux-1'),context,options);},
 reopen(){j.close();j=new MainJournal(join(dir,'main.sqlite'),grant,now);}};
}

test('journal prefix lookups preserve insertion order and include only matching keys',t=>{
 const {j}=setup(t);
 for(const key of ['scope:z','scope;','scope:a','x\uFFFF:a','x\u{1F600}','\uD7FF:a','\uE000','\u{1F7FF}:a','\uFFFF:a','x\uFFFD:a','\u{10FFFF}:a'])j.put(key,key);
 j.put('scope:z','updated');
 assert.deepEqual(j.entries('scope:'),['updated','scope:a']);assert.equal(j.latestEntry('scope:'),'scope:a');
 assert.deepEqual(j.entries('missing'),[]);assert.equal(j.latestEntry('missing'),undefined);
 assert.equal(j.entries('').length,11);assert.equal(j.latestEntry(''),'\u{10FFFF}:a');
 for(const prefix of ['x\uFFFF','\uD7FF','\u{1F7FF}','\uFFFF','\u{10FFFF}']){
  assert.deepEqual(j.entries(prefix),[prefix+':a']);assert.equal(j.latestEntry(prefix),prefix+':a');
 }
 assert.deepEqual(j.entries('x\uD800'),['x\uFFFD:a']);
});

test('call prefix lookups include completed calls while unresolved holds stay scoped',async t=>{
 const f=setup(t,{responses:[fauxAssistantMessage('ok'),fauxAssistantMessage('',{stopReason:'error',errorMessage:'timeout'})]});
 assert.equal(f.j.hasCallWithPrefix(''),false);
 const pending=f.run('run:completed');
 const pendingHolds=f.j.unresolvedCalls('other');
 await pending;
 assert.deepEqual(pendingHolds.map(({id,state})=>[id,state]),[['run:completed','pending']]);
 await f.run('run:unknown');
 for(const prefix of ['','run:','run:completed','run:unknown'])assert.equal(f.j.hasCallWithPrefix(prefix),true);
 assert.equal(f.j.hasCallWithPrefix('run;'),false);
 assert.deepEqual(f.j.unresolvedCalls('work').map(({id,state})=>[id,state]),[['run:unknown','unconfirmed']]);
 assert.deepEqual(f.j.unresolvedCalls('other'),[]);
});

test('daily Main limit shares a persistent grant across UTC days without replaying completed work',async t=>{
 let now=Date.UTC(2026,9,8,23,59,59);const end=now+3*86400000;
 const f=setup(t,{maxCalls:1,window:'utc-day',now:()=>now,expiresAt:end,responses:[fauxAssistantMessage('one'),fauxAssistantMessage('two')]});
 await f.run('one');assert.equal(f.j.resources().remainingCalls,0);
 await assert.rejects(async()=>f.run('two'),/call-limit/);
 now+=1000;f.reopen();assert.equal(f.j.resources().remainingCalls,1);assert.equal(f.j.resources().lifetimeCounted,1);
 await f.run('one');assert.equal(f.f.state.callCount,1);await f.run('two');assert.equal(f.f.state.callCount,2);
 assert.equal(f.j.resources().lifetimeCounted,2);assert.equal(f.j.resources().counted,1);
 now-=86400000;assert.equal(f.j.resources().clockRegressed,true);assert.equal(f.j.resources().remainingCalls,0);
 await assert.rejects(async()=>f.run('clock-back'),/clock-regressed/);
 now=end;await assert.rejects(async()=>f.run('expired'),/grant-expired/);assert.equal(f.j.calls().length,2);
});

test('a new UTC day does not release unknown Main requests',async t=>{
 let now=Date.UTC(2026,9,8);const f=setup(t,{window:'utc-day',now:()=>now,expiresAt:now+3*86400000,
  responses:[fauxAssistantMessage('',{stopReason:'error',errorMessage:'timeout'})]});
 await f.run('unknown');now+=86400000;f.reopen();assert.equal(f.j.resources().counted,0);
 assert.equal(f.j.resources().unresolved,1);await assert.rejects(async()=>f.run('new'),/unconfirmed/);
 assert.equal(f.f.state.callCount,1);
});

test('daily windows cannot be retrofitted to an old fixed grant, and auth crossing expiry does not send',async t=>{
 const fixed=setup(t);await fixed.run('one');
 assert.throws(()=>new MainJournal(join(fixed.dir,'main.sqlite'),{...fixed.grant,window:'utc-day'}),/grant-conflict/);
 let now=Date.UTC(2026,9,8);const expiry=now+1000;
 const f=setup(t,{window:'utc-day',now:()=>now,expiresAt:expiry,authorize:async()=>{now=expiry;return {apiKey:'test'};}});
 await f.run('late');assert.equal(f.f.state.callCount,0);assert.equal(f.j.calls()[0].state,'not-started');
 assert.equal(f.j.resources().counted,1);
});
test('subscription receipt survives reopen; input conflicts and call limits fail closed',async t=>{
 const f=setup(t,{maxCalls:1});await f.run('one');f.reopen();await f.run('one');assert.equal(f.f.state.callCount,1);
 await assert.rejects(async()=>f.run('one',{messages:[{role:'user',content:'changed',timestamp:1}]}),/conflict/);
 await assert.rejects(async()=>f.run('two'),/call-limit/);
});

test('work usage selects binding across revisions without exposing another work or SDK money',async t=>{
 const f=setup(t,{maxCalls:4,responses:[fauxAssistantMessage('one'),fauxAssistantMessage('other'),fauxAssistantMessage('two')]});await f.run('first');
 f.a.create('other');f.a.bind('main:other',{workId:'other',revision:1});
 await f.run('foreign',{messages:[]},{},'main:other');
 assert.equal(f.j.usageRecords('work').length,1);assert.equal(f.j.usageRecords('other')[0].id,'foreign');
 const before=f.j.usageRecords('work');assert.ok(before[0].startedAt<=before[0].finishedAt);
 assert.equal(before[0].actualCostUsd,undefined);assert.equal(before[0].response,undefined);
 await f.run('first');assert.deepEqual(f.j.usageRecords('work'),before);
 f.a.amend('work',1);f.a.bind('main:2',{workId:'work',revision:2});await f.run('second',{messages:[]},{},'main:2');
 const revised=f.j.usageRecords('work');assert.deepEqual(revised.map(r=>r.revision),[1,2]);assert.equal(f.j.usageRecords('other').length,1);
 f.reopen();assert.deepEqual(f.j.usageRecords('work'),revised);
});

test('initialized zero usage on a transport failure remains unknown rather than a free completed request',async t=>{
 const f=setup(t,{responses:[fauxAssistantMessage('',{stopReason:'error',errorMessage:'terminated'})]});await f.run('transport');
 const row=f.j.usageRecords('work')[0];assert.equal(row.state,'unconfirmed');assert.equal(row.usage,undefined);
});

test('history orders admissions, isolates work/revision and conservatively reads legacy receipts',t=>{
 const f=setup(t),key='conversation:work:1';
 // An earlier fixed (but rejected) input can be accepted only later.
 f.j.fixed('input:'+key+':later',{message:'later'});f.j.beginInput(key,'first','first');
 f.j.fixed('outcome:'+key+':first',{state:'answered'});f.j.beginInput(key,'later','later');
 f.j.fixed('input:'+key+':denied',{message:'denied'});
 f.j.beginInput('conversation:other:1','other','other');
 f.j.fixed('input:conversation:work:2:legacy',{message:'legacy'});
 f.j.fixed('outcome:conversation:work:2:legacy',{state:'answered'});
 f.reopen();
 assert.deepEqual(f.j.workInputs('work',3).map(x=>x.message),['first','later','legacy']);
 assert.deepEqual(f.j.workInputs('work',2).map(x=>x.message),['first','later']);
});
test('transport error blocks future sends after restart',async t=>{
 const f=setup(t,{responses:[fauxAssistantMessage('',{stopReason:'error',errorMessage:'timeout'})]});await f.run('one');f.reopen();
 await assert.rejects(async()=>f.run('two'),/unconfirmed/);assert.equal(f.f.state.callCount,1);
});
test('auth failure sends nothing and records not-started without exposing error text',async t=>{
 const f=setup(t,{authorize:async()=>{throw Error('secret token');}});const r=await f.run('one');
 assert.equal(f.f.state.callCount,0);assert.equal(f.j.calls()[0].state,'not-started');assert.ok(!JSON.stringify(r).includes('secret'));
 assert.equal(f.j.resources().counted,1);assert.equal(f.j.resources().remainingCalls,2);assert.equal(f.j.resources().unresolved,0);
});

test('resource snapshots count failed attempts and current grants while preserving older unresolved holds',async t=>{
 const f=setup(t,{responses:[fauxAssistantMessage('',{stopReason:'error',errorMessage:'timeout'})]});
 await f.run('unknown');assert.equal(f.j.resources().unresolved,1);
 const nextGrant={...f.grant,id:'next',maxCalls:2};
 // A different grant must not erase the earlier unknown send, even though its own count is zero.
 const next=new MainJournal(join(f.dir,'main.sqlite'),nextGrant);
 try{assert.equal(next.resources().counted,0);assert.equal(next.resources().remainingCalls,2);assert.equal(next.resources().unresolved,1);}
 finally{next.close();}
 assert.equal(f.j.resources(f.grant.expiresAt).expired,true);
 assert.equal(f.j.resources(f.grant.expiresAt-1).expired,false);
 assert.equal(f.j.resources().remainingCalls,2);
 f.reopen();assert.equal(f.j.resources().counted,1);assert.equal(f.j.resources().unresolved,1);
});
test('correction while auth is pending prevents a send',async t=>{
 let release;const f=setup(t,{authorize:()=>new Promise(r=>{release=r;})});const run=f.run('one');
 f.a.amend('work',1);release({apiKey:'test'});await run;assert.equal(f.f.state.callCount,0);
});
test('concurrent requests cannot both reserve the pool',async t=>{
 let release;const f=setup(t,{authorize:()=>new Promise(r=>{release=r;})});const one=f.run('one');
 await assert.rejects(async()=>f.run('two'),/unconfirmed/);release({apiKey:'test'});await one;assert.equal(f.f.state.callCount,1);
});

test('pre-aborted calls do not reserve or send, and a late response cannot deliver an old revision',async t=>{
 let release,entered;const ready=new Promise(r=>{entered=r;});
 const f=setup(t,{responses:[async()=>{entered();await new Promise(r=>{release=r;});return fauxAssistantMessage('old');}]});
 await assert.rejects(async()=>f.run('aborted',{messages:[]},{signal:AbortSignal.abort()}));assert.equal(f.j.calls().length,0);
 const run=f.run('one');await ready;f.a.amend('work',1);release();const r=await run;
 assert.equal(r.stopReason,'error');assert.equal(f.j.calls()[0].state,'completed','receipt retained for superseded response');
});

test('host not-sent reconciliation preserves the counted attempt and rejects conflicting evidence',async t=>{
 const f=setup(t,{maxCalls:1,responses:[fauxAssistantMessage('',{stopReason:'error'})]});await f.run('one');
 f.j.reconcileNotSent('one','verified local pre-transport failure');assert.equal(f.j.calls()[0].state,'not-started');
 f.j.reconcileNotSent('one','verified local pre-transport failure');
 assert.throws(()=>f.j.reconcileNotSent('one','different'),/conflict/);
 await assert.rejects(async()=>f.run('two'),/call-limit/);
});

test('owner-selected model records its identity atomically in the original pool and never releases unknown usage',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-main-model-')),a=new WorkAuthority(join(dir,'work.sqlite'));a.create('work');a.bind('main:1',{workId:'work',revision:1});
 const grant={id:'original',provider:'faux',model:'old',maxCalls:2,expiresAt:Date.now()+60000};
 const f=fauxProvider({api:'model-switch-ledger',models:[{id:'old'},{id:'new'}],tokensPerSecond:0});f.setResponses([fauxAssistantMessage('',{stopReason:'error'})]);
 const models=createModels();models.setProvider(f.provider);let j=new MainJournal(join(dir,'main.sqlite'),grant,Date.now,'new');
 const guarded=()=>j.guard(models,a,'main:1',()=> 'request',async()=>{assert.equal(j.get('call-identity:request').model,'new');return {apiKey:'synthetic'};});
 try{
  assert.throws(()=>guarded().streamSimple(models.getModel('faux','old'),{messages:[]}),/not-granted/);
  await guarded().completeSimple(models.getModel('faux','new'),{messages:[]},{reasoning:'medium'});
  assert.equal(j.resources().counted,1);assert.equal(j.usageRecords('work')[0].model,'new');assert.equal(j.usageRecords('work')[0].thinking,'medium');
  j.close();j=new MainJournal(join(dir,'main.sqlite'),grant,Date.now,'old');assert.equal(j.resources().counted,1);assert.equal(j.resources().unresolved,1);
  assert.throws(()=>guarded().streamSimple(models.getModel('faux','old'),{messages:[]}),/conflict/);
  assert.throws(()=>j.guard(models,a,'main:1',()=> 'other',async()=>({apiKey:'synthetic'})).streamSimple(models.getModel('faux','old'),{messages:[]}),/unconfirmed/);
  assert.equal(j.usageRecords('work')[0].model,'new');assert.equal(f.state.callCount,1);
 }finally{j.close();a.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-main-model-'));rmSync(dir,{recursive:true,force:true});}
});

test('a provider error proving the request never left is not-started, so the next request runs (ablation 2026-12-01)',async t=>{
 const f=setup(t,{responses:[fauxAssistantMessage('',{stopReason:'error',errorMessage:'request-not-sent: local-main-not-connected: connect ETIMEDOUT 127.0.0.1:18020'}),
  fauxAssistantMessage('ok')]});
 const first=await f.run('first');assert.equal(first.errorMessage,'main-request-not-sent');
 assert.equal(f.j.calls().find(c=>c.id==='first').state,'not-started');assert.equal(f.j.resources().unresolved,0);
 assert.equal((await f.run('second')).stopReason,'stop');
 // Any other error stays unknown: that request may have reached the server.
 const g=setup(t,{responses:[fauxAssistantMessage('',{stopReason:'error',errorMessage:'local-main-usage-unconfirmed: socket hang up'})]});
 await g.run('maybe');assert.equal(g.j.calls().find(c=>c.id==='maybe').state,'unconfirmed');
});

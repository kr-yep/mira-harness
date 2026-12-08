import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {classifyAgyFailure,runAgyTurn} from '../src/runtime/delegation/agy-process.ts';
import {retireOldCandidates} from '../src/runtime/main/main-recovery.ts';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {openMain} from '../src/runtime/main/main.ts';
const decision=(outcome,extra={})=>({outcome,evidence:'independent host transport/process evidence',executionStopped:true,...extra});
const complete={state:'completed',response:'candidate',conversationId:'01234567-89ab-cdef-0123-456789abcdef',numTurns:1,usage:{total_tokens:4},wallMs:1,stdout:'raw',stderr:'',exitCode:0};
function dir(t){const d=mkdtempSync(join(tmpdir(),'mira-recovery-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;}
function model(responses){const f=fauxProvider({api:'recovery-test',tokensPerSecond:Infinity});f.setResponses(responses);const models=createModels();models.setProvider(f.provider);return {f,models};}
const grant=()=>({id:'recovery',provider:'faux',model:'faux-1',maxCalls:3,expiresAt:Date.now()+60000});
const finish=(message='done',evidence=[])=>fauxAssistantMessage(message);

test('Main offline transport: unknown after reopen -> host decision -> new work, never old retry or count reset',async t=>{
 const d=dir(t),a=new WorkAuthority(join(d,'work.sqlite'));a.create('work');a.bind('c',{workId:'work',revision:1});
 const g={...grant(),maxCalls:2},{f,models}=model([fauxAssistantMessage('',{stopReason:'error'}),fauxAssistantMessage('new')]);
 let j=new MainJournal(join(d,'main.sqlite'),g);
 const run=id=>j.guard(models,a,'c',()=>id,async()=>({apiKey:'test'})).completeSimple(models.getModel('faux','faux-1'),{messages:[]});
 try{
  await run('old');j.close();j=new MainJournal(join(d,'main.sqlite'),g);
  await assert.rejects(async()=>run('new'),/unconfirmed/);
  assert.throws(()=>j.reconcile('old',{outcome:'sent-unknown',evidence:'model said so'}),/invalid/);
  j.reconcile('old',decision('sent-unknown'));j.reconcile('old',decision('sent-unknown'));
  assert.equal(j.calls()[0].state,'reconciled-sent-unknown');assert.equal(j.recoveryDecisions()[0].originalState,'unconfirmed');
  assert.equal(j.get('transport:old').message.stopReason,'error');
  await assert.rejects(async()=>run('old'),/unconfirmed/);await run('new');
  assert.equal(f.state.callCount,2);assert.equal(j.calls().length,2);
  await assert.rejects(async()=>run('third'),/call-limit/);
 }finally{j.close();a.close();}
});

test('Main host completed receipt is evidence only; not-sent remains counted',async t=>{
 for(const outcome of ['completed','not-sent']){
  const d=dir(t),a=new WorkAuthority(join(d,'w'));a.create('w');a.bind('c',{workId:'w',revision:1});
  const {models}=model([fauxAssistantMessage('',{stopReason:'error'}),fauxAssistantMessage('new')]);const j=new MainJournal(join(d,'m'),{...grant(),maxCalls:2});
  const run=id=>j.guard(models,a,'c',()=>id,async()=>({apiKey:'test'})).completeSimple(models.getModel('faux','faux-1'),{messages:[]});
  try{await run('old');const receipt={provider:'faux',response:'do not execute tool calls',usage:{total:4}};
   if(outcome==='completed')assert.throws(()=>j.reconcile('old',decision(outcome)),/invalid/);
   j.reconcile('old',decision(outcome,outcome==='completed'?{receipt}:{}));
   if(outcome==='completed')assert.deepEqual(j.recoveryDecisions()[0].decision.receipt,receipt);
   await assert.rejects(async()=>run('old'),/unconfirmed/);await run('new');assert.equal(j.calls().length,2);
  }finally{j.close();a.close();}
 }
});

test('reopen does not steal live executor; actual child death allows explicit host reconciliation',async t=>{
 const d=dir(t),path=join(d,'ledger.sqlite');
 const module=new URL('../src/runtime/main/main-journal.ts',import.meta.url).href;
 const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',
  `import {MainJournal} from ${JSON.stringify(module)};import {DatabaseSync} from 'node:sqlite';import {RecoveryLedger} from ${JSON.stringify(new URL('../src/runtime/main/main-recovery.ts',import.meta.url).href)};const j=new MainJournal(${JSON.stringify(path)},${JSON.stringify(grant())});const db=new DatabaseSync(${JSON.stringify(path)});db.exec("INSERT INTO calls VALUES ('crash','recovery','hash','pending',NULL)");new RecoveryLedger(db,'calls').started('crash');console.log('ready');setInterval(()=>{},1000);`],{stdio:['ignore','pipe','pipe']});
 let stderr='';child.stderr.on('data',b=>{stderr+=b;});
 t.after(()=>{child.kill();});
 await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('exit',code=>reject(Error(`child exited ${code}: ${stderr}`)));});
 const db=new DatabaseSync(path),g=JSON.parse(db.prepare('SELECT policy FROM grants').get().policy);db.close();
 let j=new MainJournal(path,g);
 try{
  assert.equal(j.calls()[0].state,'pending');
  assert.throws(()=>j.reconcile('crash',decision('sent-unknown')),/still-live/);
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  j.close();j=new MainJournal(path,g);assert.equal(j.calls()[0].state,'pending');
  j.reconcile('crash',decision('sent-unknown'));assert.equal(j.calls().length,1);
 }finally{child.kill();j.close();}
});

test('agy offline: temporary throttle, quota and unknown recover same pool without replay, preserve old results and limits',async t=>{
 assert.equal(classifyAgyFailure('rate.limit'), 'rate-limited');assert.equal(classifyAgyFailure('429 too many requests'),'rate-limited');
 assert.equal(classifyAgyFailure('quota exhausted'),'quota-exhausted');assert.equal(classifyAgyFailure('RESOURCE_EXHAUSTED'),undefined);
 for(const reason of ['rate-limited','quota-exhausted','timeout']){
  const d=dir(t),a=new WorkAuthority(join(d,'work'));a.create('work');let calls=0;
  const g={id:'worker',expiresAt:Date.now()+60000,maxCalls:2,executable:process.execPath,cwd:d,models:{'gemini-3.8-flash-medium':'pool'},timeoutMs:1000};
  const old={...complete,state:'unconfirmed',reason};const run=async()=>++calls===1?old:complete;
  let w=new AgyWorker(join(d,'agy'),a,g,()=>true,run);
  const attempt=id=>({id,binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium',prompt:'bounded'});
  try{
   await w.dispatch(attempt('old'));w.close();w=new AgyWorker(join(d,'agy'),a,g,()=>true,run);
   await assert.rejects(w.dispatch(attempt('new')),/pool-/);
   assert.throws(()=>w.reconcile('old',decision(reason==='timeout'?'pool-restored':'not-sent')),/mismatch/);
   w.reconcile('old',decision(reason==='timeout'?'sent-unknown':'pool-restored'));
   assert.deepEqual(w.inspect('old').result,old);assert.equal(w.recoveryDecisions().length,1);
   await assert.rejects(w.dispatch(attempt('old')),/unconfirmed/);
   await assert.rejects(w.dispatch({...attempt('continuation'),previousRequestId:'old'}),/continuation/);
   await w.dispatch(attempt('new'));assert.equal(calls,2);await assert.rejects(w.dispatch(attempt('third')),/call-limit/);
  }finally{w.close();a.close();}
 }
});

test('agy offline: rate-limit and quota pool holds end by themselves, with backoff and a fresh-observation check',async t=>{
 const d=dir(t),a=new WorkAuthority(join(d,'work'));a.create('work');let clock=1_000_000,cleared=false,reserveOk=true;const asked=[];
 const rate={...complete,state:'unconfirmed',reason:'rate-limited'},quota={...complete,state:'unconfirmed',reason:'quota-exhausted'};
 const replies=[rate,rate,rate,complete,quota,quota,complete];
 const run=async()=>replies.shift();
 const g={id:'worker',expiresAt:clock+10*86_400_000,maxCalls:20,executable:process.execPath,cwd:d,models:{'gemini-3.8-flash-medium':'pool'},timeoutMs:1000};
 const w=new AgyWorker(join(d,'agy'),a,g,()=>true,run,()=>clock,{quotaCleared:(model,after)=>{asked.push([model,after]);return after===null?reserveOk:cleared;}});
 const attempt=id=>({id,binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium',prompt:'bounded'});
 const pool=()=>w.resources().pools.pool;
 try{
  await w.dispatch(attempt('r1'));
  assert.equal(pool().rateLimited,true);assert.equal(pool().rateLimitedUntil,new Date(1_060_000).toISOString());
  clock+=59_999;await assert.rejects(w.dispatch(attempt('blocked')),/pool-rate-limited/);
  clock+=1;assert.equal(pool().rateLimited,false);assert.equal(pool().rateLimitedUntil,undefined);
  assert.equal(w.inspect('r1').state,'reconciled-pool-restored');assert.equal(w.inspect('r1').result.reason,'rate-limited');
  assert.match(w.recoveryDecisions()[0].decision.evidence,/^automatic: rate-limit hold of 60000 ms/);
  // A second limit in a row doubles the hold, and the hold also waits while the reserve is not clear.
  await w.dispatch(attempt('r2'));clock+=120_000;reserveOk=false;
  await assert.rejects(w.dispatch(attempt('blocked')),/pool-rate-limited/);assert.deepEqual(asked.at(-1),['gemini-3.8-flash-medium',null]);
  reserveOk=true;
  // The third limit in a row holds 4 min.
  await w.dispatch(attempt('r3'));assert.equal(pool().rateLimitedUntil,new Date(clock+240_000).toISOString());
  clock+=240_000;await w.dispatch(attempt('ok'));assert.equal(w.inspect('ok').state,'completed');
  // Quota exhaustion waits for an observation newer than the failure, however long it has been.
  await w.dispatch(attempt('q1'));const failedAt=clock;clock+=86_000_000;
  assert.equal(pool().quotaExhausted,true);await assert.rejects(w.dispatch(attempt('blocked')),/pool-exhausted/);
  assert.deepEqual(asked.at(-1),['gemini-3.8-flash-medium',failedAt]);
  cleared=true;
  // A second quota failure right after an automatic release stays for the owner, whatever the monitor says.
  await w.dispatch(attempt('q2'));clock+=86_000_000;await assert.rejects(w.dispatch(attempt('blocked')),/pool-exhausted/);
  assert.equal(w.inspect('q1').state,'reconciled-pool-restored');assert.equal(w.inspect('q2').state,'quota-exhausted');
  w.reconcile('q2',decision('pool-restored'));await w.dispatch(attempt('after-quota'));assert.equal(w.inspect('after-quota').state,'completed');
  assert.equal(w.recoveryDecisions().length,5);
  assert.equal(w.attempts().length,7,'refused sends are never recorded as attempts');
  // Only completed attempts give Main duration data.
  assert.deepEqual(w.modelDurations(''),{'gemini-3.8-flash-medium':{samples:2,p50Ms:0,p95Ms:0}});
  assert.deepEqual(w.modelDurations('none-'),{});
 }finally{w.close();a.close();}
});

test('agy offline: a worker releases holds only in its own pools, by its own provider reading, even after a model swap',async t=>{
 const d=dir(t),a=new WorkAuthority(join(d,'work'));a.create('work');let clock=1_000_000;
 const quota={...complete,state:'unconfirmed',reason:'quota-exhausted'};
 const grant=(id,model,pool)=>({id,expiresAt:clock+10*86_400_000,maxCalls:9,executable:process.execPath,cwd:d,models:{[model]:pool},timeoutMs:1000});
 const claude=new AgyWorker(join(d,'agy'),a,grant('claude-route','claude-opus-5-5','claude-pool'),()=>true,async()=>quota,()=>clock,{quotaCleared:()=>false});
 const gemini=new AgyWorker(join(d,'agy'),a,grant('gemini-route','gemini-3.8-flash-medium','gemini-pool'),()=>true,async()=>complete,()=>clock,{quotaCleared:()=>true});
 const attempt=(id,model)=>({id,binding:{workId:'work',revision:1},model,prompt:'bounded'});
 try{
  await claude.dispatch(attempt('c1','claude-opus-5-5'));clock+=86_000_000;
  // The Gemini worker's clear reading never touches the Claude pool.
  await gemini.dispatch(attempt('g1','gemini-3.8-flash-medium'));gemini.resources();
  assert.equal(claude.inspect('c1').state,'quota-exhausted');assert.equal(claude.resources().pools['claude-pool'].quotaExhausted,true);
 }finally{gemini.close();claude.close();}
 // The Claude route later swaps its model but keeps the pool: the old row is still its own hold and still released.
 const swapped=new AgyWorker(join(d,'agy'),a,grant('claude-route-2','claude-fable-5-2','claude-pool'),()=>true,async()=>complete,()=>clock,{quotaCleared:()=>true});
 try{
  await swapped.dispatch(attempt('c2','claude-fable-5-2'));
  assert.equal(swapped.inspect('c2').state,'completed');assert.equal(swapped.recoveryDecisions().length,0,'the old row belongs to another grant id');
 }finally{swapped.close();a.close();}
 const db=new DatabaseSync(join(d,'agy'));try{assert.equal(db.prepare("SELECT state FROM agy_attempts WHERE id='c1'").get().state,'reconciled-pool-restored');}finally{db.close();}
});

test('quota reserve: a pool hold ends only on a fresh, clear and (when asked) newer observation',async()=>{
 const {reserveClearSince}=await import('../src/runtime/usage/quota-reserve.ts');
 const snap=row=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:0,clockRegressed:false,maxAgeMs:1,refreshAllowedInMs:0,routes:{agy:row}});
 const at='2026-11-23T10:00:00.000Z',t=Date.parse(at);
 const ok={state:'observed',observedAt:at,stale:false,windows:[{id:'5h',usedPercent:40}]};
 assert.equal(reserveClearSince(snap(ok),'agy',null),true);
 assert.equal(reserveClearSince(snap(ok),'agy',t-1),true);
 assert.equal(reserveClearSince(snap(ok),'agy',t),false,'an observation from the failure time or earlier is not recovery');
 assert.equal(reserveClearSince(snap({...ok,windows:[{id:'5h',usedPercent:80}]}),'agy',t-1),false,'at the reserve');
 assert.equal(reserveClearSince(snap({...ok,stale:true}),'agy',null),false,'stale');
 assert.equal(reserveClearSince(snap({state:'unavailable',windows:[]}),'agy',null),false,'unobserved');
});

test('agy offline: a legacy limited attempt without a finish time stays a manual hold',async t=>{
 const d=dir(t),a=new WorkAuthority(join(d,'work'));a.create('work');let clock=1_000_000;
 const run=async()=>({...complete,state:'unconfirmed',reason:'rate-limited'});
 const g={id:'worker',expiresAt:clock+86_400_000,maxCalls:9,executable:process.execPath,cwd:d,models:{'gemini-3.8-flash-medium':'pool'},timeoutMs:1000};
 let w=new AgyWorker(join(d,'agy'),a,g,()=>true,run,()=>clock);
 const attempt=id=>({id,binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium',prompt:'bounded'});
 try{
  await w.dispatch(attempt('old'));w.close();
  const db=new DatabaseSync(join(d,'agy'));const meta=JSON.parse(db.prepare("SELECT value FROM worker_metadata WHERE id='old'").get().value);
  delete meta.finishedAt;db.prepare("UPDATE worker_metadata SET value=? WHERE id='old'").run(JSON.stringify(meta));db.close();
  w=new AgyWorker(join(d,'agy'),a,g,()=>true,run,()=>clock);clock+=86_000_000;
  await assert.rejects(w.dispatch(attempt('new')),/pool-rate-limited/);assert.equal(w.inspect('old').state,'rate-limited');
 }finally{w.close();a.close();}
});

test('agy NDJSON process substitutes distinguish rate limit, explicit quota and ambiguous failure',async()=>{
 for(const [error,reason] of [['rate.limit','rate-limited'],['quota exhausted','quota-exhausted'],['RESOURCE_EXHAUSTED','incomplete-result'],['timeout rate.limit','cli-diagnostic-failure']]){
  const result=await runAgyTurn({executable:process.execPath,cwd:process.cwd(),model:'gemini-3.8-flash-medium',prompt:'offline',timeoutMs:1000},
   (file,_args,options)=>spawn(file,['-e',`process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:${JSON.stringify(error)}}})));`],options));
  assert.equal(result.state,'unconfirmed');assert.equal(result.reason,reason);
 }
});

test('agy live execution cannot be reconciled by another instance',async t=>{
 const d=dir(t),a=new WorkAuthority(join(d,'work'));a.create('work');let release;
 const g={id:'worker',expiresAt:Date.now()+60000,maxCalls:2,executable:process.execPath,cwd:d,models:{'gemini-3.8-flash-medium':'pool'},timeoutMs:1000};
 const w=new AgyWorker(join(d,'agy'),a,g,()=>true,()=>new Promise(r=>{release=r;}));
 const run=w.dispatch({id:'live',binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium',prompt:'brief'});
 const second=new AgyWorker(join(d,'agy'),a,g,()=>true);
 try{assert.throws(()=>second.reconcile('live',decision('sent-unknown')),/still-live/);release(complete);await run;assert.equal(second.inspect('live').state,'completed');}
 finally{second.close();w.close();a.close();}
});

function oldRow(path,{id,workId='work',revision=1,state,root,file,content='candidate'}){
 const db=new DatabaseSync(path);
 try{db.prepare('INSERT INTO mira_publications (id,workId,revision,plan,state,evidence) VALUES (?,?,?,?,?,?)')
  .run(id,workId,revision,JSON.stringify({id,binding:{workId,revision},root,changes:[{path:file,beforeHash:null,content}]}),state,null);}
 finally{db.close();}
}

test('opening a work retires every unfinished old publication row of that work and never touches files',t=>{
 const d=dir(t),a=new WorkAuthority(join(d,'work.sqlite'));a.create('work');a.create('other');
 try{
  for(const state of ['staged','applying','blocked','applied','discarded']){writeFileSync(join(d,state),'before');oldRow(join(d,'work.sqlite'),{id:state,state,root:d,file:state});}
  writeFileSync(join(d,'foreign'),'before');oldRow(join(d,'work.sqlite'),{id:'foreign',workId:'other',state:'staged',root:d,file:'foreign'});
  writeFileSync(join(d,'applying'),'half written candidate');
  assert.deepEqual(retireOldCandidates(a,{workId:'work',revision:1}),['staged','applying','blocked']);
  for(const state of ['staged','applying','blocked']){assert.equal(a.publication(state).state,'discarded');assert.equal(a.publication(state).evidence,'retired-with-publication-tools-'+state);}
  assert.equal(a.publication('applied').state,'applied');assert.equal(a.publication('foreign').state,'staged');
  assert.equal(readFileSync(join(d,'applying'),'utf8'),'half written candidate');assert.equal(readFileSync(join(d,'staged'),'utf8'),'before');
  assert.deepEqual(retireOldCandidates(a,{workId:'work',revision:1}),[]);
  a.amend('work',1);assert.throws(()=>retireOldCandidates(a,{workId:'work',revision:1}),/stale/);
 }finally{a.close();}
});

test('a write refuses when the work is amended while its checks or review run, and leaves the file',async t=>{
 const d=dir(t),root=join(d,'project');mkdirSync(root);writeFileSync(join(root,'file.txt'),'before');
 const a=new WorkAuthority(join(d,'work')),j=new MainJournal(join(d,'main'),grant());a.create('work');
 const binding={workId:'work',revision:1};
 const files=new WorkspaceFiles(a,j,binding,{root,files:['file.txt'],writablePaths:['file.txt'],execution:'trusted-local',checks:[{id:'check',description:'offline',executable:process.execPath,args:[],timeoutMs:1000}]},join(d,'state'),
  async()=>({state:'passed',exitCode:0,stdout:'',stderr:'',wallMs:1}));
 try{
  files.readFiles(['file.txt']);
  files.setReview(async()=>{a.amend('work',1);return {ok:true};});
  await assert.rejects(files.write([{path:'file.txt',bytes:Buffer.from('new')}],'read',{drafter:'main'}),/stale/);
  assert.equal(readFileSync(join(root,'file.txt'),'utf8'),'before');assert.equal(j.entries('workspace-write:work:').length,0);
 }finally{j.close();a.close();}
});

test('real Main + Durable offline: failed write turn -> reopen (old rows retired) -> amend -> corrected checked write and formal finish',async t=>{
 const d=dir(t),root=join(d,'project');mkdirSync(root);writeFileSync(join(root,'answer.txt'),'before');
 const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
 const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
 const {f,models}=model([
  call('read_files',{paths:['answer.txt']}),
  c=>call('write_files',{files:[{path:'answer.txt',content:'old'}]}),
  c=>{assert.equal(last(c).written.length,0);assert.equal(last(c).check.id,'check');return fauxAssistantMessage('');},
  call('write_files',{files:[{path:'answer.txt',content:'corrected'}]}),
  c=>{assert.deepEqual(last(c).written,['answer.txt']);return finish('verified correction');},
 ]);
 const options={directory:join(d,'runtime'),workId:'work',models,authorize:async()=>({apiKey:'test'}),grant:{...grant(),maxCalls:8},sources:[],
  workspace:{root,files:['answer.txt'],writablePaths:['answer.txt'],execution:'trusted-local',checks:[{id:'check',description:'corrected bytes',executable:process.execPath,args:['-e',"if(require('node:fs').readFileSync('answer.txt','utf8')!=='corrected')process.exit(1)"],timeoutMs:5000}]}};
 let main=await openMain(options);
 try{
  assert.equal((await main.run('old','old requirement')).state,'blocked');assert.equal(main.status().active.finished,false);
  assert.equal(readFileSync(join(root,'answer.txt'),'utf8'),'before');
  await main.close();oldRow(join(d,'runtime','work.sqlite'),{id:'old-staged',state:'staged',root,file:'answer.txt',content:'old'});
  main=await openMain(options);assert.equal(main.status().active.message,'old requirement');
  assert.equal(main.authority.publication('old-staged').state,'discarded');
  await assert.rejects(main.run('bad','different'),/needs-resume/);
  await main.amend();await main.close();main=await openMain(options);
  assert.equal(readFileSync(join(root,'answer.txt'),'utf8'),'before');
  assert.equal((await main.run('corrected','full corrected requirement')).message,'verified correction');assert.equal(readFileSync(join(root,'answer.txt'),'utf8'),'corrected');
  const count=f.state.callCount;await main.close();main=await openMain(options);
  assert.equal((await main.run('corrected','full corrected requirement')).state,'answered');assert.equal(f.state.callCount,count);
 }finally{await main.close();}
});

test('real Main + Durable offline: transport failure survives reopen and amendment until host resolution',async t=>{
 const d=dir(t),{f,models}=model([fauxAssistantMessage('',{stopReason:'error'}),finish('new work completed')]);
 const options={directory:d,workId:'work',models,authorize:async()=>({apiKey:'test'}),grant:grant(),sources:[]};
 let main=await openMain(options);
 try{
  assert.equal((await main.run('old','original')).state,'blocked');
  await main.close();main=await openMain(options);
  const old=main.status().calls[0];assert.equal(old.state,'unconfirmed');
  await main.amend();await main.close();main=await openMain(options);
  assert.equal(main.status().calls[0].state,'unconfirmed');assert.equal(f.state.callCount,1);
  main.reconcile('main',decision('sent-unknown'));
  assert.equal((await main.run('new','new corrected goal; do not repeat old action')).message,'new work completed');
  assert.equal(main.journal.calls().length,2);assert.equal(main.journal.recoveryDecisions()[0].id,old.id);
 }finally{await main.close();}
});

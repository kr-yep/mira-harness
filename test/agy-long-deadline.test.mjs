import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {AgySession} from '../src/runtime/delegation/agy-session.ts';
import {runAgyTurn} from '../src/runtime/delegation/agy-process.ts';
import {agentTools,collectAgyCompletion} from '../src/runtime/delegation/agent-tools.ts';
import {OpenRouterWorker} from '../src/runtime/delegation/openrouter-worker.ts';
import {LocalWorker} from '../src/runtime/delegation/local-worker.ts';
import {localMainConnection} from '../src/runtime/providers/local-main-connection.ts';

const model='gemini-3.8-flash-medium',profile='agy-long-v1';
const completed={state:'completed',response:'candidate',wallMs:0,stdout:'',stderr:'',exitCode:0};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'mira-long-deadline-'));
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');
 t.after(()=>{authority.close();assert.ok(dir.startsWith(join(tmpdir(),'mira-long-deadline-')));rmSync(dir,{recursive:true,force:true});});
 const grant={id:'long',expiresAt:99999999,maxCalls:2,models:{[model]:'google'},timeoutMs:1800000,
  executable:process.execPath,cwd:dir,deadlineProfile:profile};
 return {dir,authority,grant,file:join(dir,'worker.sqlite'),attempt:{id:'once',model,prompt:'bounded',binding:{workId:'work',revision:1}}};
}
function child(){const c=new EventEmitter();c.stdin=new PassThrough();c.stdout=new PassThrough();c.stderr=new PassThrough();c.exitCode=null;c.kill=()=>true;c.unref=()=>{};return c;}

test('long profile is agy-only and invalid or absent profile cannot widen generic route limits',t=>{
 const f=fixture(t);
 for(const deadlineProfile of [profile,'other'])assert.throws(()=>new SubscriptionWorker(':memory:',f.authority,{...f.grant,deadlineProfile},()=>true,async()=>completed),/deadline-profile/);
 for(const extra of [{deadlineProfile:undefined},{deadlineProfile:'other'},{timeoutMs:1800001},{timeoutMs:99},{timeoutMs:NaN},{timeoutMs:1.5}])
  assert.throws(()=>new AgyWorker(':memory:',f.authority,{...f.grant,...extra},()=>true),/invalid/);
 assert.throws(()=>new AgyWorker(':memory:',f.authority,f.grant,()=>true,undefined,()=>1000,{localProfile:{connectionProfile:'a'.repeat(64),reasoning:'none'}}),/deadline-profile/);
});

test('OpenRouter and local adapters reject agy profile without sending or broadening their ceilings',t=>{
 const f=fixture(t);
 const routes={candidate:{modelId:'provider/model',upstream:'provider',maxOutputTokens:100,maxRequestMicros:1}};
 const openrouter={...f.grant,routes};delete openrouter.models;
 const options={authorize:async()=>{throw Error('must not authorize');}};
 assert.throws(()=>new OpenRouterWorker(':memory:',f.authority,openrouter,options),/deadline-profile/);
 assert.throws(()=>new OpenRouterWorker(':memory:',f.authority,{...openrouter,deadlineProfile:undefined},options),/invalid-agy-grant/);
 const connection=localMainConnection({baseUrl:'http://127.0.0.1:1/v1',model:'Qwen3.8-27B',contextWindow:4096,maxTokens:512,reasoning:'xhigh',sampling:'qwen3.8-official-v1'});
 const local={id:'local',expiresAt:99999999,maxCalls:2,timeoutMs:1800000,maxConcurrent:1};
 assert.throws(()=>new LocalWorker(':memory:',f.authority,{...local,deadlineProfile:profile},()=>true,connection),/invalid-local-worker-grant/);
 const worker=new LocalWorker(':memory:',f.authority,local,()=>true,connection);
 try{assert.equal(worker.resources().maximumTimeoutMs,1800000);}finally{worker.close();}
});

test('long default and shorter request deadlines are durable, identity pinned and immutable on reopen',async t=>{
 const f=fixture(t);let calls=0,seen;
 const run=async input=>{calls++;seen=input;return completed;};
 let worker=new AgyWorker(f.file,f.authority,f.grant,()=>true,run,()=>1000);
 try{
  f.grant.timeoutMs=200000; // Caller mutation cannot change admitted policy.
  await worker.dispatch(f.attempt);assert.equal(seen.timeoutMs,1800000);assert.equal(seen.deadlineProfile,profile);
  assert.equal(worker.timing('once').deadlineAt,1801000);
  await assert.rejects(worker.dispatch({...f.attempt,timeoutMs:1800000,timeoutReason:'explicit now'}),/request-conflict/);
  const short={...f.attempt,id:'short',timeoutMs:600000,timeoutReason:'bounded candidate edits'};
  for(const extra of [{timeoutMs:1800001},{timeoutMs:99},{timeoutReason:''}])await assert.rejects(worker.dispatch({...short,...extra}),/deadline/);
  await worker.dispatch(short);assert.equal(seen.timeoutMs,600000);
  await assert.rejects(worker.dispatch({...short,timeoutMs:600001}),/request-conflict/);
  worker.close();f.grant.timeoutMs=1800000;
  // A changed grant opens and applies from now on.
  new AgyWorker(f.file,f.authority,{...f.grant,timeoutMs:1700000},()=>true,run,()=>1000).close();
  worker=new AgyWorker(f.file,f.authority,f.grant,()=>true,run,()=>1000);
  await worker.dispatch(f.attempt);await worker.dispatch(short);assert.equal(calls,2);
  await assert.rejects(worker.dispatch({...f.attempt,id:'over-budget'}),/call-limit/);
 }finally{worker.close();}
});

test('absent profile preserves the exact legacy fingerprint and schema ceiling',async t=>{
 const f=fixture(t);delete f.grant.deadlineProfile;f.grant.timeoutMs=3000;
 const worker=new AgyWorker(f.file,f.authority,f.grant,()=>true,async()=>completed,()=>1000);
 try{
  await worker.dispatch(f.attempt);
  const db=new DatabaseSync(f.file);try{
   const expected=createHash('sha256').update(JSON.stringify({grant:'long',binding:f.attempt.binding,model,prompt:'bounded',previousRequestId:null})).digest('hex');
   assert.equal(db.prepare('SELECT fingerprint FROM agy_attempts WHERE id=?').get('once').fingerprint,expected);
  }finally{db.close();}
  assert.equal(agentTools({runtimeId:'test',routes:[{agent:'gemini',worker,idPrefix:'agy-'}]}).tools.find(x=>x.name==='start_agent').parameters.properties.timeoutMs.maximum,180000);
 }finally{worker.close();}
});

test('long tool schema follows immutable grant cap; collect wait is separate and cancellation remains unknown/countable',async t=>{
 const f=fixture(t);let seen;
 const worker=new AgyWorker(f.file,f.authority,f.grant,()=>true,input=>{seen=input;return new Promise(resolve=>input.signal.addEventListener('abort',()=>resolve({...completed,state:'unconfirmed',reason:'aborted'}),{once:true}));},()=>1000);
 try{
  const tools=agentTools({runtimeId:'test',routes:[{agent:'gemini',worker,idPrefix:'agy-'}]}).tools;
  for(const name of ['start_agent','message_agent'])assert.equal(tools.find(x=>x.name===name).parameters.properties.timeoutMs.maximum,1800000);
  assert.equal(tools.find(x=>x.name==='collect_agent').parameters.properties.waitMs.maximum,300000);
  worker.launch(f.attempt);assert.equal(seen.timeoutMs,1800000);
  assert.equal((await collectAgyCompletion(worker,'once',f.attempt.binding,0)).state,'running');
  assert.equal(seen.signal.aborted,false);
  await worker.cancel('once',f.attempt.binding);assert.equal(worker.inspect('once').state,'unconfirmed');
  assert.equal(worker.resources().counted,1);assert.equal(worker.resources().totalHeld,1);
  assert.throws(()=>worker.launch({...f.attempt,id:'retry'}),/reconciliation/);
 }finally{await worker.shutdown();}
});

test('single process long deadline uses the selected CLI timeout and retains timed-out unknown send',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let args,c;
 const input={executable:process.execPath,cwd:process.cwd(),model,prompt:'bounded',timeoutMs:600000,deadlineProfile:profile};
 const spawn=(_file,a)=>{args=a;return c=child();};
 for(const extra of [{deadlineProfile:undefined},{deadlineProfile:'wrong'},{timeoutMs:1800001},{timeoutMs:99}])
  assert.equal((await runAgyTurn({...input,...extra},()=>{throw Error('must not spawn');})).state,'not-started');
 const pending=runAgyTurn(input,spawn);c.emit('spawn');
 assert.equal(args[args.indexOf('--print-timeout')+1],'600s');
 t.mock.timers.tick(603000);c.emit('close',null);
 const result=await pending;assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'timeout');
});

test('persistent session long profile validates cap, uses immutable CLI ceiling and poisons on timeout',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let args,c;
 const options={executable:process.execPath,cwd:process.cwd(),model,maximumTimeoutMs:1800000,deadlineProfile:profile};
 for(const extra of [{deadlineProfile:undefined},{deadlineProfile:'wrong'},{maximumTimeoutMs:undefined},{maximumTimeoutMs:1800001}])
  assert.throws(()=>new AgySession({...options,...extra}),/deadline/);
 const session=new AgySession(options,(_file,a)=>{args=a;return c=child();});options.maximumTimeoutMs=100;
 try{
  assert.equal((await session.turn({prompt:'invalid',timeoutMs:1800001})).state,'not-started');
  const pending=session.turn({prompt:'bounded',timeoutMs:600000});c.emit('spawn');
  assert.equal(args[args.indexOf('--print-timeout')+1],'1800s');
  t.mock.timers.tick(603000);c.emit('close',null);const result=await pending;
  assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'timeout');assert.equal(session.available,false);
  assert.equal((await session.turn({prompt:'retry',timeoutMs:600000})).state,'not-started');
 }finally{session.close();}
});

test('persistent adapter forwards the profile and grant ceiling independently of selected turn deadline',async t=>{
 const f=fixture(t);f.grant.persistent=true;let options,turnInput;
 const worker=new AgyWorker(f.file,f.authority,f.grant,()=>true,undefined,()=>1000,{createSession:o=>{
  options=o;return {available:true,onEvent(){},onFault(){},close(){return {state:'stopped',pid:null,observedAt:Date.now(),evidence:'not-spawned',exitCode:null,signal:null};},async turn(input){turnInput=input;return completed;}};
 }});
 try{await worker.dispatch({...f.attempt,timeoutMs:600000,timeoutReason:'chosen request'});
  assert.equal(options.deadlineProfile,profile);assert.equal(options.maximumTimeoutMs,1800000);assert.equal(turnInput.timeoutMs,600000);
 }finally{await worker.shutdown();}
});

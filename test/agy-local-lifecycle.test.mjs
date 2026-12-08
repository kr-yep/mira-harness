import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {OwnedAgyProcess} from '../src/runtime/delegation/agy-local-process.ts';
import {AgySession} from '../src/runtime/delegation/agy-session.ts';
import {runAgyTurn,retryAgyTurnTermination} from '../src/runtime/delegation/agy-process.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {DatabaseSync} from 'node:sqlite';

function child(){const c=new EventEmitter();Object.assign(c,{pid:12345,exitCode:null,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),unref(){},kill(){return true;}});return c;}
const options={executable:process.execPath,cwd:process.cwd(),model:'gemini-3.8-flash-medium'};
const close=c=>{c.exitCode=1;c.emit('close',1,null);};

test('taskkill success without child close remains unknown; original handle can retry',async()=>{
 const c=child();let kills=0;const p=new OwnedAgyProcess(c,{platform:'win32',waitMs:20,terminate:(owned,done)=>{assert.equal(owned,c);kills++;done();if(kills===2)close(c);}});
 const first=await p.stop();assert.equal(first.state,'termination-unknown');assert.equal(first.termination.state,'succeeded');
 const second=await p.stop();assert.equal(second.state,'stopped');assert.equal(second.evidence,'child-close');assert.equal(kills,2);
 await p.stop();assert.equal(kills,2);
});

test('failed taskkill and missing callback cannot manufacture child death',async()=>{
 for(const terminate of [(_c,done)=>done(Error('access denied')),()=>{}]){
  const c=child(),p=new OwnedAgyProcess(c,{platform:'win32',waitMs:20,terminate});
  const r=await p.stop();assert.equal(r.state,'termination-unknown');assert.ok(['failed','timeout'].includes(r.termination.state));
  close(c);assert.equal(p.status().state,'stopped');
 }
});

test('close race waits for taskkill callback and records command failure independently',async()=>{
 const c=child();let callback;const p=new OwnedAgyProcess(c,{platform:'win32',waitMs:100,terminate:(_c,done)=>{callback=done;close(c);}});
 let resolved=false;const pending=p.stop().then(r=>{resolved=true;return r;});await Promise.resolve();assert.equal(resolved,false);
 callback(Error('already exited'));const r=await pending;assert.equal(r.state,'stopped');assert.equal(r.termination.state,'failed');
 assert.equal(r.exitCode,1);assert.equal(r.evidence,'child-close');
});

test('session diagnostic result waits for close; successful ordinary turn remains running',async()=>{
 const c=child();let release,spawns=0;const events=[];
 const s=new AgySession({...options,onEvent:e=>events.push(e)},()=>{spawns++;return c;},
  {platform:'win32',waitMs:100,terminate:(_c,done)=>{release=()=>{close(c);done();};}});
 const pending=s.turn({prompt:'bounded',timeoutMs:100});c.stderr.write('auto-denied');
 let resolved=false;pending.then(()=>resolved=true);await Promise.resolve();assert.equal(resolved,false);assert.equal(s.busy,true);
 release();const r=await pending;assert.equal(r.reason,'cli-diagnostic-failure');assert.equal(r.localExecution.state,'stopped');
 assert.equal(events.at(-1).event,'local-execution');assert.equal((await s.turn({prompt:'old retry',timeoutMs:100})).state,'not-started');assert.equal(spawns,1);await s.close();
});

test('session unknown termination retains handle for close retry without resend',async()=>{
 const c=child();let kills=0,spawns=0;
 const s=new AgySession(options,()=>{spawns++;return c;},{platform:'win32',waitMs:20,terminate:(_c,done)=>{kills++;done(Error('denied'));if(kills===2)close(c);}});
 const pending=s.turn({prompt:'bounded',timeoutMs:100});c.stderr.write('auto-denied');
 const r=await pending;assert.equal(r.localExecution.state,'termination-unknown');assert.equal(s.available,false);
 assert.equal((await s.close()).state,'stopped');assert.equal(kills,2);assert.equal(spawns,1);
 assert.equal(r.localExecution.state,'termination-unknown');
});

test('queued SUCCESS followed by diagnostic cannot escape async termination or consume later envelopes',async()=>{
 const c=child(),events=[];let release;
 const s=new AgySession({...options,onEvent:e=>events.push(e)},()=>c,{platform:'win32',waitMs:100,
  terminate:(_c,done)=>{release=()=>{close(c);done();};}});
 const pending=s.turn({prompt:'bounded',timeoutMs:100});let resolved=false;pending.then(()=>resolved=true);
 const envelope=turn=>JSON.stringify({event:'result',result:{status:'SUCCESS',response:'candidate',
  conversation_id:'01234567-89ab-cdef-0123-456789abcdef',num_turns:turn,usage:{input_tokens:2,output_tokens:3,total_tokens:5}}})+'\n';
 c.stdout.write(envelope(1));c.stderr.write('auto-denied');c.stdout.write(envelope(2));
 await Promise.resolve();await Promise.resolve();assert.equal(resolved,false);assert.equal(s.busy,true);
 assert.equal(events.filter(e=>e.event==='result').length,1);assert.equal(events.filter(e=>e.event==='usage-observation').length,1);
 release();const r=await pending;assert.equal(r.state,'unconfirmed');assert.equal(r.reason,'cli-diagnostic-failure');assert.equal(r.localExecution.state,'stopped');
 assert.match(r.stdout,/candidate/);assert.equal((await s.turn({prompt:'no resend',timeoutMs:100})).state,'not-started');await s.close();
});

test('one-shot unknown termination exposes same-host handle retry; command completion alone is insufficient',async()=>{
 const c=child(),controller=new AbortController();let kills=0,spawns=0;
 const pending=runAgyTurn({...options,prompt:'bounded',timeoutMs:100,signal:controller.signal},()=>{spawns++;queueMicrotask(()=>c.emit('spawn'));return c;},
  {platform:'win32',waitMs:20,terminate:(_c,done)=>{kills++;done();if(kills===2)close(c);}});
 controller.abort();const r=await pending;assert.equal(r.reason,'aborted');assert.equal(r.localExecution.state,'termination-unknown');
 const recovered=await retryAgyTurnTermination(r.localExecution.executorId);assert.equal(recovered.state,'stopped');
 assert.equal((await retryAgyTurnTermination(r.localExecution.executorId)).state,'stopped');assert.equal(kills,2);assert.equal(spawns,1);
 assert.equal(r.localExecution.state,'termination-unknown');
 await assert.rejects(retryAgyTurnTermination('foreign'),/not-owned/);
});

test('worker retains poisoned session, persists local uncertainty, and shutdown retries only termination',async t=>{
 const d=mkdtempSync(join(tmpdir(),'mira-agy-lifecycle-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
 const a=new WorkAuthority(join(d,'work.sqlite'));a.create('work');const c=child();let kills=0,spawns=0;
 const g={id:'lifecycle',expiresAt:Date.now()+60000,maxCalls:2,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:100,executable:process.execPath,cwd:d,persistent:true};
 const w=new AgyWorker(join(d,'agy.sqlite'),a,g,()=>true,undefined,Date.now,{createSession:o=>new AgySession(o,()=>{spawns++;queueMicrotask(()=>c.stderr.write('auto-denied'));return c;},
  {platform:'win32',waitMs:20,terminate:(_c,done)=>{kills++;done(Error('denied'));if(kills===3)close(c);}})});
 const attempt={id:'original',binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium',prompt:'bounded'};
 try{
  const r=await w.dispatch(attempt);assert.equal(r.localExecution.state,'termination-unknown');assert.equal(w.inspect('original').result.localExecution.state,'termination-unknown');
  await assert.rejects(w.dispatch(attempt),/unconfirmed/);await assert.rejects(w.shutdown(),/termination-unconfirmed/);
  await w.shutdown();await w.shutdown();w.close();await w.closeIdle();assert.equal(kills,3);assert.equal(spawns,1);
  const db=new DatabaseSync(join(d,'agy.sqlite'),{readOnly:true});
  try{const rows=db.prepare('SELECT state,result FROM agy_attempts').all();assert.equal(rows.length,1);assert.equal(rows[0].state,'unconfirmed');
   assert.equal(JSON.parse(rows[0].result).localExecution.state,'termination-unknown');assert.equal(db.prepare('SELECT count(*) AS n FROM recovery_decisions').get().n,0);
  }finally{db.close();}
  const events=new DatabaseSync(join(d,'agy.sqlite.sessions.sqlite'),{readOnly:true});
  try{const records=events.prepare('SELECT event FROM events ORDER BY id').all().map(row=>JSON.parse(row.event));
   assert.equal(records.findLast(e=>e.event==='local-execution').localExecution.state,'stopped');
  }finally{events.close();}
 }finally{a.close();}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {AgySession} from '../src/runtime/delegation/agy-session.ts';
const fixture=fileURLToPath(new URL('./fixtures/agy-persistent-child.mjs',import.meta.url));
function session(events=[],fixtureArgs=[]){let calls=0;const value=new AgySession({executable:process.execPath,cwd:process.cwd(),model:'gemini-3.8-flash-medium',onEvent:e=>events.push(e)},(file,args,options)=>{calls++;return spawn(file,[fixture,...fixtureArgs,...args],options);});return {value,get calls(){return calls;}};}
test('persistent NDJSON handles split events, tool progress and successive UTF8 prompts in one process',async()=>{
 const events=[],s=session(events);try{
  const a=await s.value.turn({prompt:'繁中一',timeoutMs:3000});assert.equal(a.state,'completed');assert.equal(a.localExecution.state,'running');
  const b=await s.value.turn({prompt:'繁中二',timeoutMs:3000});assert.equal(b.state,'completed');assert.equal(b.numTurns,2);assert.equal(s.calls,1);
  assert.equal(events.filter(e=>e.event==='tool').length,2);
  const observations=events.filter(e=>e.event==='usage-observation');assert.equal(observations[0].deltaUsage,null);
  assert.equal(observations[1].deltaUsage.total_tokens,5);
 }finally{s.value.close();}
});
for(const mode of ['result','stderr','turns','tokens','activity','quota','resource-exhausted','timeout-status'])test('model rejection in a persistent session: '+mode,async()=>{
 const s=session([],[`--reject-model=${mode}`]);try{
  const r=await s.value.turn({prompt:'model selection',timeoutMs:3000});
  if(mode==='result'||mode==='stderr'){
   assert.equal(r.state,'not-started');assert.equal(r.reason,'invalid-model-selection');assert.equal(r.exitCode,1);
   assert.equal(r.localExecution.state,'stopped');
  }else{
   assert.equal(r.state,'unconfirmed');
   assert.equal(r.reason,({'quota':'quota-exhausted','timeout-status':'cli-diagnostic-failure'})[mode]??'incomplete-result');
  }
  assert.equal(s.value.available,false);
  assert.equal((await s.value.turn({prompt:'no retry',timeoutMs:3000})).reason,'agy-session-unavailable');
  assert.equal(s.calls,1);
 }finally{await s.value.close();}
});
for(const prompt of ['duplicate','malformed'])test('poisoned '+prompt+' cannot send a successor',async()=>{
 const s=session();try{const a=await s.value.turn({prompt,timeoutMs:3000});assert.equal(a.state,'unconfirmed');
  const b=await s.value.turn({prompt:'no retry',timeoutMs:3000});assert.equal(b.state,'not-started');assert.equal(s.calls,1);
 }finally{s.value.close();}
});
test('cancel owned process while awaiting a turn retains uncertainty and prevents resend',async()=>{
 const s=session(),controller=new AbortController();try{
  const pending=s.value.turn({prompt:'hang',timeoutMs:3000,signal:controller.signal});setTimeout(()=>controller.abort(),100);
  assert.equal((await pending).reason,'aborted');assert.equal(s.value.available,false);
 }finally{s.value.close();}
});
test('synthetic usage journal failure poisons the counted vendor turn without an uncaught stream exception',async()=>{
 const s=session();try{
  s.value.onEvent(event=>{if(event.event==='usage-observation')throw Error('database write failed');});
  const result=await s.value.turn({prompt:'journal failure',timeoutMs:3000});
  assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'event-journal-failed');assert.equal(s.value.available,false);
 }finally{s.value.close();}
});
test('persistent process uses host cap while each successive turn selects its own smaller deadline',async()=>{
 let sentArgs;const value=new AgySession({executable:process.execPath,cwd:process.cwd(),model:'gemini-3.8-flash-medium',maximumTimeoutMs:3000},
  (file,args,options)=>{sentArgs=args;return spawn(file,[fixture,...args],options);});
 try{
  assert.equal((await value.turn({prompt:'short',timeoutMs:1000})).state,'completed');
  assert.equal(sentArgs[sentArgs.indexOf('--print-timeout')+1],'3s');
  assert.equal((await value.turn({prompt:'longer',timeoutMs:2000})).state,'completed');
  assert.equal((await value.turn({prompt:'beyond cap',timeoutMs:3001})).state,'not-started');
 }finally{value.close();}
});

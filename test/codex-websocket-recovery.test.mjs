import test from 'node:test';
import assert from 'node:assert/strict';
import {codexWebSocketRecovery,withCodexWebSocketRecovery} from '../src/runtime/providers/codex-websocket-recovery.ts';

// A fake of pi-ai's per-session state: one failure pins the session to SSE until reset.
function fakeSession(){
  const s={failures:0,active:false,resets:0};
  return {s,stats:()=>({websocketFailures:s.failures,websocketFallbackActive:s.active}),
    reset:()=>{s.failures=0;s.active=false;s.resets++;},fail:()=>{s.failures++;s.active=true;}};
}

test('a pinned SSE fallback is re-armed after a cooldown that doubles per consecutive failure, capped',()=>{
  let now=0;const f=fakeSession();
  const r=codexWebSocketRecovery({now:()=>now,baseMs:1000,maxMs:3000,stats:f.stats,reset:f.reset});
  r.beforeRequest('a');f.fail();r.afterRequest('a');
  assert.equal(r.state('a').retryAt,1000);
  now=999;r.beforeRequest('a');assert.equal(f.s.resets,0,'still cooling down: stays on SSE');r.afterRequest('a');
  now=1000;r.beforeRequest('a');assert.equal(f.s.resets,1,'cooldown over: WebSocket is tried again');
  f.fail();r.afterRequest('a');assert.equal(r.state('a').consecutive,2);assert.equal(r.state('a').retryAt,1000+2000);
  now=3000;r.beforeRequest('a');assert.equal(f.s.resets,2);f.fail();r.afterRequest('a');
  assert.equal(r.state('a').retryAt,3000+3000,'ceiling holds');
  now=6000;r.beforeRequest('a');assert.equal(f.s.resets,3);r.afterRequest('a');
  assert.equal(r.state('a').consecutive,0,'a WebSocket request without a new failure clears the streak');
});

test('sessions are independent and no session id means no action',()=>{
  const f=fakeSession();const r=codexWebSocketRecovery({now:()=>0,stats:f.stats,reset:f.reset});
  r.beforeRequest(undefined);r.afterRequest(undefined);assert.equal(f.s.resets,0);
  r.afterRequest('b');assert.equal(r.state('b').consecutive,0);assert.equal(r.state('c'),undefined);
});

test('the Main wrapper applies only to openai-codex requests that are not pinned to SSE',async()=>{
  const seen=[];const recovery={beforeRequest:id=>seen.push('before:'+id),afterRequest:id=>seen.push('after:'+id)};
  const models={streamSimple:(model,context,options)=>({result:async()=>({role:'assistant'})}),other:()=>'kept'};
  const wrapped=withCodexWebSocketRecovery(models,recovery);
  await wrapped.streamSimple({provider:'openai-codex'},{},{sessionId:'s'}).result();
  await wrapped.streamSimple({provider:'openai-codex'},{},{sessionId:'t',transport:'sse'}).result();
  await wrapped.streamSimple({provider:'anthropic'},{},{sessionId:'u'}).result();
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(seen,['before:s','after:s']);assert.equal(wrapped.other(),'kept');
});

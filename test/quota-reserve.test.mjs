import test from 'node:test';
import assert from 'node:assert/strict';
import {reserveDecision,quotaRouteFor,quotaRefusalText,QuotaReserveGate,agentReserveView} from '../src/runtime/usage/quota-reserve.ts';

const snap=(row,extra={})=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:1,clockRegressed:false,
  maxAgeMs:60000,refreshAllowedInMs:0,routes:row?{openai:row}:{},...extra});
const observed=(...used)=>({state:'observed',stale:false,windows:used.map((u,i)=>({id:'w'+i,usedPercent:u}))});

test('owner reserve: refuse at or above 80% of any window, or when usage is not freshly observed',()=>{
  assert.equal(reserveDecision(snap(observed(10,79)),'openai').ok,true);
  assert.match(reserveDecision(snap(observed(10,80)),'openai').reason,/quota-reserve-reached:w1:80%>=80%/);
  assert.match(reserveDecision(snap(undefined),'openai').reason,/quota-unconfigured/);
  assert.match(reserveDecision(snap({...observed(1),stale:true}),'openai').reason,/stale/);
  assert.match(reserveDecision(snap({state:'observed',stale:false,windows:[{id:'5h',usedPercent:null}]}),'openai').reason,/window-unknown:5h/);
  assert.match(reserveDecision(snap({state:'observed',stale:false,windows:[]}),'openai').reason,/no-windows/);
  assert.match(reserveDecision(snap(observed(1),{clockRegressed:true}),'openai').reason,/clock-regressed/);
  assert.equal(reserveDecision(snap({state:'observed',stale:false,windows:[{id:'off',usedPercent:99,disabled:true},{id:'on',usedPercent:5}]}),'openai').ok,true);
  assert.throws(()=>reserveDecision(snap(observed(1)),'openai',0),/invalid-quota-reserve/);
});

test('provider mapping: subscription providers only; OpenRouter and local have no window',()=>{
  assert.equal(quotaRouteFor('openai-codex'),'openai');assert.equal(quotaRouteFor('anthropic'),'claude');
  assert.equal(quotaRouteFor('agy'),'agy');assert.equal(quotaRouteFor('openrouter'),undefined);assert.equal(quotaRouteFor('local-openai'),undefined);
});

test('a reached Codex reserve does not block eligible Claude or Gemini windows',async()=>{
  const snapshot=snap(undefined,{routes:{openai:observed(84),claude:observed(12),agy:observed(25)}});
  const gate=new QuotaReserveGate({viewForAdmission:()=>snapshot,refresh:()=>{throw Error('fresh windows need no refresh');}});
  await assert.rejects(gate.assert('openai'),/quota-reserve-reached/);
  assert.equal((await gate.assert('claude')).ok,true);
  assert.equal((await gate.assert('agy')).ok,true);
  snapshot.routes.claude=observed(80);
  await assert.rejects(gate.assert('claude'),/quota-reserve-reached/);
  assert.equal((await gate.assert('agy')).ok,true);
  assert.equal(snapshot.routes.openai.windows[0].usedPercent,84);
});

test('gate refreshes once for a missing or stale observation, never to escape a reached reserve',async()=>{
  let refreshes=0;const states=[snap({...observed(1),stale:true}),snap(observed(20))];
  const monitor={viewForAdmission:route=>{assert.equal(route,'openai');return states[0];},refresh:async()=>{refreshes++;states.shift();return states[0];}};
  const gate=new QuotaReserveGate(monitor);
  assert.throws(()=>gate.assertCached('openai'),/stale/);
  assert.equal((await gate.assert('openai')).ok,true);assert.equal(refreshes,1);
  const full={viewForAdmission:route=>{assert.equal(route,'openai');return snap(observed(85));},refresh:async()=>{refreshes++;return snap(observed(0));}};
  await assert.rejects(new QuotaReserveGate(full).assert('openai'),/quota-reserve-reached/);assert.equal(refreshes,1,'no refresh to escape a reached reserve');
  assert.equal(await gate.assert(undefined),undefined,'no window, no gate');
});

test('Main view: ok:null only when the dispatch gate will really re-read usage; anything else refused is ok:false',()=>{
  const view=(row,extra={})=>{const s=snap(row,extra);return agentReserveView(reserveDecision(s,'openai'),s,'openai');};
  assert.deepEqual(view(observed(10)),{ok:true,windows:[{id:'w0',usedPercent:10}]});
  assert.deepEqual(view(observed(85)),{ok:false,reason:'quota-reserve-reached:w0:85%>=80%',lastSeen:{ageMs:undefined,windows:[{id:'w0',usedPercent:85}]}});
  assert.equal(view(undefined).ok,false,'unconfigured stays refused');
  assert.equal(view(observed(1),{clockRegressed:true}).ok,false);
  const unread=view({state:'unavailable',stale:true,windows:[]});
  assert.equal(unread.ok,null);assert.equal(unread.reason,'quota-unavailable');assert.match(unread.atDispatch,/reads usage before sending/);
  assert.equal(unread.lastSeen,undefined);
  const stale=view({...observed(30),stale:true,ageMs:120000});
  assert.equal(stale.ok,null);assert.deepEqual(stale.lastSeen,{ageMs:120000,windows:[{id:'w0',usedPercent:30}]});
  const known=view({state:'unavailable',stale:true,windows:[],lastKnown:{...observed(40),ageMs:5000}});
  assert.deepEqual(known.lastSeen,{ageMs:5000,windows:[{id:'w0',usedPercent:40}]});
  assert.equal(view({state:'unavailable',stale:true,windows:[]},{state:'refreshing',refreshAllowedInMs:20000}).ok,null,'a refresh in flight is awaited');
  // The gate would refresh, but the monitor returns the same view inside its rate limit or after a storage failure.
  const limited=view({state:'unavailable',stale:true,windows:[]},{refreshAllowedInMs:20000});
  assert.equal(limited.ok,false);assert.equal(limited.retryInMs,20000);
  assert.equal(view({...observed(30),stale:true},{refreshAllowedInMs:5000}).ok,false);
  assert.equal(view({state:'unavailable',stale:true,windows:[]},{state:'storage-unavailable'}).ok,false);
  // A fresh observation that cannot be decided is not fixed by reading again right away.
  assert.match(JSON.stringify(view({state:'observed',stale:false,windows:[]})),/"ok":false.*quota-no-windows/);
  assert.match(JSON.stringify(view({state:'observed',stale:false,windows:[{id:'5h',usedPercent:null}]})),/"ok":false.*window-unknown/);
});

test('a refused Main send says plainly that the reserve stopped it, with the owner-set percentage',()=>{
  const hit=quotaRefusalText('quota-reserve-reached:five_hour:85%>=80%','claude-cli');
  assert.match(hit,/Claude 的5 小時訂閱額度已經用了 85%/);assert.match(hit,/保留給你的 20%/);assert.doesNotMatch(hit,/登入|連線/);
  assert.match(quotaRefusalText('quota-reserve-reached:secondary:71%>=70%','openai-codex'),/OpenAI 的每週訂閱額度已經用了 71%.*保留給你的 30%/);
  const unread=quotaRefusalText('quota-observation-stale','agy-cli');
  assert.match(unread,/沒辦法確認 Gemini 的額度用量/);assert.doesNotMatch(unread,/登入|連線/);
});

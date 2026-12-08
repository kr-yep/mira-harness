import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ProviderUsageMonitor} from '../src/runtime/usage/provider-usage-monitor.ts';
import {QuotaReserveGate,reserveDecision} from '../src/runtime/usage/quota-reserve.ts';

const routeIds={openai:'pi-openai',claude:'pi-anthropic',agy:'agy',googleAIStudio:'google-ai-studio',claudeCli:'pi-anthropic',openrouter:'openrouter'};
const keys=Object.keys(routeIds);
const packet=(at,windows=[{id:'session',usedPercent:20},{id:'week',usedPercent:30}])=>Object.fromEntries(Object.entries(routeIds).map(([key,route])=>[key,
 {schema:'mira-provider-usage-v1',route,state:'observed',observedAt:new Date(at).toISOString(),windows,inferenceCalls:0,admission:'observation-only'}]));
function directory(t){const dir=mkdtempSync(join(tmpdir(),'mira-quota-admission-'));t.after(()=>{assert.ok(dir.startsWith(join(tmpdir(),'mira-quota-admission-')));rmSync(dir,{recursive:true,force:true});});return dir;}
function equivalent(monitor){
 const {displayRoutes,routes,...meta}=monitor.view();
 for(const route of keys){const selected=monitor.viewForAdmission(route);
  assert.deepEqual(selected,{...meta,routes:{[route]:routes[route]}});
  for(const threshold of [40,80,100])assert.deepEqual(reserveDecision(selected,route,threshold),reserveDecision({...meta,routes},route,threshold));
 }
}

test('admission view preserves every reserve decision and clock/refresh/unknown state without other route bodies',async t=>{
 const dir=directory(t),file=join(dir,'quota.json');let now=100000,current=packet(now),release;
 const monitor=new ProviderUsageMonitor(file,()=>new Promise(resolve=>{release=resolve}),{maxAgeMs:100,minRefreshMs:0},()=>now,[{key:'openai',label:'Codex CLI'}]);
 try{
  equivalent(monitor);const first=monitor.refresh();assert.equal(first,monitor.refresh());equivalent(monitor);
  const interrupted=new ProviderUsageMonitor(file,async()=>assert.fail('must stay passive'),undefined,()=>now);
  equivalent(interrupted);assert.equal(interrupted.viewForAdmission('openai').state,'interrupted');await interrupted.close();
  release(current);await first;equivalent(monitor);
  const privateRow=monitor.viewForAdmission('openai');privateRow.routes.openai.windows[0].usedPercent=99;
  assert.equal(monitor.viewForAdmission('openai').routes.openai.windows[0].usedPercent,20);
  const full=monitor.view();full.displayRoutes[0].label='mutated';assert.equal(monitor.view().displayRoutes[0].label,'Codex CLI');
  now+=101;equivalent(monitor);assert.equal(monitor.viewForAdmission('openai').routes.openai.stale,true);
  now-=200;equivalent(monitor);assert.equal(monitor.viewForAdmission('openai').clockRegressed,true);
  now=100100;
  for(const windows of [[],[{id:'unknown',usedPercent:null}],[{id:'blocked',usedPercent:80}],[{id:'edge',usedPercent:79}],
    [{id:'disabled',usedPercent:99,disabled:true}],[{id:'disabled',usedPercent:99,disabled:true},{id:'active',usedPercent:5}]]){
    const pending=monitor.refresh();release(packet(now,windows));await pending;equivalent(monitor);now++;
  }
  const failed=monitor.refresh();release({});await failed;equivalent(monitor);
  assert.equal(monitor.viewForAdmission('openai').routes.openai.state,'unavailable');
  assert.ok(monitor.viewForAdmission('openai').routes.openai.lastKnown);
  const detached=monitor.viewForAdmission('openai');detached.routes.openai.lastKnown.windows[0].id='changed';
  assert.notEqual(monitor.viewForAdmission('openai').routes.openai.lastKnown.windows[0].id,'changed');
 }finally{release?.({});await monitor.close();}
 writeFileSync(file,'{bad');const broken=new ProviderUsageMonitor(file,async()=>assert.fail('storage failure must not refresh'),undefined,()=>now);
 try{equivalent(broken);assert.equal(broken.viewForAdmission('openai').state,'storage-unavailable');await assert.rejects(new QuotaReserveGate(broken).assert('openai'),/quota-unavailable/);}
 finally{await broken.close();}
});

test('concurrent admission refreshes share one collector and the 20% reserve never triggers a retry',async t=>{
 const dir=directory(t);let now=100000,calls=0,release;
 const monitor=new ProviderUsageMonitor(join(dir,'quota.json'),()=>{calls++;return new Promise(resolve=>release=resolve);},{maxAgeMs:100,minRefreshMs:0},()=>now);
 const gate=new QuotaReserveGate(monitor);
 try{
  const a=gate.assert('openai'),b=gate.assert('claude');assert.equal(calls,1);release(packet(now));await Promise.all([a,b]);
  now++;const refreshed=monitor.refresh();release(packet(now,[{id:'blocked',usedPercent:80}]));await refreshed;
  await assert.rejects(gate.assert('openai'),/quota-reserve-reached/);assert.equal(calls,2);
  assert.throws(()=>gate.assertCached('openai'),/quota-reserve-reached/);assert.equal(await gate.assert(undefined),undefined);
 }finally{release?.({});await monitor.close();}
});

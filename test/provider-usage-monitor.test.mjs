import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,existsSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {ProviderUsageMonitor} from '../src/runtime/usage/provider-usage-monitor.ts';
import {openMain} from '../src/runtime/main/main.ts';
const root=t=>{const r=mkdtempSync(join(tmpdir(),'mira-quota-'));t.after(()=>rmSync(r,{recursive:true,force:true}));return r;};
const row=(route,at,remaining=20)=>({schema:'mira-provider-usage-v1',route,state:'observed',observedAt:new Date(at).toISOString(),
 windows:[{id:'week',usedPercent:100-remaining,remainingPercent:remaining,resetsAt:new Date(at+500).toISOString()}],inferenceCalls:0,admission:'observation-only'});
const packet=at=>({claude:row('pi-anthropic',at),openai:row('pi-openai',at),agy:row('agy',at),
 googleAIStudio:{schema:'mira-provider-usage-v1',route:'google-ai-studio',state:'unconfigured',windows:[],inferenceCalls:0}});

test('quota cache is passive, coalesces concurrent requests, persists cooldown and expires without refreshing or resetting capacity',async t=>{
 const dir=root(t),file=join(dir,'quota.json');let now=100000,calls=0,release;
 const monitor=new ProviderUsageMonitor(file,()=>{calls++;return new Promise(resolve=>release=resolve);},{maxAgeMs:100,minRefreshMs:200},()=>now);
 assert.equal(monitor.view().state,'not-queried');assert.equal(existsSync(file),false);assert.equal(calls,0);
 const first=monitor.refresh(),second=monitor.refresh();assert.equal(first,second);assert.equal(calls,1);
 assert.equal(JSON.parse(readFileSync(file)).interrupted,true);assert.equal(monitor.view().state,'refreshing');
 release(packet(now));await first;assert.equal(monitor.view().routes.claude.stale,false);
 await monitor.refresh();assert.equal(calls,1);
 now+=150;assert.equal(monitor.view().routes.claude.stale,true);assert.equal(calls,1);
 const reopened=new ProviderUsageMonitor(file,async()=>{assert.fail('passive reopen');},{maxAgeMs:100,minRefreshMs:200},()=>now);
 await reopened.refresh();assert.equal(reopened.view().routes.claude.stale,true);await reopened.close();
 now+=100;const next=monitor.refresh();release(packet(now));await next;assert.equal(calls,2);
 now+=1000;assert.equal(monitor.view().routes.claude.windows[0].remainingPercent,20,'reset is not evidence of recovery');
 await monitor.close();
});
test('an explicit OpenAI refresh can use its observation while other providers are pending',async t=>{
 const file=join(root(t),'quota.json'),now=100000;let finish;
 const monitor=new ProviderUsageMonitor(file,(_signal,reportOpenAI)=>{
  reportOpenAI(row('pi-openai',now,55));
  return new Promise(resolve=>{finish=resolve;});
 },undefined,()=>now);
 const all=monitor.refresh();
 try{
  const early=await monitor.refresh('openai');
  assert.equal(early.state,'refreshing');
  assert.equal(early.routes.openai.windows[0].remainingPercent,55);
  assert.equal(early.routes.claude.state,'unavailable');
  assert.equal(JSON.parse(readFileSync(file)).interrupted,true);
 }finally{
  finish({...packet(now),openai:row('pi-openai',now,55)});
 }
 const snapshot=await all;
 assert.equal(snapshot.state,'settled');
 assert.equal(snapshot.routes.claude.state,'observed');
 await monitor.close();
});
test('failed refresh preserves dated last-known quota, isolates malformed routes and never stores secrets or wrong route identities',async t=>{
 const dir=root(t),file=join(dir,'quota.json');let now=100000,calls=0;
 const monitor=new ProviderUsageMonitor(file,async()=>{calls++;const p=packet(now);
  if(calls===2){p.claude={...p.claude,state:'unavailable',error:'SECRET-CANARY'};p.openai={...p.openai,route:'pi-anthropic'};
   p.agy={...p.agy,password:'SECRET-CANARY',windows:[{id:'disabled',disabled:true,usedPercent:0,remainingPercent:100}]};}
  return p;
 },{maxAgeMs:100,minRefreshMs:0},()=>now);
 await monitor.refresh();now+=200;await monitor.refresh();const v=monitor.view();
 assert.equal(v.routes.claude.state,'unavailable');assert.equal(v.routes.claude.stale,true);
 assert.equal(v.routes.claude.lastKnown.stale,true);assert.equal(v.routes.claude.lastKnown.windows[0].remainingPercent,20);
 assert.equal(v.routes.openai.state,'unavailable');assert.equal(v.routes.agy.state,'observed');
 assert.equal(v.routes.agy.windows[0].remainingPercent,null);assert.equal(v.routes.googleAIStudio.state,'unconfigured');
 assert.ok(!JSON.stringify(v).includes('SECRET-CANARY'));assert.ok(!readFileSync(file,'utf8').includes('SECRET-CANARY'));
 now-=1000;await monitor.refresh();assert.equal(calls,2);assert.equal(monitor.view().clockRegressed,true);
 await monitor.close();
});
test('broken cache stays intact and cannot trigger provider requests, while interrupted intent is visible after reopen',async t=>{
 const dir=root(t),file=join(dir,'quota.json');writeFileSync(file,'broken-cache');
 let calls=0;const bad=new ProviderUsageMonitor(file,async()=>{calls++;return {};});
 assert.equal((await bad.refresh()).state,'storage-unavailable');assert.equal(calls,0);assert.equal(readFileSync(file,'utf8'),'broken-cache');await bad.close();
 rmSync(file);let release;
 const pending=new ProviderUsageMonitor(file,()=>new Promise(resolve=>release=resolve));const request=pending.refresh();
 const reopened=new ProviderUsageMonitor(file,async()=>{calls++;return {};});assert.equal(reopened.view().state,'interrupted');assert.equal(calls,0);
 await reopened.close();release({});await request;await pending.close();
});
test('closing aborts and awaits the existing quota request; it never starts a replacement',async t=>{
 const dir=root(t);let calls=0,aborted=false;
 const monitor=new ProviderUsageMonitor(join(dir,'quota.json'),signal=>{calls++;return new Promise((_,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(Error('aborted'));}));});
 const request=monitor.refresh();await monitor.close();await request;
 assert.equal(aborted,true);assert.equal(calls,1);await assert.rejects(monitor.refresh(),/closed/);
});
test('Main reads only cached observations; explicit quota tool refresh preserves model counts and exact input replay',async t=>{
 const dir=root(t);let probes=0;
 const monitor=new ProviderUsageMonitor(join(dir,'quota.json'),async()=>{probes++;return packet(Date.now());});
 const f=fauxProvider({api:'quota-test',tokensPerSecond:0});
 f.setResponses([
  fauxAssistantMessage(fauxToolCall('read_resources',{}),{stopReason:'toolUse'}),
  fauxAssistantMessage(fauxToolCall('refresh_provider_usage',{}),{stopReason:'toolUse'}),
  fauxAssistantMessage(fauxToolCall('read_resources',{}),{stopReason:'toolUse'}),
  fauxAssistantMessage('quota observed')]);
 const models=createModels();models.setProvider(f.provider);
 const options={directory:join(dir,'main'),workId:'one',models,authorize:async()=>({apiKey:'fake'}),sources:[],providerUsage:monitor,
  grant:{id:'one',provider:'faux',model:'faux-1',maxCalls:5,expiresAt:Date.now()+60000}};
 let main=await openMain(options);
 try{
  assert.equal(main.status().resources.providerUsage.state,'not-queried');assert.equal(probes,0);
  assert.equal((await main.run('request','Read actual quota without executing other work')).state,'answered');
  assert.equal(probes,1);assert.equal(main.journal.calls().length,4);
  await main.close();main=await openMain(options);
  assert.equal((await main.run('request','Read actual quota without executing other work')).state,'answered');
  assert.equal(probes,1);assert.equal(main.journal.calls().length,4);assert.equal(f.state.callCount,4);
 }finally{await main.close();await monitor.close();}
});


test('connected account presentation is host-owned while native and combined Claude quotas stay separate',async t=>{
 const file=join(root(t),'quota.json'),display=[{key:'claudeCli',label:'Claude CLI'},{key:'openrouter',label:'OpenRouter'}];
 const monitor=new ProviderUsageMonitor(file,async()=>({...packet(100000),claudeCli:row('pi-anthropic',100000,55),
 openrouter:{...row('openrouter',100000),windows:[],credits:{keyLimitRemainingUsd:null,usageUsd:2,usageDailyUsd:0,secret:'never-store'}}}),undefined,()=>100000,display);
 assert.deepEqual(monitor.view().displayRoutes,display);await monitor.refresh();const v=monitor.view();
 assert.equal(v.routes.claudeCli.windows[0].remainingPercent,55);assert.equal(v.routes.claude.windows[0].remainingPercent,20);
 assert.equal(v.routes.openrouter.credits.keyLimitRemainingUsd,null);assert.equal(v.routes.openrouter.credits.usageDailyUsd,0);
 assert.doesNotMatch(readFileSync(file,'utf8'),/never-store/);await monitor.close();
});

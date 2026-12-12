// AGY-hosted Claude 5.5 support across model catalog expansion, review fallback, discussion/advisor single-seat
// fallback, drafting family attribution, and model selection cards.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentTools} from '@earendil-works/pi-ai';
import {expandGrantModels,agyCatalog} from '../src/runtime/delegation/model-families.ts';
import {agyReviewConfig} from '../src/runtime/delegation/review-sessions.ts';
import {assertAgentModels,agentQuotaRoute} from '../src/runtime/delegation/agent-workers.ts';
import {loadModelSelectionGuide} from '../src/runtime/main/model-selection.ts';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';
import {openMain} from '../src/runtime/main/main.ts';
import {QuotaReserveGate} from '../src/runtime/usage/quota-reserve.ts';
import {askAdvisor} from '../src/runtime/main/ask-advisor.ts';
import {findPrivate,PrivacyVault} from '../src/runtime/privacy/privacy-filter.ts';
import {parseAgyCliMainOutput} from '../src/runtime/providers/agy-cli-main.ts';
import {runReviewChain} from '../src/runtime/main/review-chain.ts';

const fakeClaude=fileURLToPath(new URL('./fixtures/fake-claude-cli.mjs',import.meta.url));
const fakePi=fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url));
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const lastText=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
const lastResult=c=>JSON.parse(lastText(c));
const finish=message=>fauxAssistantMessage(message);

function agyStreamReply({model,cwd,text,resultModel=model,cacheWrite=0}){
  return [
    JSON.stringify({event:'init',init:{model,permission_mode:'request-review',cwd}}),
    JSON.stringify({event:'step_update',step_update:{step_type:'agent_response'}}),
    JSON.stringify({event:'result',result:{status:'SUCCESS',model:resultModel,num_turns:1,response:JSON.stringify({text}),
      usage:{input_tokens:20,output_tokens:10,thinking_tokens:0,cache_read_tokens:0,cache_write_tokens:cacheWrite,total_tokens:30}}}),
  ].join('\n')+'\n';
}

function makeMonitor(used){
  const view=()=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:Date.now(),clockRegressed:false,
    maxAgeMs:600000,refreshAllowedInMs:0,routes:Object.fromEntries(Object.entries(used).flatMap(([route,pct])=>{
      // One Antigravity observation gates two pools: 'agy' for gemini-* and 'agyThirdParty' for the 3p windows.
      const rows=route==='agy'?[['agy',pct],['agyThirdParty',pct]]:[[route,pct]];
      return rows.map(([r,p])=>[r,{state:'observed',stale:false,windows:[{id:'5h',usedPercent:p},{id:'week',usedPercent:p}]}]);
    }))});
  return {view,viewForAdmission(route){const current=view();return {...current,routes:current.routes[route]?{[route]:current.routes[route]}:{}};},refresh:async()=>view()};
}

test('model-families expands claude-sonnet@latest and claude-opus@latest on agy and drops retired exact claude ids',()=>{
  const lists={
    openai:null,
    agy:['gemini-4-neon-high','claude-sonnet-5-5-low','claude-sonnet-5-5-medium','claude-sonnet-5-5-high',
      'claude-opus-5-5-low','claude-opus-5-5-medium','claude-opus-5-5-high','claude-opus-5-10-high'],
  };
  assert.deepEqual(expandGrantModels('agy',{'claude-sonnet@latest':'agy-claude'},lists).models,
    {'claude-sonnet-5-5-low':'agy-claude','claude-sonnet-5-5-medium':'agy-claude','claude-sonnet-5-5-high':'agy-claude'});
  assert.deepEqual(expandGrantModels('agy',{'claude-opus@latest-xhigh':'agy-claude'},lists).models,
    {'claude-opus-5-10-high':'agy-claude'},'5-10 beats 5-5 numerically and xhigh lowers to high');
  const retired=expandGrantModels('agy',{'claude-sonnet-4-5-high':'agy-claude','claude-sonnet-5-5-high':'agy-claude'},lists);
  assert.deepEqual(retired.models,{'claude-sonnet-5-5-high':'agy-claude'});
  assert.match(retired.notes.join('\n'),/claude-sonnet-4-5-high: model no longer listed/);
  const noEscalation=expandGrantModels('agy',{'claude-opus@latest-low':'agy-claude'},lists);
  assert.deepEqual(noEscalation.models,{});
  assert.match(noEscalation.notes.join('\n'),/no effort at or below low/);
  const exact=['claude-sonnet-5-5-high','exact'];
  const family=['claude-sonnet@latest','family'];
  for(const entries of [[exact,family],[family,exact]]){
    assert.deepEqual(expandGrantModels('agy',Object.fromEntries(entries),{
      ...lists,agy:[...lists.agy,'claude-sonnet-5-5-xhigh'],
    }).models,{'claude-sonnet-5-5-high':'exact','claude-sonnet-5-5-low':'family','claude-sonnet-5-5-medium':'family'});
  }
});

test('agyCatalog upgrades v1 caches to v2 and falls back to v1 cache without dropping exact claude grants when offline',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-agy-cat-'));
  mkdirSync(join(dir,'project'));
  mkdirSync(join(dir,'state'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cache=join(dir,'state','agy-models.json');
  writeFileSync(cache,JSON.stringify({at:new Date().toISOString(),ids:['gemini-4-neon-high']}));
  const offline=await agyCatalog(join(dir,'missing-agy.exe'),cache,1000);
  assert.deepEqual(offline.ids,['gemini-4-neon-high']);
  assert.equal(offline.claudeKnown,false);
  // loadMainHost with a v1 Gemini-only cache + offline agy must keep exact claude-* grants intact (never drop them as retired).
  const hostPath=join(dir,'host.json');
  writeFileSync(hostPath,JSON.stringify({
    directory:'state',workId:'example',piCli:'missing-cli.js',sources:[{id:'one',path:'source.md'}],
    grant:{id:'bounded',provider:'openai-codex',model:'gpt-6-sol',maxCalls:1,expiresAt:Date.now()+60000},
    workspace:{root:'project',checks:[{id:'check',executable:'check.cmd'}]},recoveryFile:'recovery.json',workerDataScope:'official-task-context',
    agentRoutes:[
      {route:'agy-review',kind:'agy',executable:process.execPath,stateDir:'agy-state',
        grant:{id:'ar',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'project',models:{'gemini-neon@latest-high':'gemini'}}},
      {route:'agy-claude-review',kind:'agy',executable:process.execPath,stateDir:'agy-claude-state',
        grant:{id:'acr',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'project',models:{'claude-sonnet-5-5-high':'agy-claude'}}},
    ],
  }));
  const host=await loadMainHost(hostPath);
  try{
    assert.deepEqual(host.options.agentRoutes.map(r=>r.route),['agy-review','agy-claude-review']);
    assert.deepEqual(host.options.agentRoutes[1].grant.models,{'claude-sonnet-5-5-high':'agy-claude'});
  }finally{await host.options.providerUsage.close?.();}
  const ids=['gemini-4-neon-high','claude-sonnet-5-5-high'];
  const upgraded=await agyCatalog(process.execPath,cache,1000,async()=>ids);
  assert.deepEqual(upgraded,{ids,claudeKnown:true});
  const saved=JSON.parse(readFileSync(cache,'utf8'));
  assert.equal(saved.v,2);
  assert.equal(saved.hasClaude,true);
  assert.deepEqual(saved.ids,ids);
  const expired={...saved,at:new Date(Date.now()-7*3600000).toISOString()};
  writeFileSync(cache,JSON.stringify(expired));
  let background;
  assert.deepEqual(await agyCatalog(process.execPath,cache,1000,async(_exe,_timeout,refresh)=>{
    background=refresh;return ['gemini-4-neon-high'];
  }),{ids,claudeKnown:true});
  assert.equal(background,true);
  assert.deepEqual(JSON.parse(readFileSync(cache,'utf8')),expired);
  for(const invalid of [{...saved,ids:'gemini-4-neon-high'},{...saved,ids:['gemini-4-neon-high',7]},
    {...saved,ids:['claude-5-no spaces']},{...saved,at:'never'},{...saved,at:new Date(Date.now()+120000).toISOString()}]){
    writeFileSync(cache,JSON.stringify(invalid));
    assert.equal((await agyCatalog(process.execPath,cache,1000,async()=>null)).ids,null);
  }
  writeFileSync(cache,JSON.stringify({...saved,ids:['gemini-4-neon-high'],hasClaude:false}));
  assert.deepEqual(await agyCatalog(process.execPath,cache,1000,async()=>assert.fail('fresh v2 cache was ignored')),
    {ids:['gemini-4-neon-high'],claudeKnown:false});
});

test('agyReviewConfig and assertAgentModels keep agy-review Gemini-only while admitting claude-sonnet/opus on agy-claude-*',()=>{
  assert.throws(()=>agyReviewConfig(process.execPath,'claude-opus-5-5-high'),/invalid-agy-cli-main-model/);
  assert.equal(agyReviewConfig(process.execPath,'claude-opus-5-5-high',{allowClaude:true}).effort,'high');
  assert.throws(()=>agyReviewConfig(process.execPath,'gemini-4-neon-high',{allowClaude:true}),/invalid-agy-claude-review-model/);
  assert.throws(()=>agyReviewConfig(process.execPath,'claude-fable-5-2-high',{allowClaude:true}),/invalid-agy-claude-review-model/);
  const grant=models=>({id:'r',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'C:/src',models});
  assert.doesNotThrow(()=>assertAgentModels({route:'agy-claude-review',kind:'agy',executable:process.execPath,stateDir:'C:/s',grant:grant({'claude-sonnet-5-5-high':'agy-claude','claude-opus-5-5-high':'agy-claude'})}));
  assert.doesNotThrow(()=>assertAgentModels({route:'agy-claude-discuss',kind:'agy',executable:process.execPath,stateDir:'C:/s',grant:grant({'claude-opus-5-5-high':'agy-claude'})}));
  assert.throws(()=>assertAgentModels({route:'agy-claude-review',kind:'agy',executable:process.execPath,stateDir:'C:/s',grant:grant({'gemini-4-neon-high':'agy'})}),/exact-claude-id/);
  assert.throws(()=>assertAgentModels({route:'agy-review',kind:'agy',executable:process.execPath,stateDir:'C:/s',grant:grant({'claude-opus-5-5-high':'agy'})}),/exact-gemini-id/);
  assert.equal(agentQuotaRoute('agy','claude-opus-5-5-high'),'agyThirdParty');
  assert.equal(agentQuotaRoute('agy','gemini-4-neon-high'),'agy');
});

test('model-selection matches AGY-hosted Claude 5.5 models to existing anthropic cards without duplicating cards',()=>{
  const guide=loadModelSelectionGuide()({
    agy:{models:{'gemini-4-neon-high':'gemini','claude-sonnet-5-5-high':'agy-claude','claude-opus-5-5-high':'agy-claude'}},
    agents:{'agy-claude-review':{models:{'claude-sonnet-5-5-high':'agy-claude','claude-opus-5-5-high':'agy-claude'}}},
  },Date.parse('2026-12-07T12:00:00Z'));
  assert.deepEqual(guide.profiles.agy.map(x=>[x.provider,x.model,x.state??'card']),[
    ['google','gemini-4-neon','card'],
    ['anthropic','claude-sonnet-5-5','card'],
    ['anthropic','claude-opus-5-5','card'],
  ]);
  assert.deepEqual(guide.profiles['agy-claude-review'].map(x=>[x.provider,x.model,x.state??'card']),[
    ['anthropic','claude-sonnet-5-5','card'],
    ['anthropic','claude-opus-5-5','card'],
  ]);
});

test('loadMainHost observes agy quota when only agy-claude-review is configured',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-agy-claude-host-'));
  mkdirSync(join(root,'project'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const hostPath=join(root,'host.json');
  writeFileSync(hostPath,JSON.stringify({
    directory:'state',workId:'example',piCli:'missing-cli.js',sources:[{id:'one',path:'source.md'}],
    grant:{id:'bounded',provider:'openai-codex',model:'gpt-6-sol',maxCalls:1,expiresAt:Date.now()+60000},
    workspace:{root:'project',checks:[{id:'check',executable:'check.cmd'}]},recoveryFile:'recovery.json',workerDataScope:'official-task-context',
    agentRoutes:[{route:'agy-claude-review',kind:'agy',executable:process.execPath,stateDir:'agy-claude-state',
      grant:{id:'acr',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'project',models:{'claude-sonnet-5-5-high':'agy-claude'}}}]
  }));
  const host=await loadMainHost(hostPath);
  try{assert.ok(host.options.providerUsage.displayRoutes.some(r=>r.key==='agy'));}finally{await host.options.providerUsage.close?.();}
});

test('loadMainHost rejects state inside the workspace and invalid route shape before model discovery',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-agy-host-validation-')),path=join(root,'host.json');
  mkdirSync(join(root,'project'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={directory:'project/state',workId:'example',piCli:'missing-cli.js',sources:[{id:'one',path:'source.md'}],
    grant:{id:'bounded',provider:'openai-codex',model:'gpt-6-sol',maxCalls:1,expiresAt:Date.now()+60000},
    workspace:{root:'project',checks:[{id:'check',executable:'check.cmd'}]},recoveryFile:'recovery.json',workerDataScope:'official-task-context',
    agentRoutes:[{route:'agy-claude-review',executable:42,grant:{models:[]}}]};
  writeFileSync(path,JSON.stringify(config));
  await assert.rejects(loadMainHost(path),/main-state-must-be-outside-workspace/);
  assert.equal(existsSync(join(root,'project','state')),false);
  writeFileSync(path,JSON.stringify({...config,directory:'state'}));
  await assert.rejects(loadMainHost(path),/invalid-agent-grant/);
  assert.equal(existsSync(join(root,'state','agy-models.json')),false);
});

test('review chain tries native claude-review first even if agy-claude-review is listed first, and falls back to agy-claude-review when native hits reserve',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-agy-claude-rev-'));const root=join(dir,'ws');mkdirSync(root);
  writeFileSync(join(root,'a.ts'),'export const a=0;\n');
  const source=join(dir,'source.txt');writeFileSync(source,'req');
  const agyCalls=[];
  const faux=fauxProvider({provider:'openai-codex',api:'agy-claude-rev',tokensPerSecond:0});
  let writeResult;
  faux.setResponses([
    call('read_files',{paths:['a.ts']}),
    call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'set a=1'}),
    c=>{writeResult=lastResult(c);return finish('done');},
  ]);
  const models=createModels();models.setProvider(faux.provider);
  // Native claude is at 95% (over 80% reserve); agy is at 20% (plenty of room).
  const monitor=makeMonitor({openai:20,claude:95,agy:20});
  const reserve=new QuotaReserveGate(monitor),quotaChecks=[];
  const assertReserve=reserve.assert.bind(reserve);
  reserve.assert=async route=>{quotaChecks.push(route);return assertReserve(route);};
  const grant=(id,m)=>({id,expiresAt:Date.now()+60000,maxCalls:3,timeoutMs:60000,cwd:root,models:m});
  const main=await openMain({
    directory:join(dir,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'openai-codex',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[{id:'unit',description:'ok',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]},
    checkRunner:async()=>({state:'passed',exitCode:0,stdout:'',stderr:'',wallMs:0}),
    providerUsage:monitor,quotaReserve:reserve,
    reviewPolicy:{allPublications:true,order:['anthropic','openai','google']},
    // Intentionally list agy-claude-review BEFORE claude-review to verify native priority!
    agentRoutes:[
      {route:'agy-claude-review',kind:'agy',executable:process.execPath,stateDir:join(dir,'acr'),grant:grant('acr',{'claude-sonnet-5-5-high':'agy-claude'})},
      {route:'claude-review',kind:'claude',executable:process.execPath,prefixArgs:[fakeClaude],stateDir:join(dir,'cr'),grant:grant('cr',{'claude-sonnet-5-5':'claude'})},
    ],
    approveAgent:()=>true,
    executeAgy:async input=>{
      const model=input.args[input.args.indexOf('--model')+1];
      agyCalls.push(model);
      return {stopped:false,exitCode:0,stderr:'',stdout:agyStreamReply({model,cwd:input.cwd,text:'Looks solid.\n{"verdict":"approved","feedback":""}'})};
    },
  });
  t.after(async()=>{await main.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-agy-claude-rev-'));rmSync(dir,{recursive:true,force:true});});
  await main.run('r1','update a.ts');
  assert.equal(writeResult.review.state,'approved',JSON.stringify(writeResult));
  assert.deepEqual(writeResult.review.reviewer,{route:'agy-claude-review',model:'claude-sonnet-5-5-high',vendor:'anthropic'});
  assert.deepEqual(agyCalls,['claude-sonnet-5-5-high']);
  assert.deepEqual(quotaChecks.filter(r=>r==='claude'||r==='agy'||r==='agyThirdParty'),['claude','agyThirdParty']);
});

test('claude-discuss and agy-claude-discuss collapse into ONE anthropic seat: discussion needs another vendor, and ask_advisor seamlessly falls back to agy-claude-discuss',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-agy-claude-disc-'));const root=join(dir,'ws');mkdirSync(root);
  writeFileSync(join(root,'a.ts'),'export const a=0;\n');
  const source=join(dir,'source.txt');writeFileSync(source,'req');
  const grant=(id,m)=>({id,expiresAt:Date.now()+60000,maxCalls:3,timeoutMs:60000,cwd:root,models:m});
  const base=(routes,faux,monitor,executeAgy)=>({
    directory:join(dir,'m-'+Math.random().toString(36).slice(2)),workId:'work',
    models:(()=>{const m=createModels();m.setProvider(faux.provider);return m;})(),
    authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'openai-codex',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[{id:'unit',description:'ok',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]},
    providerUsage:monitor,quotaReserve:new QuotaReserveGate(monitor),
    conversationModes:()=>({privacy:false,discussion:true}),
    agentRoutes:routes,approveAgent:()=>true,executeAgy,
  });
  t.after(()=>rmSync(dir,{recursive:true,force:true}));

  // 1) Only claude-discuss + agy-claude-discuss => still only ONE vendor seat => start_discussion is NOT installed, while ask_advisor IS installed!
  let toolsSeen1=[];
  const faux1=fauxProvider({provider:'openai-codex',api:'disc-1',tokensPerSecond:0});
  faux1.setResponses([c=>{toolsSeen1=getCurrentTools(c.messages).map(x=>x.name);return finish('ok');}]);
  const monitor1=makeMonitor({openai:20,claude:95,agy:20});
  const main1=await openMain(base([
    {route:'claude-discuss',kind:'claude',executable:process.execPath,prefixArgs:[fakeClaude],stateDir:join(dir,'cd1'),grant:grant('cd1',{'claude-sonnet-5-5':'claude'})},
    {route:'agy-claude-discuss',kind:'agy',executable:process.execPath,stateDir:join(dir,'acd1'),grant:grant('acd1',{'claude-sonnet-5-5-high':'agy-claude'})},
  ],faux1,monitor1));
  try{
    await main1.run('chk1','check tools');
    assert.ok(!toolsSeen1.includes('start_discussion'),'two Anthropic routes must collapse to one seat');
    assert.ok(toolsSeen1.includes('ask_advisor'),'advisor is available for OpenAI Main via Anthropic seat');
  }finally{await main1.close();}

  // 2) With pi-discuss added, start_discussion IS installed, and ask_advisor tries native claude-discuss (hits 95% reserve)
  //    then falls back to agy-claude-discuss and records the actual model and tried entry!
  let adviceOut,toolsSeen2=[];
  const faux2=fauxProvider({provider:'openai-codex',api:'disc-2',tokensPerSecond:0});
  faux2.setResponses([
    c=>{toolsSeen2=getCurrentTools(c.messages).map(x=>x.name);return call('ask_advisor',{question:'Use SQLite WAL or rollback journal?',why:'concurrent readers'});},
    c=>{adviceOut=lastResult(c);return finish('Use WAL.');},
  ]);
  const agyModelsCalled=[];
  const main2=await openMain(base([
    {route:'agy-claude-discuss',kind:'agy',executable:process.execPath,stateDir:join(dir,'acd2'),grant:grant('acd2',{'claude-sonnet-5-5-high':'agy-claude','claude-opus-5-5-high':'agy-claude'})},
    {route:'claude-discuss',kind:'claude',executable:process.execPath,prefixArgs:[fakeClaude],stateDir:join(dir,'cd2'),grant:grant('cd2',{'claude-sonnet-5-5':'claude','claude-opus-5-5':'claude'})},
    {route:'pi-discuss',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'pd2'),grant:grant('pd2',{'openai-codex/gpt-6.2-sol:high':'openai'})},
  ],faux2,makeMonitor({openai:20,claude:95,agy:20}),async input=>{
    const model=input.args[input.args.indexOf('--model')+1];
    agyModelsCalled.push(model);
    return {stopped:false,exitCode:0,stderr:'',stdout:agyStreamReply({model,cwd:input.cwd,text:'Recommend WAL mode for concurrent reads.'})};
  }));
  try{
    await main2.run('adv1','SQLite mode?');
    assert.ok(toolsSeen2.includes('start_discussion'));
    assert.equal(adviceOut.vendor,'anthropic',JSON.stringify(adviceOut));
    assert.equal(adviceOut.model,'claude-sonnet-5-5-high');
    assert.match(adviceOut.answer,/Recommend WAL mode/);
    assert.equal(adviceOut.unavailable.length,1);
    assert.equal(adviceOut.unavailable[0].model,'claude-sonnet-5-5');
    assert.match(adviceOut.unavailable[0].reason,/quota-reserve/);
    assert.deepEqual(agyModelsCalled,['claude-sonnet-5-5-high']);
  }finally{await main2.close();}
});

test('collapsed discussants replay reuses completed agy-claude-discuss without double-sending native claude-discuss after quota recovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-agy-claude-replay-'));const root=join(dir,'ws');mkdirSync(root);
  writeFileSync(join(root,'a.ts'),'export const a=0;\n');
  const source=join(dir,'source.txt');writeFileSync(source,'req');
  const claudeOut=join(dir,'claude-prompts.jsonl');
  process.env.FAKE_CLAUDE_PROMPT_OUT=claudeOut;
  t.after(()=>{delete process.env.FAKE_CLAUDE_PROMPT_OUT;rmSync(dir,{recursive:true,force:true});});
  let claudeUsed=95;
  const monitor={
    view:()=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:Date.now(),clockRegressed:false,
      maxAgeMs:600000,refreshAllowedInMs:0,routes:Object.fromEntries([['openai',20],['claude',claudeUsed],['agy',20],['agyThirdParty',20]].map(([route,pct])=>
        [route,{state:'observed',stale:false,windows:[{id:'5h',usedPercent:pct},{id:'week',usedPercent:pct}]}]))}),
    viewForAdmission(route){const current=this.view();return {...current,routes:current.routes[route]?{[route]:current.routes[route]}:{}};},
    refresh:async()=>this.view(),
  };
  const agyModelsCalled=[];
  const expiresAt=Date.now()+60000;
  const grant=(id,m)=>({id,expiresAt,maxCalls:4,timeoutMs:60000,cwd:root,models:m});
  let view1,view2,reveal2;
  const faux=fauxProvider({provider:'openai-codex',api:'disc-replay',tokensPerSecond:0});
  faux.setResponses([
    call('start_discussion',{question:'WAL or rollback journal?',reason:'storage choice'}),
    c=>{
      view1=lastResult(c);
      // Simulate crash before discussion journal record was saved + native Claude quota recovering to 20%:
      const db=new DatabaseSync(join(dir,'main','main.sqlite'));
      db.exec("DELETE FROM state WHERE key LIKE 'discussion:%'");
      db.close();
      claudeUsed=20;
      return call('start_discussion',{question:'WAL or rollback journal?',reason:'storage choice'});
    },
    c=>{view2=lastResult(c);return call('finish_discussion',{discussionId:view2.discussionId,label:'A',reason:'clear rationale'});},
    c=>{reveal2=lastResult(c);return finish('done');},
  ]);
  const models=createModels();models.setProvider(faux.provider);
  const main=await openMain({
    directory:join(dir,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'openai-codex',model:'faux-1',expiresAt,maxCalls:12},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[{id:'unit',description:'ok',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]},
    providerUsage:monitor,quotaReserve:new QuotaReserveGate(monitor),
    conversationModes:()=>({privacy:false,discussion:true}),
    agentRoutes:[
      {route:'claude-discuss',kind:'claude',executable:process.execPath,prefixArgs:[fakeClaude],stateDir:join(dir,'cd'),grant:grant('cd',{'claude-sonnet-5-5':'claude'})},
      {route:'agy-claude-discuss',kind:'agy',executable:process.execPath,stateDir:join(dir,'acd'),grant:grant('acd',{'claude-sonnet-5-5-high':'agy-claude'})},
      {route:'agy-discuss',kind:'agy',executable:process.execPath,stateDir:join(dir,'gd'),grant:grant('gd',{'gemini-4-neon-high':'gemini'})},
    ],
    approveAgent:()=>true,
    executeAgy:async input=>{
      const model=input.args[input.args.indexOf('--model')+1];
      agyModelsCalled.push(model);
      return {stopped:false,exitCode:0,stderr:'',stdout:agyStreamReply({model,cwd:input.cwd,text:model+' answer.\nCONCLUSION: use WAL'})};
    },
  });
  try{
    await main.run('r1','WAL or rollback journal?');
    assert.equal(view1.answers.length,2);
    assert.equal(view2.answers.length,2);
    assert.equal(view2.discussionId,view1.discussionId);
    assert.deepEqual(view2.answers.map(a=>a.text).sort(),view1.answers.map(a=>a.text).sort());
    assert.deepEqual([...agyModelsCalled].sort(),['claude-sonnet-5-5-high','gemini-4-neon-high'],'replay must reuse both stored answers');
    assert.ok(reveal2.seats.some(s=>s.vendor==='anthropic'&&s.model==='claude-sonnet-5-5-high'));
  }finally{await main.close();}
  // Verify native claude-discuss was NEVER spawned even after quota recovered to 20% before replay.
  let claudeLog='';try{claudeLog=readFileSync(claudeOut,'utf8');}catch{/* file never created */}
  assert.equal(claudeLog,'','native claude-discuss must not be spawned on replay when agy-claude-discuss already completed');
});

const CLAUDE_AGY='claude-sonnet-5-5-high',GEMINI_AGY='gemini-4-neon-high';
const WITHHELD='[withheld: looks like a password or key]';
const askedModel=input=>input.args[input.args.indexOf('--model')+1];
const askedPrompt=input=>JSON.parse(JSON.parse(input.stdin).message.content.match(/^Request \(JSON array\):\n(.+)$/m)[1])[0].content;
const reviewBody=input=>JSON.parse(askedPrompt(input).split('\n\n')[1]);
const agyAnswer=(input,text)=>({stopped:false,exitCode:0,stderr:'',
  stdout:agyStreamReply({model:askedModel(input),cwd:input.cwd,text})});
const writeA=(content,extra={})=>call('write_files',{files:[{path:'a.ts',content}],...extra});

async function offlineMain(t,{responses,routes,executeAgy,privacy=false,terms=[],checks=[],before='export const a=0;\n',
  used={openai:20,claude:20,agy:20}}){
  const dir=mkdtempSync(join(tmpdir(),'mira-agy-safety-')),root=join(dir,'ws'),directory=join(dir,'main');
  mkdirSync(root);writeFileSync(join(root,'a.ts'),before);writeFileSync(join(root,'source.txt'),'Facts for the review.\n');
  const faux=fauxProvider({provider:'openai-codex',api:'agy-safety',tokensPerSecond:0});
  faux.setResponses(responses({dir,root,directory}));
  const models=createModels();models.setProvider(faux.provider);
  const monitor=makeMonitor(used),quotaReserve=new QuotaReserveGate(monitor);
  const reserve=quotaReserve.assert.bind(quotaReserve);
  quotaReserve.assert=async route=>{checks.push(route);return reserve(route);};
  const expiresAt=Date.now()+120000,modes={privacy,discussion:true};
  const main=await openMain({directory,workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'openai-codex',model:'faux-1',expiresAt,maxCalls:16},
    sources:[],workspace:{root,files:['a.ts','source.txt'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[{id:'unit',description:'ok',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]},
    checkRunner:async()=>({state:'passed',exitCode:0,stdout:'',stderr:'',wallMs:0}),
    providerUsage:monitor,quotaReserve,privacyRules:{terms},conversationModes:()=>modes,
    ...(routes.some(([route])=>route.endsWith('-review'))?{reviewPolicy:{allPublications:true,order:['anthropic','openai','google']}}:{}),
    agentRoutes:routes.map(([route,model])=>({route,kind:route.startsWith('agy-')?'agy':'claude',
      executable:process.execPath,stateDir:join(dir,route),...(route.startsWith('claude-')?{prefixArgs:[fakeClaude]}:{}),
      grant:{id:route,expiresAt,maxCalls:5,timeoutMs:5000,cwd:root,models:{[model]:route}}})),
    approveAgent:()=>true,executeAgy:input=>executeAgy(input,modes)});
  t.after(async()=>{await main.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-agy-safety-'));
    rmSync(dir,{recursive:true,force:true});});
  return {main,root,modes};
}

test('JSON-escaped custom privacy terms restore exactly; a masked review rejection survives fallback, restoration and replay',async t=>{
  const alice='Alice "Test"',detail=alice+'\nSecond line';
  const raw=JSON.stringify({person:alice});
  const finding=findPrivate(raw,{terms:[alice]});
  assert.equal(finding.length,1);
  assert.equal(raw.slice(finding[0].start,finding[0].end),String.raw`Alice \"Test\"`);
  const vault=new PrivacyVault({load:()=>[],save:()=>{}});
  const masked=vault.mask(raw,{terms:[alice]});
  assert.deepEqual(JSON.parse(vault.restore(masked.text).text),{person:alice});

  const packets=[],quotaChecks=[],attempts=[];
  const {main,root}=await offlineMain(t,{
    terms:[detail],privacy:true,checks:quotaChecks,routes:[['agy-claude-review',CLAUDE_AGY],['agy-review',GEMINI_AGY]],
    responses:({directory})=>[
      call('read_files',{paths:['a.ts']}),
      writeA('/* '+detail+' */\n'),
      c=>{
        attempts.push(lastResult(c));
        const db=new DatabaseSync(join(directory,'main.sqlite'));
        const deleted=db.prepare("DELETE FROM state WHERE key LIKE 'agent-publication-review:%:receipt:%'").run();
        db.close();assert.equal(deleted.changes,1,'simulate a completed worker with no Main receipt');
        return writeA('/* '+detail+' */\n');
      },
      c=>{attempts.push(lastResult(c));return finish('done');},
    ],
    executeAgy:async(input,modes)=>{
      packets.push(reviewBody(input));
      if(askedModel(input)===CLAUDE_AGY){
        modes.privacy=false;
        return {stopped:true,stopConfirmed:true,reason:'tool-event',exitCode:null,stderr:'',stdout:''};
      }
      const token=packets.at(-1).changes[0].after.match(/\[PRIVATE_\d+\]/)[0];
      return agyAnswer(input,'A line about '+token+'\n'+JSON.stringify({verdict:'changes-requested',feedback:'Fix '+token}));
    },
  });
  await main.run('r1','Check the supplied content');
  assert.deepEqual(packets[0],packets[1]);
  assert.doesNotMatch(JSON.stringify(packets),/Alice|Second line/);
  assert.equal(packets.length,2,'replay must reuse the fallback reviewer');
  assert.deepEqual(quotaChecks.filter(r=>r==='agy'||r==='agyThirdParty'),['agyThirdParty','agy'],'replay must finish before quota admission');
  assert.equal(attempts.length,2);
  for(const result of attempts){
    assert.equal(result.review.state,'changes-requested',JSON.stringify(result));
    assert.equal(result.review.feedback,'Fix '+detail);
    assert.deepEqual(result.written,[]);
  }
  assert.equal(readFileSync(join(root,'a.ts'),'utf8'),'export const a=0;\n');
});

test('review and advisor egress scrub credential lines with privacy off and keep the other text',async t=>{
  const credential='ghp_abcdefghijklmnopqrst',results=[],prompts=[];
  const after='// '+credential+'\nexport const a=1;\n';
  const {main,root}=await offlineMain(t,{
    before:'// '+credential+'\nexport const a=0;\n',
    routes:[['agy-claude-review',CLAUDE_AGY],['agy-claude-discuss',CLAUDE_AGY]],
    responses:({root})=>{
      writeFileSync(join(root,'source.txt'),'Source fact\n'+credential);
      return [
        call('read_files',{paths:['a.ts']}),
        writeA(after,{note:'Keep this note\n'+credential,sources:['source.txt']}),
        c=>{results.push(lastResult(c));return call('ask_advisor',{question:'Keep this question\n'+credential,why:'Compare options'});},
        c=>{results.push(lastResult(c));return finish('done');},
      ];
    },
    executeAgy:async input=>{
      prompts.push(askedPrompt(input));
      return agyAnswer(input,prompts.length===1?'{"verdict":"approved","feedback":""}':'Recommendation');
    },
  });
  await main.run('r1','Keep this task\n'+credential);
  assert.equal(results[0].review.state,'approved');
  assert.equal(results[1].answer,'Recommendation');
  assert.equal(readFileSync(join(root,'a.ts'),'utf8'),after);
  assert.equal(prompts.length,2);
  assert.ok(prompts.every(prompt=>!prompt.includes(credential)));
  const packet=JSON.parse(prompts[0].split('\n\n')[1]);
  assert.equal(packet.task.currentRequest,'Keep this task\n'+WITHHELD);
  assert.equal(packet.mainNote,'Keep this note\n'+WITHHELD);
  assert.equal(packet.sourceFiles[0].content,'Source fact\n'+WITHHELD);
  assert.equal(packet.changes[0].before,WITHHELD+'\nexport const a=0;\n');
  assert.equal(packet.changes[0].after,WITHHELD+'\nexport const a=1;\n');
  assert.ok(prompts[1].includes('Keep this question\n'+WITHHELD));
});

test('a fresh review retry observes privacy switched on after quota blocked the earlier chain',async t=>{
  const name='Alice "Test"',used={openai:20,agy:95},packets=[];
  const contents='/* '+name+' */\n';
  const f=await offlineMain(t,{
    used,terms:[name],routes:[['agy-claude-review',CLAUDE_AGY]],
    responses:()=>[
      call('read_files',{paths:['a.ts']}),
      writeA(contents),
      c=>{
        assert.match(lastResult(c).review.reason,/quota-reserve/);
        f.modes.privacy=true;used.agy=20;
        return writeA(contents);
      },
      c=>{assert.equal(lastResult(c).review.state,'approved');return finish('done');},
    ],
    executeAgy:async input=>{packets.push(reviewBody(input));return agyAnswer(input,'{"verdict":"approved","feedback":""}');},
  });
  await f.main.run('r1','Check the supplied content');
  assert.equal(packets.length,1);
  assert.match(packets[0].changes[0].after,/\[PRIVATE_\d+\]/);
  assert.doesNotMatch(packets[0].changes[0].after,/Alice/);
});

test('termination-unknown blocks a fresh fallback after the review pool was restored',async t=>{
  const models=[],results=[],contents='export const a=1;\n';
  const {main,root}=await offlineMain(t,{
    routes:[['agy-claude-review',CLAUDE_AGY],['agy-review',GEMINI_AGY]],
    responses:({directory})=>[
      call('read_files',{paths:['a.ts']}),
      writeA(contents),
      c=>{
        results.push(lastResult(c));
        const db=new DatabaseSync(join(directory,'agy.sqlite'));
        const row=db.prepare('SELECT id,state,result FROM agy_attempts WHERE model=?').get(CLAUDE_AGY);
        assert.equal(row.state,'completed');
        const result=JSON.parse(row.result);
        db.prepare("UPDATE agy_attempts SET state='reconciled-pool-restored',result=? WHERE id=?").run(JSON.stringify({
          ...result,state:'unconfirmed',reason:'quota-exhausted',localExecution:{...result.localExecution,state:'termination-unknown'},
        }),row.id);
        db.close();
        return writeA(contents);
      },
      c=>{results.push(lastResult(c));return finish('done');},
    ],
    executeAgy:async input=>{
      models.push(askedModel(input));
      return agyAnswer(input,'Review without a parsed verdict');
    },
  });
  await main.run('r1','Update a.ts');
  assert.deepEqual(models,[CLAUDE_AGY,GEMINI_AGY],'replay must not send to either reviewer');
  assert.equal(results.length,2);
  assert.match(results[0].review.reason,/review-verdict-unparsed/);
  assert.equal(results[1].review.reason,'earlier-review-outcome-unknown');
  assert.equal(readFileSync(join(root,'a.ts'),'utf8'),'export const a=0;\n');
});

test('a termination-unknown verdict stops the review chain before any fallback',async()=>{
  const blocked=await runReviewChain({drafters:new Set(['openai']),reviewers:[
    {family:'anthropic',route:'agy-claude-review',model:CLAUDE_AGY,
      run:async()=>({state:'unavailable',reason:'termination-unknown',stopChain:true})},
    {family:'google',route:'agy-review',model:GEMINI_AGY,run:async()=>assert.fail('review fell back while execution was unknown')},
  ]});
  assert.equal(blocked.reason,'termination-unknown');
  assert.equal(blocked.stopChain,true);
});

test('Round 2 keeps the Round 1 AGY route and model when the native route recovers',async t=>{
  const used={openai:20,claude:95,agy:20},models=[],quotaChecks=[];
  let reveal;
  const {main}=await offlineMain(t,{
    used,checks:quotaChecks,routes:[['claude-discuss','claude-sonnet-5-5'],['agy-claude-discuss',CLAUDE_AGY],['agy-discuss',GEMINI_AGY]],
    responses:()=>[
      call('start_discussion',{question:'How should we store these rows?',reason:'Compare storage options'}),
      c=>{
        const view=lastResult(c);assert.equal(view.answers.length,2);used.claude=20;
        return call('critique_discussion',{discussionId:view.discussionId,conflicts:['Whether to use WAL']});
      },
      c=>{
        const view=lastResult(c);assert.equal(view.answers.length,2);
        assert.ok(view.answers.every(a=>a.text.includes('Round 2')));
        return call('finish_discussion',{discussionId:view.discussionId,label:'P',reason:'Cites the tradeoff'});
      },
      c=>{reveal=lastResult(c);return finish('done');},
    ],
    executeAgy:async input=>{
      const prompt=askedPrompt(input),model=askedModel(input),critique=prompt.includes('Your earlier answer:');
      models.push([model,critique]);
      if(critique)assert.match(prompt,new RegExp('Your earlier answer:\\n'+model+' Round 1'));
      return agyAnswer(input,model+(critique?' Round 2.\nCHANGED: no':' Round 1'));
    },
  });
  await main.run('r1','Compare storage options');
  assert.deepEqual(models.map(([model,round])=>model+':'+round).sort(),
    [CLAUDE_AGY+':false',CLAUDE_AGY+':true',GEMINI_AGY+':false',GEMINI_AGY+':true'].sort());
  assert.equal(quotaChecks.filter(r=>r==='claude').length,1,'native quota is considered only in Round 1');
  assert.ok(reveal.seats.some(s=>s.vendor==='anthropic'&&s.model===CLAUDE_AGY));
});

test('ask_advisor discards a reply delivered after abort and scans every vendor before resending',async()=>{
  const controller=new AbortController(),abortReason=Error('owner stopped the request');
  const args={question:'What should we do?',why:'We need a deciding fact',key:'advice-1',now:1};
  const anthropic={family:'anthropic',route:'claude-discuss',model:'claude-native'};
  const openai={family:'openai',route:'pi-discuss',model:'codex'};
  await assert.rejects(askAdvisor({...args,signal:controller.signal,seats:[{...anthropic,ask:async()=>{
    controller.abort(abortReason);return {state:'answered',text:'late answer'};
  }}]}),error=>error===abortReason);
  const inspected=[];
  const seats=[anthropic,openai].map(seat=>({...seat,
    existing:async key=>{inspected.push(key);if(seat.family==='openai')return {state:'answered',text:'previous answer',model:'stored-codex'};},
    ask:async()=>assert.fail('replay dispatched a vendor')}));
  assert.deepEqual((await askAdvisor({...args,seats})).answer,{vendor:'openai',model:'stored-codex',text:'previous answer'});
  assert.deepEqual(inspected,['advice-1:anthropic','advice-1:openai']);
  seats[1].existing=async()=>({state:'unavailable',reason:'earlier-discussion-outcome-unknown',stopFallback:true});
  const blocked=await askAdvisor({...args,seats});
  assert.equal(blocked.answer,undefined);
  assert.deepEqual(blocked.tried,[{vendor:'openai',model:'codex',reason:'earlier-discussion-outcome-unknown'}]);
});

test('review chain discards an approval delivered after abort without trying a fallback',async()=>{
  const controller=new AbortController();
  const verdict=await runReviewChain({drafters:new Set(['openai']),signal:controller.signal,reviewers:[
    {family:'anthropic',route:'agy-claude-review',model:CLAUDE_AGY,run:async()=>{controller.abort();return {state:'approved'};}},
    {family:'google',route:'agy-review',model:GEMINI_AGY,run:async()=>assert.fail('review fell back after abort')},
  ]});
  assert.equal(verdict.state,'unavailable');
  assert.equal(verdict.reason,'review-aborted');
});

test('AGY parser refuses out-of-order or mismatched results and keeps cache-write usage',()=>{
  const config=agyReviewConfig(process.execPath,CLAUDE_AGY,{allowClaude:true});
  const input={model:CLAUDE_AGY,cwd:'review',text:'A reply',cacheWrite:7};
  const good=agyStreamReply(input);
  assert.equal(parseAgyCliMainOutput(config,good,[]).usage.cacheWrite,7);
  assert.throws(()=>parseAgyCliMainOutput(config,agyStreamReply({...input,resultModel:GEMINI_AGY}),[]),/model-mismatch/);
  assert.throws(()=>parseAgyCliMainOutput(config,good.trim().split('\n').reverse().join('\n'),[]),/not-sealed/);
});

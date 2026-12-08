// AGY-hosted Claude 5.5 support across model catalog expansion, review fallback, discussion/advisor single-seat
// fallback, drafting family attribution, and model selection cards.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentTools} from '@earendil-works/pi-ai';
import {expandGrantModels,agyCatalog} from '../src/runtime/delegation/model-families.ts';
import {agyReviewConfig} from '../src/runtime/delegation/review-sessions.ts';
import {assertAgentModels,agentQuotaRoute} from '../src/runtime/delegation/agent-workers.ts';
import {loadModelSelectionGuide} from '../src/runtime/main/model-selection.ts';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';
import {openMain} from '../src/runtime/main/main.ts';
import {QuotaReserveGate} from '../src/runtime/usage/quota-reserve.ts';

const fakeClaude=fileURLToPath(new URL('./fixtures/fake-claude-cli.mjs',import.meta.url));
const fakePi=fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url));
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const lastText=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
const lastResult=c=>JSON.parse(lastText(c));
const finish=message=>fauxAssistantMessage(message);

function agyStreamReply({model,cwd,text}){
  return [
    JSON.stringify({event:'init',init:{model,permission_mode:'request-review',cwd}}),
    JSON.stringify({event:'step_update',step_update:{step_type:'agent_response'}}),
    JSON.stringify({event:'result',result:{status:'SUCCESS',num_turns:1,response:JSON.stringify({text}),
      usage:{input_tokens:20,output_tokens:10,thinking_tokens:0,cache_read_tokens:0,total_tokens:30}}}),
  ].join('\n')+'\n';
}

function makeMonitor(used){
  const view=()=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:Date.now(),clockRegressed:false,
    maxAgeMs:600000,refreshAllowedInMs:0,routes:Object.fromEntries(Object.entries(used).map(([route,pct])=>
      [route,{state:'observed',stale:false,windows:[{id:'5h',usedPercent:pct},{id:'week',usedPercent:pct}]}]))});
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
  assert.equal(agentQuotaRoute('agy','claude-opus-5-5-high'),'agy');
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

test('review chain tries native claude-review first even if agy-claude-review is listed first, and falls back to agy-claude-review when native hits reserve',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-agy-claude-rev-'));const root=join(dir,'ws');mkdirSync(root);
  writeFileSync(join(root,'a.ts'),'export const a=0;\n');
  const source=join(dir,'source.txt');writeFileSync(source,'req');
  const agyCalls=[];
  const faux=fauxProvider({provider:'openai-codex',api:'agy-claude-rev',tokensPerSecond:Infinity});
  let writeResult;
  faux.setResponses([
    call('read_files',{paths:['a.ts']}),
    call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'set a=1'}),
    c=>{writeResult=lastResult(c);return finish('done');},
  ]);
  const models=createModels();models.setProvider(faux.provider);
  // Native claude is at 95% (over 80% reserve); agy is at 20% (plenty of room).
  const monitor=makeMonitor({openai:20,claude:95,agy:20});
  const grant=(id,m)=>({id,expiresAt:Date.now()+60000,maxCalls:3,timeoutMs:60000,cwd:root,models:m});
  const main=await openMain({
    directory:join(dir,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'openai-codex',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[{id:'unit',description:'ok',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]},
    providerUsage:monitor,quotaReserve:new QuotaReserveGate(monitor),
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
  const faux1=fauxProvider({provider:'openai-codex',api:'disc-1',tokensPerSecond:Infinity});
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
  const faux2=fauxProvider({provider:'openai-codex',api:'disc-2',tokensPerSecond:Infinity});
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
      maxAgeMs:600000,refreshAllowedInMs:0,routes:Object.fromEntries([['openai',20],['claude',claudeUsed],['agy',20]].map(([route,pct])=>
        [route,{state:'observed',stale:false,windows:[{id:'5h',usedPercent:pct},{id:'week',usedPercent:pct}]}]))}),
    viewForAdmission(route){const current=this.view();return {...current,routes:current.routes[route]?{[route]:current.routes[route]}:{}};},
    refresh:async()=>this.view(),
  };
  const agyModelsCalled=[];
  const expiresAt=Date.now()+60000;
  const grant=(id,m)=>({id,expiresAt,maxCalls:4,timeoutMs:60000,cwd:root,models:m});
  const {DatabaseSync}=await import('node:sqlite');
  let view1,view2,reveal2;
  const faux=fauxProvider({provider:'openai-codex',api:'disc-replay',tokensPerSecond:Infinity});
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
      {route:'pi-discuss',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'pd'),grant:grant('pd',{'openai-codex/gpt-6.2-sol:high':'openai'})},
    ],
    approveAgent:()=>true,
    executeAgy:async input=>{
      const model=input.args[input.args.indexOf('--model')+1];
      agyModelsCalled.push(model);
      return {stopped:false,exitCode:0,stderr:'',stdout:agyStreamReply({model,cwd:input.cwd,text:'AGY Claude answer.\nCONCLUSION: use WAL'})};
    },
  });
  try{
    await main.run('r1','WAL or rollback journal?');
    assert.equal(view1.answers.length,2);
    assert.equal(view2.answers.length,2);
    assert.equal(agyModelsCalled.length,1,'replay must reuse stored agy-claude-discuss result without re-running');
    assert.ok(reveal2.seats.some(s=>s.vendor==='anthropic'&&s.model==='claude-sonnet-5-5-high'));
  }finally{await main.close();}
  // Verify native claude-discuss was NEVER spawned even after quota recovered to 20% before replay.
  let claudeLog='';try{claudeLog=readFileSync(claudeOut,'utf8');}catch{/* file never created */}
  assert.equal(claudeLog,'','native claude-discuss must not be spawned on replay when agy-claude-discuss already completed');
});


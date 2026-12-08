import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expandGrantModels,expandHostModels,openaiCatalog,agyCatalog} from '../src/runtime/delegation/model-families.ts';
import {assertAgentModels} from '../src/runtime/delegation/agent-workers.ts';

// Known answers: hand-written catalogs where the right expansion is obvious.
const lists={
  openai:{'gpt-6.2-sol':['low','medium','high','xhigh','max'],'gpt-6.10-sol':['low','high'],'gpt-6-astra':['low','xhigh'],'gpt-6-luna':['low','medium']},
  agy:['gemini-4-neon-low','gemini-4-neon-xhigh','gemini-5-neon-low','gemini-5-neon-high','gemini-4-hydrogen-medium','gemini-pro-orchestrator-neon'],
};

test('a family key becomes the newest listed version, numerically (6.10 > 6.2, 5 > 4)',()=>{
  assert.deepEqual(expandGrantModels('pi',{'openai-codex/sol@latest:high':'openai'},lists).models,{'openai-codex/gpt-6.10-sol:high':'openai'});
  assert.deepEqual(expandGrantModels('agy',{'gemini-neon@latest-high':'gemini'},lists).models,{'gemini-5-neon-high':'gemini'});
});
test('without an effort, every effort the newest model offers is granted; the orchestrator entry is not Neon',()=>{
  assert.deepEqual(Object.keys(expandGrantModels('pi',{'openai-codex/luna@latest':'openai'},lists).models),
    ['openai-codex/gpt-6-luna:low','openai-codex/gpt-6-luna:medium']);
  assert.deepEqual(Object.keys(expandGrantModels('agy',{'gemini-neon@latest':'gemini'},lists).models),['gemini-5-neon-low','gemini-5-neon-high']);
});
test('an effort the model lacks falls to the closest lower one it offers',()=>{
  assert.deepEqual(expandGrantModels('agy',{'gemini-neon@latest-xhigh':'gemini'},lists).models,{'gemini-5-neon-high':'gemini'});
  assert.deepEqual(expandGrantModels('pi',{'openai-codex/astra@latest:high':'openai'},lists).models,{'openai-codex/gpt-6-astra:low':'openai'});
});
test('retired exact models are dropped, listed ones and other providers stay',()=>{
  const r=expandGrantModels('pi',{'openai-codex/gpt-6.1-sol:high':'openai','openai-codex/gpt-6-astra:xhigh':'openai','anthropic/claude-opus-5-5:high':'claude'},lists);
  assert.deepEqual(r.models,{'openai-codex/gpt-6-astra:xhigh':'openai','anthropic/claude-opus-5-5:high':'claude'});
  assert.match(r.notes.join('\n'),/gpt-6\.1-sol:high: model no longer listed/);
  assert.deepEqual(expandGrantModels('agy',{'gemini-3.8-flash-high':'gemini','gemini-4-hydrogen-medium':'gemini'},lists).models,{'gemini-4-hydrogen-medium':'gemini'});
});
test('a family nobody lists, or an unreadable catalog, never invents a model',()=>{
  assert.deepEqual(expandGrantModels('pi',{'openai-codex/terra@latest':'openai'},lists).models,{});
  const offline={openai:null,agy:null};
  assert.deepEqual(expandGrantModels('agy',{'gemini-neon@latest':'gemini','gemini-4-neon-low':'gemini'},offline).models,{'gemini-4-neon-low':'gemini'});
  assert.deepEqual(expandGrantModels('pi',{'openai-codex/sol@latest':'openai','openai-codex/gpt-6.1-sol:high':'openai'},offline).models,{'openai-codex/gpt-6.1-sol:high':'openai'});
});
test('expanded grants still pass the route model policy',()=>{
  for(const [kind,route,models] of [['pi','pi-agent',{'openai-codex/sol@latest':'openai'}],['agy','agy-review',{'gemini-neon@latest-xhigh':'gemini'}]]){
    const grant={cwd:'C:/src',models:expandGrantModels(kind,models,lists).models,...(route==='pi-agent'?{candidateWorkspace:{root:'C:/cand'}}:{})};
    assertAgentModels({route,kind,executable:'C:/bin/x.exe',stateDir:'C:/state',grant});
  }
});
test('host expansion: a route left empty is turned off, the others keep working, the worker keeps exact entries',async()=>{
  const config={workerGrant:{models:{'gemini-hydrogen@latest-medium':'gemini','gemini-3.8-flash-high':'gemini'}},
    agentRoutes:[{route:'pi-review',grant:{models:{'openai-codex/sol@latest:high':'openai'}}},
      {route:'pi-discuss',grant:{models:{'openai-codex/gpt-6.1-sol:xhigh':'openai'}}},
      {route:'claude-review',grant:{models:{'claude-opus-5-5:xhigh':'claude'}}}]};
  const notes=await expandHostModels(config,{agyCacheFile:'unused',lists});
  assert.deepEqual(config.workerGrant.models,{'gemini-4-hydrogen-medium':'gemini'});
  assert.deepEqual(config.agentRoutes.map(r=>r.route),['pi-review','claude-review']);
  assert.deepEqual(config.agentRoutes[0].grant.models,{'openai-codex/gpt-6.10-sol:high':'openai'});
  assert.match(notes.join('\n'),/pi-discuss: no listed model left; route turned off/);
});
test('the installed pi-ai catalog lists the current OpenAI families with real efforts',()=>{
  const c=openaiCatalog();
  const sol=expandGrantModels('pi',{'openai-codex/sol@latest:high':'openai'},{openai:c,agy:null}).models;
  assert.equal(Object.keys(sol).length,1);
  assert.match(Object.keys(sol)[0],/^openai-codex\/gpt-\d+(\.\d+)*-sol:high$/);
  assert.ok(Object.values(c).every(e=>e.length&&!e.includes('off')&&!e.includes('minimal')));
});
test('a model Pi learned after this package shipped is used, with the efforts its store entry allows',()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-store-'));
  try{
    const store=join(dir,'models-store.json');
    writeFileSync(store,JSON.stringify({'openai-codex':{models:[{id:'gpt-9.1-sol',provider:'openai-codex',reasoning:true,thinkingLevelMap:{off:null,xhigh:'xhigh'}}]}}));
    const c=openaiCatalog(store);
    assert.deepEqual(c['gpt-9.1-sol'],['low','medium','high','xhigh']);
    assert.deepEqual(expandGrantModels('pi',{'openai-codex/sol@latest:max':'openai'},{openai:c,agy:null}).models,{'openai-codex/gpt-9.1-sol:xhigh':'openai'});
    assert.ok(Object.keys(openaiCatalog(join(dir,'missing.json'))).length>0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('agy catalog: a cached list is used at once; a missing agy with no cache reports unavailable',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-families-'));
  try{
    const cache=join(dir,'agy-models.json');
    const none=await agyCatalog(join(dir,'no-agy.exe'),cache,2000);
    assert.equal(none.ids,null);assert.match(none.note,/unavailable/);assert.equal(existsSync(cache),false);
    writeFileSync(cache,JSON.stringify({at:new Date().toISOString(),ids:['gemini-4-neon-low']}));
    assert.deepEqual((await agyCatalog(join(dir,'no-agy.exe'),cache,2000)).ids,['gemini-4-neon-low']);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

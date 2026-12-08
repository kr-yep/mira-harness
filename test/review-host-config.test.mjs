import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-review-host-')),path=join(root,'host.json');
  mkdirSync(join(root,'project'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={directory:'state',workId:'example',piCli:'missing-cli.js',sources:[{id:'one',path:'source.md'}],
    grant:{id:'bounded',provider:'openai-codex',model:'gpt-6-sol',maxCalls:1,expiresAt:Date.now()+60000},
    workspace:{root:'project',checks:[{id:'check',executable:'check.cmd'}]},recoveryFile:'recovery.json',workerDataScope:'official-task-context'};
  return {root,path,config,save(value=config){writeFileSync(path,JSON.stringify(value));}};
}
const grant=models=>({id:'review',expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:60000,cwd:'project',models});
const agy=(over={})=>({route:'agy-review',executable:process.execPath,stateDir:'agy-state',grant:grant({'gemini-4-neon-xhigh':'gemini'}),...over});
const local=(over={})=>({route:'local-review',executable:process.execPath,stateDir:'local-state',grant:grant({'qwen3-32b':'local'}),
  endpoint:{baseUrl:'http://127.0.0.1:8000/v1',apiKeyFile:'qwen.key'},...over});
const pi=(route,i)=>({route,executable:process.execPath,prefixArgs:['fake.js'],stateDir:'state-'+i,
  grant:{...grant({'openai-codex/gpt-6.1-sol:medium':'openai'}),...(route.endsWith('agent')?{candidateWorkspace:{root:'candidate-'+i}}:{})}});
const claude=(route,i)=>({route,executable:process.execPath,stateDir:'state-'+i,
  grant:{...grant({'claude-opus-5-5':'claude'}),...(route.endsWith('agent')?{candidateWorkspace:{root:'candidate-'+i}}:{})}});
const load=(f,routes,extra={})=>{f.config.agentRoutes=routes;Object.assign(f.config,extra);f.save();return loadMainHost(f.path);};

test('agy-review and local-review are accepted with kinds agy and local',async t=>{
  const f=fixture(t);const host=await load(f,[agy(),local()]);
  const routes=host.options.agentRoutes;
  assert.deepEqual(routes.map(r=>[r.route,r.kind]),[['agy-review','agy'],['local-review','local']]);
  assert.equal(routes[1].endpoint.baseUrl,'http://127.0.0.1:8000/v1');
  assert.equal(routes[1].endpoint.apiKeyFile,resolve(f.root,'qwen.key'));
  assert.equal(routes[0].endpoint,undefined);
  assert.equal(routes[0].grant.candidateWorkspace,undefined);
});
test('route kind must match the route name',async t=>{
  const f=fixture(t);
  await assert.rejects(load(f,[agy({kind:'claude'})]),/agent-route-kind-mismatch/);
  await assert.rejects(load(f,[local({kind:'agy'})]),/agent-route-kind-mismatch/);
  assert.equal((await load(f,[agy({kind:'agy'})])).options.agentRoutes[0].kind,'agy');
});
test('local-review endpoint is required, forbidden elsewhere, and loopback http only',async t=>{
  const f=fixture(t);
  const noEndpoint=local();delete noEndpoint.endpoint;
  await assert.rejects(load(f,[noEndpoint]),/local-review-endpoint-required/);
  await assert.rejects(load(f,[agy({endpoint:{baseUrl:'http://127.0.0.1:1/v1',apiKeyFile:'k'}})]),/agent-route-endpoint-not-allowed/);
  await assert.rejects(load(f,[{...pi('pi-review',1),endpoint:{baseUrl:'http://127.0.0.1:1/v1',apiKeyFile:'k'}}]),/agent-route-endpoint-not-allowed/);
  for(const baseUrl of ['http://example.com/v1','https://127.0.0.1:8000/v1','http://10.0.0.2:8000','not a url','http://127.0.0.1.evil.com/v1','ftp://localhost/',
    'http://localhost:8000/v1','http://127.0.0.1/v1','http://127.0.0.1:8000'])
    await assert.rejects(load(f,[local({endpoint:{baseUrl,apiKeyFile:'k'}})]),/invalid-local-review-endpoint/,baseUrl);
  for(const endpoint of [{baseUrl:'http://127.0.0.1:1'},{apiKeyFile:'k'},{baseUrl:'http://127.0.0.1:1',apiKeyFile:'k',extra:1},{baseUrl:1,apiKeyFile:'k'},[],'x',null])
    await assert.rejects(load(f,[local({endpoint})]),/invalid-local-review-endpoint|local-review-endpoint-required/);
  for(const baseUrl of ['http://127.0.0.1:8000/v1','http://[::1]:8000/v1'])
    assert.equal((await load(f,[local({endpoint:{baseUrl,apiKeyFile:'k'}})])).options.agentRoutes[0].endpoint.baseUrl,baseUrl);
});
test('state directory of a review route must stay outside the workspace',async t=>{
  const f=fixture(t);
  await assert.rejects(load(f,[agy({stateDir:'project/state'})]),/agent-state-must-be-outside-workspace/);
  await assert.rejects(load(f,[local({stateDir:'project/state'})]),/agent-state-must-be-outside-workspace/);
});
test('the local reviewer key file must stay outside the workspace (workspace files reach reviewers and the web)',async t=>{
  const f=fixture(t);
  await assert.rejects(load(f,[local({endpoint:{baseUrl:'http://127.0.0.1:8000/v1',apiKeyFile:'project/qwen.key'}})]),/local-review-key-must-be-outside-workspace/);
  await assert.rejects(load(f,[local({endpoint:{baseUrl:'http://127.0.0.1:8000/v1',apiKeyFile:'project/keys/qwen.key'}})]),/local-review-key-must-be-outside-workspace/);
});
test('one route per route name is accepted (eleven) and a twelfth is rejected',async t=>{
  const f=fixture(t);
  const agyClaude=(route,stateDir)=>({route,executable:process.execPath,stateDir,grant:grant({'claude-sonnet-5-5-high':'agy-claude'})});
  const all=[pi('pi-agent',1),claude('claude-agent',2),pi('pi-review',3),claude('claude-review',4),agy(),
    agyClaude('agy-claude-review','agy-claude-review-state'),local(),
    pi('pi-discuss',5),claude('claude-discuss',6),agy({route:'agy-discuss',stateDir:'agy-discuss-state'}),
    agyClaude('agy-claude-discuss','agy-claude-discuss-state')];
  assert.equal((await load(f,all)).options.agentRoutes.length,11);
  await assert.rejects(load(f,[...all,agy()]),/invalid-agent-routes/);
  await assert.rejects(load(f,[agy(),agy()]),/invalid-agent-route-name/);
  await assert.rejects(load(f,[{...agy(),route:'gemini-review'}]),/invalid-agent-route-name/);
});
test('reviewPolicy is validated, defaulted and passed to Main options',async t=>{
  const f=fixture(t);
  const withPolicy=await load(f,[agy()],{reviewPolicy:{allPublications:true,order:['google','anthropic']}});
  assert.deepEqual(withPolicy.options.reviewPolicy,{allPublications:true,order:['google','anthropic']});
  const dflt=await load(f,[agy()],{reviewPolicy:{allPublications:false}});
  assert.deepEqual(dflt.options.reviewPolicy,{allPublications:false,order:['anthropic','openai','google']});
  delete f.config.reviewPolicy;f.save();
  assert.equal((await loadMainHost(f.path)).options.reviewPolicy,undefined);
  for(const bad of [{order:['google']},{allPublications:'yes'},{allPublications:true,order:[]},{allPublications:true,order:['google','google']},
    {allPublications:true,order:['mistral']},{allPublications:true,order:'google'},{allPublications:true,extra:1},[],null,true])
    await assert.rejects(load(f,[agy()],{reviewPolicy:bad}),/invalid-review-policy/,JSON.stringify(bad));
});
test('an agy-review route without a worker grant still observes the Antigravity quota',async t=>{
  // Real run 2026-11-20: a host with agy-review but no workerGrant skipped Gemini as quota-unconfigured.
  const f=fixture(t);
  const withAgy=await load(f,[agy()]);
  try{assert.ok(withAgy.options.providerUsage.displayRoutes.some(r=>r.key==='agy'));}finally{await withAgy.options.providerUsage.close?.();}
  const without=await load(f,[local()]);
  try{assert.ok(!(without.options.providerUsage?.displayRoutes??[]).some(r=>r.key==='agy'));}finally{await without.options.providerUsage?.close?.();}
});
test('reviewPolicy requires agentRoutes',async t=>{
  const f=fixture(t);delete f.config.agentRoutes;f.config.reviewPolicy={allPublications:true};f.save();
  await assert.rejects(loadMainHost(f.path),/review-policy-requires-agent-routes/);
});
test('discussion routes load as one-shot routes without a candidate workspace; privacyMode terms are validated',async t=>{
  const f=fixture(t);
  const host=await load(f,[{...pi('pi-discuss',1)},{...claude('claude-discuss',2)},agy({route:'agy-discuss'})],{privacyMode:{terms:['Zephyrine']}});
  assert.deepEqual(host.options.agentRoutes.map(r=>[r.route,r.kind]),[['pi-discuss','pi'],['claude-discuss','claude'],['agy-discuss','agy']]);
  assert.ok(host.options.agentRoutes.every(r=>r.grant.candidateWorkspace===undefined));
  assert.deepEqual(host.options.privacyRules,{terms:['Zephyrine']});
  const one=[pi('pi-discuss',1)];
  await assert.rejects(load(f,one,{privacyMode:{terms:['']}}),/privacy/);
  await assert.rejects(load(f,one,{privacyMode:{terms:['x'],extra:true}}),/privacy/);
  delete f.config.privacyMode;assert.equal((await load(f,one)).options.privacyRules,undefined);
});

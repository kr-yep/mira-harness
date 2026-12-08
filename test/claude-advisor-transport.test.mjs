import test from 'node:test';
import assert from 'node:assert/strict';
import {CLAUDE_ADVISOR_MODEL as model,parseClaudeAdvisorResult} from '../scripts/claude-advisor-result.mjs';
import {claudeAdvisorArguments,claudeAdvisorEnvironment,claudeAdvisorExecutable,claudeAdvisorConnection} from '../scripts/claude-advisor-transport.mjs';

const response=()=>({type:'result',subtype:'success',is_error:false,result:'bounded advice',num_turns:1,
  session_id:'00000000-0000-4000-8000-000000000001',modelUsage:{[model]:{}},permission_denials:[],
  usage:{input_tokens:4,output_tokens:3,cache_read_input_tokens:2,cache_creation_input_tokens:1},total_cost_usd:999});
const input=()=>({model,thinking:'xhigh',prompt:'frozen source',timeoutMs:1000});

test('native response requires the exact model and complete single-turn receipt; dollar metadata is not cash',()=>{
  const r=parseClaudeAdvisorResult(JSON.stringify(response()));
  assert.equal(r.state,'completed');assert.equal(r.reportedModel,model);
  assert.deepEqual(r.usage,{input:4,output:3,cacheRead:2,cacheWrite:1,totalTokens:10});
  assert.equal(r.actualCostUsd,undefined);assert.equal(r.stdout,'');assert.equal(r.stderr,'');
});
test('post-send malformed, wrong model, failed envelopes, denials and invalid usage stay unknown without leaking errors',()=>{
  const mutations=[r=>r.modelUsage={'claude-sonnet-5-5':{}},r=>r.modelUsage={},r=>r.modelUsage.extra={},
    r=>r.model='other',r=>r.is_error=true,r=>r.subtype='error_max_turns',r=>r.num_turns=2,
    r=>r.permission_denials=[{tool:'Bash'}],r=>r.permission_denials={},r=>r.result='  ',
    r=>r.session_id='not-a-session',r=>delete r.usage,r=>r.usage.input_tokens='4',r=>r.usage.output_tokens=0,
    r=>r.usage.cache_read_input_tokens=-1,r=>r.usage.input_tokens=Number.MAX_SAFE_INTEGER];
  for(const change of mutations){const raw=response();raw.result='SECRET';change(raw);
    const result=parseClaudeAdvisorResult(JSON.stringify(raw));assert.equal(result.state,'unconfirmed');
    assert.ok(!JSON.stringify(result).includes('SECRET'));}
  for(const raw of ['{','null','[]','1',JSON.stringify(response())+'\nextra','x'.repeat(2*1024*1024+1)])
    assert.equal(parseClaudeAdvisorResult(raw).state,'unconfirmed');
  assert.equal(parseClaudeAdvisorResult(JSON.stringify(response()),{exitCode:1}).state,'unconfirmed');
});
test('native arguments remove tools/MCP and preserve subscription auth rather than bare/API mode',()=>{
  const args=claudeAdvisorArguments();
  assert.equal(args[args.indexOf('--tools')+1],'');assert.equal(args[args.indexOf('--model')+1],model);
  assert.equal(args[args.indexOf('--effort')+1],'xhigh');assert.equal(args[args.indexOf('--max-turns')+1],'1');
  assert.ok(args.includes('--safe-mode')&&args.includes('--restricted')&&args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--bare')&&!args.includes('--dangerously-skip-permissions')&&!args.includes('--fallback-model'));
  const env=claudeAdvisorEnvironment({PATH:'native-path',USERPROFILE:'owner',CLAUDE_CONFIG_DIR:'owner-config',
    ANTHROPIC_API_KEY:'SECRET',ANTHROPIC_BASE_URL:'paid',CLAUDE_CODE_OAUTH_TOKEN:'SECRET',
    CLAUDE_CODE_USE_BEDROCK:'1',CLAUDE_CODE_SIMPLE:'1',OPENAI_API_KEY:'SECRET',OTHER_TOKEN:'SECRET'});
  assert.deepEqual(env,{PATH:'native-path',USERPROFILE:'owner',CLAUDE_CONFIG_DIR:'owner-config'});
  for(const file of ['claude.cmd','C:/claude.cmd','C:/claude.bat','C:/claude.ps1'])assert.throws(()=>claudeAdvisorExecutable(file),/native-claude-cli-required/);
});
test('preflight only accepts native first-party subscription; readiness discloses no identity or credentials',async()=>{
  for(const auth of [{loggedIn:false},{loggedIn:true,authMethod:'api_key',apiProvider:'firstParty'},
    {loggedIn:true,authMethod:'claude.ai',apiProvider:'bedrock'}]){
    let sends=0;
    const c=claudeAdvisorConnection(process.execPath,{execute:async args=>{
      assert.equal(args[0],'auth');sends++;return {exitCode:0,stdout:JSON.stringify({...auth,email:'SECRET'})};}});
    const status=await c.readiness();assert.equal(status.ready,false);assert.ok(!JSON.stringify(status).includes('SECRET'));
    assert.equal((await c.run(input())).state,'not-started');assert.equal(sends,2);
  }
});
test('exact frozen input is rechecked after auth and before sending; send timeout never becomes a retry',async()=>{
  let sends=0,checks=0;
  const execute=async(args,options)=>{
    if(args[0]==='auth')return {exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'})};
    sends++;assert.equal(options.input,'frozen source');throw Error('SECRET transport error');
  };
  const rejected=claudeAdvisorConnection(process.execPath,{execute,beforeSend:()=>{checks++;throw Error('changed');}});
  assert.equal((await rejected.run(input())).state,'not-started');assert.equal(checks,1);assert.equal(sends,0);
  const c=claudeAdvisorConnection(process.execPath,{execute});
  const result=await c.run(input());assert.equal(result.state,'unconfirmed');assert.equal(sends,1);
  assert.ok(!JSON.stringify(result).includes('SECRET'));
});

for(const selected of ['claude-sonnet-5-5','claude-haiku-5-5','claude-fable-5-1','claude-fable-5-2']){
  test(`exact ${selected} identity is checked independently of reply text`,()=>{
    const raw=response();raw.modelUsage={[selected]:{}};
    const good=parseClaudeAdvisorResult(JSON.stringify(raw),{expectedModel:selected});assert.equal(good.state,'completed');assert.equal(good.reportedModel,selected);
    assert.equal(parseClaudeAdvisorResult(JSON.stringify(raw)).state,'unconfirmed');
    raw.modelUsage={[model]:{}};raw.result=`I am ${selected}`;
    assert.equal(parseClaudeAdvisorResult(JSON.stringify(raw),{expectedModel:selected}).state,'unconfirmed');
    raw.modelUsage={[selected]:{}};raw.model=model;
    assert.equal(parseClaudeAdvisorResult(JSON.stringify(raw),{expectedModel:selected}).state,'unconfirmed');
  });
}
for(const [selected,effort] of [['claude-sonnet-5-5','high'],['claude-haiku-5-5','medium'],['claude-fable-5-2','high']]){
  test(`transport sends the pinned ${selected}/${effort} without fallback`,async()=>{
    let calls=0;
    const c=claudeAdvisorConnection(process.execPath,{model:selected,thinking:effort,execute:async args=>{
      if(args[0]==='auth')return {exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'})};
      calls++;assert.equal(args[args.indexOf('--model')+1],selected);assert.equal(args[args.indexOf('--effort')+1],effort);assert.ok(!args.includes('--fallback-model'));
      const raw=response();raw.modelUsage={[selected]:{}};return {exitCode:0,stdout:JSON.stringify(raw)};
    }});
    assert.equal((await c.run({...input(),model:selected,thinking:effort})).state,'completed');assert.equal(calls,1);
    assert.equal((await c.run({...input(),model:selected,thinking:'xhigh'})).state,'not-started');assert.equal(calls,1);
  });
}
test('Fable transport hold is enforced before readiness, while its exact arguments remain buildable',async()=>{
  const args=claudeAdvisorArguments('claude-fable-5-1','high');assert.equal(args[args.indexOf('--model')+1],'claude-fable-5-1');
  let calls=0;const c=claudeAdvisorConnection(process.execPath,{model:'claude-fable-5-1',thinking:'high',execute:async()=>{calls++;throw Error('must not run');}});
  const result=await c.run({...input(),model:'claude-fable-5-1',thinking:'high'});
  assert.equal(result.state,'not-started');assert.equal(result.reason,'advisor-cli-model-held');assert.equal(calls,0);
  assert.throws(()=>claudeAdvisorArguments('sonnet','high'),/invalid-advisor-model/);
});

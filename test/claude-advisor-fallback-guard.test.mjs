import test from 'node:test';
import assert from 'node:assert/strict';
import {claudeAdvisorArguments,claudeAdvisorConnection} from '../scripts/claude-advisor-transport.mjs';
import {parseClaudeAdvisorResult} from '../scripts/claude-advisor-result.mjs';
import {advisorCommand} from '../scripts/advisor.mjs';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const model='claude-opus-5-5';
const raw=()=>({type:'result',subtype:'success',is_error:false,result:'PRIVATE RESPONSE',num_turns:1,
  session_id:'00000000-0000-4000-8000-000000000001',modelUsage:{[model]:{}},permission_denials:[],
  usage:{input_tokens:4,output_tokens:6262,cache_read_input_tokens:2217,cache_creation_input_tokens:38767}});

for(const [selected,effort] of [[model,'xhigh'],['claude-sonnet-5-5','high'],['claude-haiku-5-5','medium']]) {
  test(`call-local settings refuse classifier fallback for ${selected}; no global/auth change`,()=>{
    const args=claudeAdvisorArguments(selected,effort);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]),{
      switchModelsOnFlag:false,availableModels:[selected],fallbackModel:[]});
    assert.ok(args.includes('--safe-mode') && args.includes('--restricted'));
    assert.ok(!args.includes('--bare') && !args.includes('--fallback-model'));
    assert.equal(args[args.indexOf('--max-turns')+1],'1');
  });
}
test('observed GPU receipt shape preserves model-switch, turn and safety findings together',()=>{
  const r=raw();r.num_turns=2;r.safety_stops=2;r.modelUsage['claude-opus-4-8']={};
  const parsed=parseClaudeAdvisorResult(JSON.stringify(r));
  assert.equal(parsed.state,'unconfirmed');assert.equal(parsed.reason,'turn_limit');
  assert.deepEqual(parsed.reportedModels,[model,'claude-opus-4-8']);
  assert.deepEqual(parsed.validationIssues,['turn_limit','invalid_model','safety_stop']);
  assert.equal(parsed.safetyStops,2);assert.equal(parsed.usage.output,6262);
  assert.ok(!JSON.stringify(parsed).includes('PRIVATE RESPONSE'));
});
test('refusal on the requested model is not a review; normal one-model success stays accepted',()=>{
  const r=raw();r.safety_stops=1;
  assert.equal(parseClaudeAdvisorResult(JSON.stringify(r)).reason,'safety_stop');
  r.safety_stops=0;assert.equal(parseClaudeAdvisorResult(JSON.stringify(r)).state,'completed');
  r.safety_stops='0';assert.equal(parseClaudeAdvisorResult(JSON.stringify(r)).reason,'invalid_envelope');
});
test('mixed-model result stays unknown after exactly one send and cannot expose advice',async()=>{
  let sends=0;
  const connection=claudeAdvisorConnection(process.execPath,{execute:async args=>{
    if(args[0]==='auth')return {exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'})};
    sends++;const settings=JSON.parse(args[args.indexOf('--settings')+1]);assert.equal(settings.switchModelsOnFlag,false);
    const r=raw();r.num_turns=2;r.safety_stops=2;r.modelUsage['claude-opus-4-8']={};
    return {exitCode:0,stdout:JSON.stringify(r)};
  }});
  const r=await connection.run({model,thinking:'xhigh',prompt:'bounded evidence',timeoutMs:1000});
  assert.equal(sends,1);assert.equal(r.state,'unconfirmed');assert.equal(r.response,undefined);
  assert.ok(r.validationIssues.includes('invalid_model'));
});
test('CLI read and replay expose every failure and do not launch a second inference',async t=>{
  const root=mkdtempSync(join(tmpdir(),'advisor-fallback-regression-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const f={directory:join(root,'store'),packet:join(root,'packet.json'),grant:join(root,'grant.json')};
  writeFileSync(f.packet,JSON.stringify({requestId:'fallback-test',question:'Check receipt diagnostics',
    reason:'model-free regression',task:'test',acceptance:['no resend'],sources:[]}));
  writeFileSync(f.grant,JSON.stringify({id:'mock-only',provider:'anthropic',transport:'claude-cli',
    models:{[model]:['xhigh']},expiresAt:Date.now()+60000,maxCalls:1,timeoutMs:1000,maxConcurrent:1}));
  let sends=0;
  const deps={connection:(_cli,options)=>claudeAdvisorConnection(process.execPath,{...options,execute:async args=>{
    if(args[0]==='auth')return {exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'})};
    sends++;const r=raw();r.num_turns=2;r.safety_stops=2;r.modelUsage['claude-opus-4-8']={};
    return {exitCode:0,stdout:JSON.stringify(r)};
  }})};
  await advisorCommand('prepare',f,deps);
  const first=await advisorCommand('run',f,deps);
  assert.equal(first.state,'unconfirmed');assert.equal(first.safetyStops,2);
  assert.deepEqual(first.validationIssues,['turn_limit','invalid_model','safety_stop']);
  const read=await advisorCommand('read',{directory:f.directory,request:'fallback-test'},deps);
  assert.deepEqual(read.reportedModels,[model,'claude-opus-4-8']);assert.equal(read.response,null);
  await advisorCommand('run',f,deps);assert.equal(sends,1);
});

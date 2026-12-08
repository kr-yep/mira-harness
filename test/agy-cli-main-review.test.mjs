import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeContext} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {agyCliMainConnection,agyCliMainRequest,agyCliMainEnvironment,parseAgyCliMainOutput,executeAgyCliMain,agyLineBreach,AGY_CLI_MAIN_PROVIDER}
  from '../src/runtime/providers/agy-cli-main.ts';

// Regression tests for the second native Opus 5.5/xhigh review (main-matrix-20261118/review-p5).
const MODEL='gemini-3.8-flash-medium',BS=String.fromCharCode(92);
const config={executable:process.execPath,model:MODEL,effort:'medium',contextWindow:200000,maxTokens:32000};
const tools=[{name:'finish_turn',description:'Finish',parameters:Type.Object({state:Type.String(),message:Type.String(),evidence:Type.Array(Type.String())})},
  {name:'read_context',description:'Read',parameters:Type.Object({name:Type.Optional(Type.String())})}];
const context=()=>normalizeContext({systemPrompt:'Host',messages:[{role:'user',content:'hello',timestamp:1}],tools});
const init=(over={})=>({event:'init',conversation_id:'c1',init:{model:MODEL,cwd:'x',tools:['view_file'],permission_mode:'request-review',...over}});
const agentStep=()=>({event:'step_update',step_update:{step_type:'agent_response',state:'DONE'}});
const USAGE={input_tokens:9163,output_tokens:34,thinking_tokens:0,cache_read_tokens:0,total_tokens:9197};
const reply=object=>JSON.stringify(object??{tool_calls:[{name:'finish_turn',arguments:{state:'answered',message:'ok',evidence:[]}}]})+'\n';
const result=(over={})=>({event:'result',result:{conversation_id:'c1',status:'SUCCESS',response:reply(),num_turns:1,usage:USAGE,...over}});
const lines=(...events)=>events.map(event=>JSON.stringify(event)).join('\n');
const parse=(...events)=>parseAgyCliMainOutput(config,lines(...events),tools);
async function infer(connection,options={}){
  const model=connection.models.getModel(AGY_CLI_MAIN_PROVIDER,MODEL);
  let last;for await(const event of connection.models.streamSimple(model,context(),{apiKey:'agy-cli-no-secret',...options}))last=event;return last.message??last.error;
}

test('one allowlist rule for the stream stop and the parser: unknown events and step types are breaches too (#2)',()=>{
  const bad=(pattern,...events)=>assert.throws(()=>parse(...events),pattern);
  bad(/unexpected-event/,init(),{event:'log',message:'x'},result());
  bad(/unexpected-event/,init(),{event:'step_update',step_update:'oops'},result());
  bad(/tool-step/,init(),{event:'step_update',step_update:{step_type:'subagent',state:'ACTIVE'}},result());
  bad(/tool-step/,init(),{event:'step_update',step_update:{step_type:'browser',state:'ACTIVE'}},result());
  bad(/tool-step/,init(),{event:'step_update',step_update:{step_type:'agent_response',tool_info:{name:'x'}}},result());
  assert.equal(parse(init(),{event:'step_update',step_update:{step_type:'user_input',state:'DONE'}},agentStep(),result()).stopReason,'toolUse');
  assert.equal(agyLineBreach(JSON.stringify(agentStep())),undefined);
  assert.equal(agyLineBreach(JSON.stringify({event:'step_update',step_update:{step_type:'tool'}})),'tool-event');
  assert.equal(agyLineBreach(JSON.stringify({event:'step_update',step_update:{step_type:'mystery'}})),'tool-event');
  assert.equal(agyLineBreach('not json'),'unexpected-event');assert.equal(agyLineBreach('[1]'),'unexpected-event');assert.equal(agyLineBreach(JSON.stringify({event:'x'})),'unexpected-event');
});
test('the init event must match what the request set up: model, permission mode and the private directory (#1)',()=>{
  const dir='C:/Users/example/AppData/Local/Temp/mira-agy-main-AbC123';
  const run=(initOver,expect=dir)=>parseAgyCliMainOutput(config,lines(init(initOver),result()),tools,{expectCwd:expect});
  const win=['C:','Users','example','AppData','Local','Temp','mira-agy-main-AbC123'].join(BS);
  assert.equal(run({cwd:win}).stopReason,'toolUse');assert.equal(run({cwd:dir}).stopReason,'toolUse');
  assert.throws(()=>run({cwd:'C:/Users/example/Documents/DEV'}),/not-sealed/);assert.throws(()=>run({cwd:undefined}),/not-sealed/);
  assert.throws(()=>run({cwd:dir,permission_mode:'auto-approve'}),/not-sealed/);assert.throws(()=>run({cwd:dir,permission_mode:undefined}),/not-sealed/);
});
test('tolerated model habits are accepted, real protocol violations are not (#6)',()=>{
  const call=extra=>result({response:reply({tool_calls:[{name:'finish_turn',arguments:{state:'answered',message:'ok',evidence:[]},...extra}]})});
  assert.equal(parse(init(),call({id:'call_1'})).stopReason,'toolUse');
  assert.throws(()=>parse(init(),call({id:5})),/malformed-tool-call/);assert.throws(()=>parse(init(),call({extra:1})),/malformed-tool-call/);
  assert.deepEqual(parse(init(),result({response:reply({tool_calls:[{name:'read_context'}]})})).content[0].arguments,{});
  assert.equal(parse(init(),result({response:'```JSON\n'+reply()+'```'})).stopReason,'toolUse');
  assert.throws(()=>parse(init(),result({response:reply({tool_calls:[{name:'nope',arguments:{}}]})})),/unknown-tool/);
});
test('usage: cache above input is read as exclusive, an inconsistent receipt is refused, refusals keep what was observed (#7 #8)',()=>{
  const cached=parse(init(),result({usage:{...USAGE,cache_read_tokens:20000,total_tokens:29197}}));
  assert.equal(cached.usage.input,9163);assert.equal(cached.usage.cacheRead,20000);assert.equal(cached.usage.totalTokens,29197);
  assert.throws(()=>parse(init(),result({usage:{...USAGE,thinking_tokens:USAGE.total_tokens+1}})),/usage-unconfirmed/);
  assert.throws(()=>parse(init(),result({usage:{...USAGE,total_tokens:10}})),/usage-unconfirmed/);
  let seen;try{parse(init(),result({num_turns:3}));}catch(error){seen=error;}
  assert.match(seen.message,/call-limit-exceeded/);assert.deepEqual(seen.observedUsage,USAGE);
  assert.throws(()=>parseAgyCliMainOutput(config,lines(init(),result()),tools,{maxTokens:10}),/call-limit-exceeded/);
  assert.equal(agyCliMainRequest(config,context(),{maxTokens:50}).maxTokens,50);assert.equal(agyCliMainRequest(config,context()).maxTokens,config.maxTokens);
  assert.equal(agyCliMainRequest(config,context(),{maxTokens:config.maxTokens*2}).maxTokens,config.maxTokens);
  assert.throws(()=>agyCliMainRequest(config,context(),{maxTokens:0}),/unsupported-agy-cli-main-request-options/);
});
test('a forbidden event is reported as such with its evidence, even if an abort raced with it (#5)',async()=>{
  const controller=new AbortController();
  const connection=agyCliMainConnection(config,async()=>{controller.abort();return {stdout:'',stderr:'',exitCode:null,stopped:true,reason:'tool-event',stopConfirmed:true,
    breachLine:JSON.stringify({event:'step_update',step_update:{step_type:'tool',tool_name:'search_web'}})};});
  const message=await infer(connection,{signal:controller.signal});
  assert.equal(message.stopReason,'error');assert.match(message.errorMessage,/tool-event evidence=.*search_web/);assert.equal(message.usage.totalTokens,0);
});
test('a stop that could not be confirmed halts the connection: no later call is spawned (#4)',async()=>{
  let runs=0;
  const connection=agyCliMainConnection(config,async()=>{runs++;return {stdout:'',stderr:'',exitCode:null,stopped:true,reason:'timeout',stopConfirmed:false};});
  const first=await infer(connection);assert.match(first.errorMessage,/child-state-unknown/);assert.equal(first.stopReason,'error');
  const second=await infer(connection);assert.match(second.errorMessage,/child-state-unknown-halted/);assert.equal(runs,1);
});
test('refusals after a readable receipt carry the observed usage in the message, still unconfirmed with zero usage',async()=>{
  const connection=agyCliMainConnection(config,async input=>({stdout:lines(init({cwd:input.cwd}),result({response:'prose, not JSON'})),stderr:'',exitCode:0,stopped:false}));
  const message=await infer(connection);assert.equal(message.usage.totalTokens,0);assert.match(message.errorMessage,/invalid-json observed-usage=\{"input_tokens":9163/);
});
test('the real runner judges complete lines even when a huge chunk follows the tool step (#3)',async()=>{
  const run=script=>executeAgyCliMain({executable:process.execPath,args:['-e',script],stdin:'',env:agyCliMainEnvironment(),cwd:process.cwd(),timeoutMs:20000});
  const tool="JSON.stringify({event:'step_update',step_update:{step_type:'tool',tool_name:'search_web'}})";
  const huge=await run(`const t=${tool};process.stdout.write(t+String.fromCharCode(10)+'x'.repeat(200000)+String.fromCharCode(10));setInterval(()=>{},1000);`);
  assert.equal(huge.reason,'tool-event');assert.equal(huge.stopped,true);assert.equal(huge.stopConfirmed,true);assert.match(huge.breachLine,/search_web/);
  const split=await run(`const a=${tool};process.stdout.write(a.slice(0,30));setTimeout(()=>{process.stdout.write(a.slice(30)+String.fromCharCode(10));},300);setInterval(()=>{},1000);`);
  assert.equal(split.reason,'tool-event');
  const noise=await run("console.log('plain text from agy');setInterval(()=>{},1000);");assert.equal(noise.reason,'unexpected-event');
  const last=await run(`process.stdout.write(${tool});`);assert.equal(last.reason,'tool-event','a final line without a newline is still judged');
  const fine=await run("process.stdout.write(JSON.stringify({event:'init',init:{}})+String.fromCharCode(10));");assert.equal(fine.stopped,false);assert.equal(fine.exitCode,0);
});

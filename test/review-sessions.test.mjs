import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {createAgentWorker,assertAgentModels,agentQuotaRoute,agentRouteNames,parseReviewVerdict} from '../src/runtime/delegation/agent-workers.ts';
import {OneShotReviewSession} from '../src/runtime/delegation/review-sessions.ts';

const GEMINI='gemini-3.8-flash-high',QWEN='qwen3.8-27b',KEY='sk-test-review-key-0123456789';
const VERDICT='Checked the diff.\n{"verdict":"changes-requested","feedback":"1. empty id accepted"}';
const USAGE={input_tokens:900,output_tokens:40,thinking_tokens:12,cache_read_tokens:100,total_tokens:952};
const at=(args,flag)=>args[args.indexOf(flag)+1];

/** Fake agy runner: builds the stream-json events a sealed one-turn agy call prints, from the real call's cwd and model. */
function fakeAgy({reply=JSON.stringify({text:VERDICT}),usage=USAGE,extra=[],ran={}}={}){
  const calls=[];
  const execute=async input=>{
    const agentFile=join(input.cwd,'.agents','agents','sealed.md');
    calls.push({...input,agentFile:existsSync(agentFile)?readFileSync(agentFile,'utf8'):undefined});
    const events=[{event:'init',conversation_id:'c1',init:{model:at(input.args,'--model'),cwd:input.cwd,tools:['view_file'],permission_mode:'request-review'}},
      {event:'step_update',step_update:{conversation_id:'c1',step_index:0,state:'DONE',step_type:'user_input'}},...extra,
      {event:'step_update',step_update:{conversation_id:'c1',step_index:1,state:'DONE',step_type:'agent_response'}},
      {event:'result',result:{conversation_id:'c1',status:'SUCCESS',response:reply,num_turns:1,usage}}];
    return {stdout:events.map(e=>JSON.stringify(e)).join('\n')+'\n',stderr:'',exitCode:0,stopped:false,...ran};
  };
  return {calls,execute};
}
/** Fake vLLM: one chat completion. */
function fakeLocal({status=200,body,noUsage=false,usage=noUsage?undefined:{prompt_tokens:300,completion_tokens:30,total_tokens:330,prompt_tokens_details:null},model=QWEN,hang=false}={}){
  const calls=[];
  const postLocal=async input=>{
    calls.push(input);
    if(hang)return new Promise(()=>{}); // ignores its signal: the session must still bound it
    return {status,body:body??JSON.stringify({id:'cmpl-1',model,choices:[{index:0,message:{role:'assistant',content:VERDICT},finish_reason:'stop'}],
      ...(usage===undefined?{}:{usage})})};
  };
  return {calls,postLocal};
}

function agyRoute(dir,over={}){return {route:'agy-review',kind:'agy',executable:process.execPath,stateDir:join(dir,'state'),
  grant:{id:'agy-r',maxCalls:4,expiresAt:Date.now()+60000,timeoutMs:60000,cwd:join(dir,'src'),models:{[GEMINI]:'agy'}},...over};}
function localRoute(dir,over={}){return {route:'local-review',kind:'local',executable:process.execPath,stateDir:join(dir,'state'),
  endpoint:{baseUrl:'http://127.0.0.1:18020/v1',apiKeyFile:join(dir,'key.txt')},
  grant:{id:'local-r',maxCalls:4,expiresAt:Date.now()+60000,timeoutMs:60000,cwd:join(dir,'src'),models:{[QWEN]:'local'}},...over};}
function setup(){
  const dir=mkdtempSync(join(tmpdir(),'review-sessions-'));mkdirSync(join(dir,'src'));writeFileSync(join(dir,'key.txt'),KEY+'\n');
  const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('w');
  return {dir,authority,cleanup:()=>{authority.close();rmSync(dir,{recursive:true,force:true});}};
}
const binding={workId:'w',revision:1};
const agySession=(execute,over={})=>new OneShotReviewSession({kind:'agy',executable:process.execPath,model:GEMINI,maximumTimeoutMs:60000,executeAgy:execute,...over});
const localSession=(dir,postLocal,over={})=>new OneShotReviewSession({kind:'local',executable:process.execPath,model:QWEN,maximumTimeoutMs:60000,
  endpoint:{baseUrl:'http://127.0.0.1:18020/v1',apiKeyFile:join(dir,'key.txt')},postLocal,...over});

test('agy-review: one sealed call through AgyWorker; the verdict inside {"text"} reaches parseReviewVerdict',async()=>{
  const {dir,authority,cleanup}=setup();const {calls,execute}=fakeAgy();
  const worker=createAgentWorker({config:agyRoute(dir),filename:join(dir,'agy.sqlite'),authority,approve:()=>true,checks:[],settings:{ownerWorkId:'w'},executeAgy:execute});
  try{
    const r=await worker.dispatch({id:'agyreview-1',binding,model:GEMINI,prompt:'Review this candidate.',role:'reviewer'});
    assert.equal(r.state,'completed',JSON.stringify(r).slice(0,500));
    assert.deepEqual(parseReviewVerdict(r.response),{verdict:'changes-requested',feedback:'1. empty id accepted'});
    assert.equal(r.reportedModel,GEMINI);assert.equal(r.numTurns,1);assert.equal(r.conversationId,undefined,'no continuation');
    assert.deepEqual(r.usage,{input_tokens:800,output_tokens:40,cache_read_tokens:100,cache_write_tokens:0,total_tokens:952});
    assert.equal(calls.length,1);const call=calls[0];
    assert.match(call.agentFile,/^tools: \[\]$/m,'sealed agent file with an empty tool list is in the cwd at call time');
    assert.equal(at(call.args,'--agent'),'sealed');assert.equal(at(call.args,'--model'),GEMINI);assert.ok(!call.args.includes('--dangerously-skip-permissions'));
    assert.ok(call.cwd.startsWith(tmpdir())&&!call.cwd.startsWith(join(dir,'src')),'private empty cwd, never the source');
    assert.ok(!existsSync(call.cwd),'private directory removed after a confirmed stop');
    assert.ok(!('GEMINI_API_KEY' in call.env));
    assert.match(JSON.parse(call.stdin).message.content,/Review this candidate\./);
    assert.deepEqual(worker.modelOutcomes('agyreview-')[GEMINI],{completed:1,failed:0,unconfirmed:0,total:1});
    await worker.closeIdle();
  }finally{await worker.shutdown();cleanup();}
});

test('agy-review refusals are unconfirmed, never completed, and the call is made once',async()=>{
  const cases=[
    ['tool event stopped by the line tripwire',fakeAgy({ran:{stopped:true,reason:'tool-event',stopConfirmed:true,breachLine:'{"event":"step_update"}',exitCode:null}}),/agy-review-tool-event/],
    ['tool step that reached the parser',fakeAgy({extra:[{event:'step_update',step_update:{step_type:'tool_call',tool_name:'search_web'}}]}),/tool-step/],
    ['non-JSON reply',fakeAgy({reply:'Looks fine to me. {"verdict":"approved"}'}),/invalid-json/],
    ['reply with tool calls',fakeAgy({reply:JSON.stringify({text:'x',tool_calls:[{name:'a',arguments:{}}]})}),/tool-calls/],
    ['usage gap',fakeAgy({usage:{input_tokens:1,output_tokens:1,total_tokens:2}}),/usage-unconfirmed/],
    ['wrong model',{calls:[],execute:async input=>fakeAgy().execute({...input,args:input.args.map(a=>a===GEMINI?'gemini-3.8-pro-high':a)})},/not-sealed/],
    ['quota diagnostic on a failed exit',fakeAgy({ran:{exitCode:1,stderr:'Error: daily quota exhausted'}}),/^quota-exhausted$/],
  ];
  for(const [name,fake,reason] of cases){
    const session=agySession(fake.execute);
    const r=await session.turn({prompt:'review',timeoutMs:60000});
    assert.equal(r.state,'unconfirmed',name);assert.match(r.reason,reason,name);
    assert.equal(r.response,undefined,name);assert.equal(r.usage,undefined,name);
    assert.equal(session.available,false,name+': spent');assert.equal(session.localExecution().state,'stopped',name);
    const again=await session.turn({prompt:'review',timeoutMs:60000});
    assert.equal(again.state,'not-started',name+': no retry');
  }
});

test('agy-review: a runner that throws is unconfirmed, keeps its directory and never reports the process stopped',async()=>{
  let cwd;
  const session=agySession(async input=>{cwd=input.cwd;throw Error('spawn EPERM');});
  try{
    const r=await session.turn({prompt:'review',timeoutMs:60000});
    assert.equal(r.state,'unconfirmed');assert.match(r.reason,/agy-review-runner-error:spawn EPERM/);
    assert.equal(r.localExecution.state,'termination-unknown');assert.equal((await session.close()).state,'termination-unknown');
    assert.ok(existsSync(cwd),'whether a process started is unknown, so its directory stays');
  }finally{if(cwd)rmSync(cwd,{recursive:true,force:true});}
});

test('agy-review: an unconfirmed stop keeps the directory and reports termination-unknown',async()=>{
  const {calls,execute}=fakeAgy({ran:{stopped:true,reason:'timeout',stopConfirmed:false,exitCode:null}});
  const session=agySession(execute);
  try{
    const r=await session.turn({prompt:'review',timeoutMs:60000});
    assert.equal(r.state,'unconfirmed');assert.match(r.reason,/child-state-unknown/);
    assert.equal(r.localExecution.state,'termination-unknown');assert.equal((await session.close()).state,'termination-unknown');
    assert.ok(existsSync(calls[0].cwd),'never delete a directory a live agent may hold');
  }finally{rmSync(calls[0].cwd,{recursive:true,force:true});}
});

test('local-review: one chat completion through AgyWorker with the key read at call time',async()=>{
  const {dir,authority,cleanup}=setup();const {calls,postLocal}=fakeLocal();
  const worker=createAgentWorker({config:localRoute(dir),filename:join(dir,'agy.sqlite'),authority,approve:()=>true,checks:[],settings:{ownerWorkId:'w'},postLocal});
  try{
    const r=await worker.dispatch({id:'localreview-1',binding,model:QWEN,prompt:'Review this candidate.',role:'reviewer'});
    assert.equal(r.state,'completed',JSON.stringify(r).slice(0,500));
    assert.deepEqual(parseReviewVerdict(r.response),{verdict:'changes-requested',feedback:'1. empty id accepted'});
    assert.deepEqual(r.usage,{input_tokens:300,output_tokens:30,cache_read_tokens:0,cache_write_tokens:0,total_tokens:330});
    assert.equal(r.reportedModel,QWEN);assert.equal(r.conversationId,undefined);
    assert.equal(calls.length,1);assert.equal(calls[0].url,'http://127.0.0.1:18020/v1/chat/completions');
    assert.equal(calls[0].headers.authorization,'Bearer '+KEY);
    const body=JSON.parse(calls[0].body);assert.equal(body.model,QWEN);assert.equal(body.stream,false);assert.equal(body.tools,undefined);
    assert.equal(body.messages.at(-1).content,'Review this candidate.');
    assert.ok(!JSON.stringify(r).includes(KEY));
    assert.ok(!JSON.stringify(worker.events('localreview-1',binding)).includes(KEY),'the key never reaches the event journal');
    await worker.closeIdle();
  }finally{await worker.shutdown();cleanup();}
});

test('local-review: wall deadline adapts to past completed reviews under the grant ceiling, and completions teach it',async()=>{
  const {dir,authority,cleanup}=setup();const {calls,postLocal}=fakeLocal();
  const config=localRoute(dir);config.grant.timeoutMs=1800000;
  const worker=createAgentWorker({config,filename:join(dir,'agy.sqlite'),authority,approve:()=>true,checks:[],settings:{ownerWorkId:'w'},postLocal});
  const history=join(dir,'state','liveness.json'),key='review:'+QWEN;
  const read=()=>JSON.parse(readFileSync(history,'utf8'))[key];
  try{
    // Cold start: no history, so the call gets the grant ceiling; the completed review is recorded.
    assert.equal((await worker.dispatch({id:'localreview-1',binding,model:QWEN,prompt:'Review this candidate.',role:'reviewer'})).state,'completed');
    assert.equal(calls[0].timeoutMs,1800000);
    assert.equal(read().length,1);assert.ok(read()[0][0]>0&&read()[0][1]>0,'[wallMs, promptBytes] of the completed review');
    // Three samples of 100 s on larger prompts: 4 x p95 = 400 s, under the 30-minute ceiling.
    writeFileSync(history,JSON.stringify({[key]:[[100000,1e6],[90000,1e6],[80000,1e6]]}));
    assert.equal((await worker.dispatch({id:'localreview-2',binding,model:QWEN,prompt:'Review this candidate.',role:'reviewer'})).state,'completed');
    assert.equal(calls[1].timeoutMs,400000);
    assert.equal(read().length,4,'the completion is appended');
    // A prompt larger than every sample is never cut by timings of smaller reviews: ceiling again.
    writeFileSync(history,JSON.stringify({[key]:[[100000,10],[90000,10],[80000,10]]}));
    assert.equal((await worker.dispatch({id:'localreview-3',binding,model:QWEN,prompt:'Review this candidate.',role:'reviewer'})).state,'completed');
    assert.equal(calls[2].timeoutMs,1800000);
    await worker.closeIdle();
  }finally{await worker.shutdown();cleanup();}
});

test('local-review: a review cut at its deadline is recorded as a timeout, and the next review gets the ceiling',async()=>{
  const {dir,authority,cleanup}=setup();const {postLocal}=fakeLocal({hang:true});
  const config=localRoute(dir);config.grant.timeoutMs=200;
  const worker=createAgentWorker({config,filename:join(dir,'agy.sqlite'),authority,approve:()=>true,checks:[],settings:{ownerWorkId:'w'},postLocal});
  try{
    const r=await worker.dispatch({id:'localreview-1',binding,model:QWEN,prompt:'Review this candidate.',role:'reviewer'});
    assert.notEqual(r.state,'completed');
    const saved=JSON.parse(readFileSync(join(dir,'state','liveness.json'),'utf8'))['review:'+QWEN];
    assert.deepEqual(saved,[[200,Buffer.byteLength('Review this candidate.'),1]],'[deadline, promptBytes, timed-out marker]');
    await worker.closeIdle();
  }finally{await worker.shutdown();cleanup();}
  // Pure rule: after a timeout the ceiling; the timed-out sample never counts as a completed time.
  const {adaptiveReviewDeadline}=await import('../src/runtime/delegation/child-agent-session.ts');
  const done=[{wallMs:100000,promptBytes:1e6},{wallMs:90000,promptBytes:1e6},{wallMs:80000,promptBytes:1e6}];
  assert.equal(adaptiveReviewDeadline(done,10,1800000),400000);
  assert.equal(adaptiveReviewDeadline([...done,{wallMs:400000,promptBytes:1e6,timedOut:true}],10,1800000),1800000);
  assert.equal(adaptiveReviewDeadline([...done,{wallMs:400000,promptBytes:1e6,timedOut:true},{wallMs:500000,promptBytes:1e6}],10,1800000),1800000,
    'the completed 500 s review raises 4 x p95 to the ceiling');
});

test('local-review failures are unconfirmed and never leak the key',async()=>{
  const {dir,cleanup}=setup();
  try{
    const cases=[
      ['HTTP error echoing the key',fakeLocal({status:500,body:'bad key '+KEY}),/local-review-http-error:500/],
      ['missing usage',fakeLocal({noUsage:true}),/usage-unconfirmed/],
      ['totals that do not add up',fakeLocal({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:5}}),/usage-unconfirmed/],
      ['wrong served model',fakeLocal({model:'other'}),/model-mismatch/],
      ['truncated output',fakeLocal({body:JSON.stringify({model:QWEN,choices:[{message:{role:'assistant',content:'x'},finish_reason:'length'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})}),/truncated/],
      ['tool call',fakeLocal({body:JSON.stringify({model:QWEN,choices:[{message:{role:'assistant',content:'x',tool_calls:[{id:'a'}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})}),/tool-call/],
      ['non-JSON body',fakeLocal({body:'<html>'}),/invalid-json/],
      ['transport error',{calls:[],postLocal:async()=>{throw Error('connect ECONNREFUSED '+KEY);}},/local-review-connect ECONNREFUSED/],
    ];
    for(const [name,fake,reason] of cases){
      const events=[];const session=localSession(dir,fake.postLocal,{onEvent:e=>events.push(e)});
      const r=await session.turn({prompt:'review',timeoutMs:60000});
      assert.equal(r.state,'unconfirmed',name);assert.match(r.reason,reason,name);assert.equal(r.usage,undefined,name);
      assert.ok(!JSON.stringify(r).includes(KEY)&&!JSON.stringify(events).includes(KEY),name+': key leaked');
      assert.equal(session.available,false,name);assert.equal((await session.turn({prompt:'review',timeoutMs:60000})).state,'not-started',name);
    }
  }finally{cleanup();}
});

test('an unconfirmed review attempt is stored as unconfirmed and blocks that reviewer pool until reconciled',async()=>{
  const {dir,authority,cleanup}=setup();const {calls,postLocal}=fakeLocal({status:503,body:'down'});
  const worker=createAgentWorker({config:localRoute(dir),filename:join(dir,'agy.sqlite'),authority,approve:()=>true,checks:[],settings:{ownerWorkId:'w'},postLocal});
  try{
    const r=await worker.dispatch({id:'localreview-1',binding,model:QWEN,prompt:'review',role:'reviewer'});
    assert.equal(r.state,'unconfirmed');assert.match(r.reason,/http-error:503/);
    assert.deepEqual(worker.modelOutcomes('localreview-')[QWEN],{completed:0,failed:0,unconfirmed:1,total:1});
    await assert.rejects(worker.dispatch({id:'localreview-2',binding,model:QWEN,prompt:'review',role:'reviewer'}),/worker-pool-needs-reconciliation/);
    assert.equal(calls.length,1,'no second call, no retry');
  }finally{await worker.shutdown();cleanup();}
});

test('an aborted local review reports its execution stopped, so Main can settle it and the next review runs',async()=>{
  // Main's reviewDispatch settles exactly this shape (unconfirmed + stopped) as sent-unknown; ablation 2026-11-30.
  const {dir,authority,cleanup}=setup();let hang=true;const calls=[];
  const postLocal=async input=>{calls.push(input);if(hang)return new Promise(()=>{});
    return {status:200,body:JSON.stringify({id:'cmpl-2',model:QWEN,choices:[{index:0,message:{role:'assistant',content:VERDICT},finish_reason:'stop'}],
      usage:{prompt_tokens:300,completion_tokens:30,total_tokens:330}})};};
  const worker=createAgentWorker({config:localRoute(dir),filename:join(dir,'agy.sqlite'),authority,approve:()=>true,checks:[],settings:{ownerWorkId:'w'},postLocal});
  try{
    const controller=new AbortController();setTimeout(()=>controller.abort(),20);
    const r=await worker.dispatch({id:'localreview-a',binding,model:QWEN,prompt:'review',role:'reviewer'},controller.signal);
    assert.equal(r.state,'unconfirmed');assert.equal(r.localExecution?.state,'stopped',JSON.stringify(r.localExecution));
    worker.reconcile('localreview-a',{outcome:'sent-unknown',executionStopped:true,evidence:'test: aborted tool-less reviewer'});
    hang=false;
    const next=await worker.dispatch({id:'localreview-b',binding,model:QWEN,prompt:'review',role:'reviewer'});
    assert.equal(next.state,'completed',JSON.stringify(next));assert.equal(calls.length,2);
  }finally{await worker.shutdown();cleanup();}
});

test('local-review abort and timeout are enforced by the session even if the transport ignores its signal',async()=>{
  const {dir,cleanup}=setup();
  try{
    const controller=new AbortController();const {postLocal}=fakeLocal({hang:true});
    const pending=localSession(dir,postLocal).turn({prompt:'review',timeoutMs:60000,signal:controller.signal});
    setTimeout(()=>controller.abort(),20);
    const aborted=await pending;assert.equal(aborted.state,'unconfirmed');assert.equal(aborted.reason,'local-review-aborted');
    const timed=await localSession(dir,fakeLocal({hang:true}).postLocal).turn({prompt:'review',timeoutMs:150});
    assert.equal(timed.state,'unconfirmed');assert.equal(timed.reason,'local-review-timeout');
    const closing=localSession(dir,fakeLocal({hang:true}).postLocal);const inFlight=closing.turn({prompt:'review',timeoutMs:60000});
    await new Promise(r=>setTimeout(r,10));assert.equal(closing.busy,true);
    assert.equal((await closing.close()).state,'stopped');assert.equal((await inFlight).state,'unconfirmed');
  }finally{cleanup();}
});

test('nothing is sent when a call cannot start: pre-aborted, unreadable key, source withdrawn, continuation',async()=>{
  const {dir,cleanup}=setup();
  try{
    const {calls,postLocal}=fakeLocal();
    const controller=new AbortController();controller.abort();
    assert.equal((await localSession(dir,postLocal).turn({prompt:'r',timeoutMs:60000,signal:controller.signal})).state,'not-started');
    const noKey=await localSession(dir,postLocal,{endpoint:{baseUrl:'http://127.0.0.1:18020/v1',apiKeyFile:join(dir,'missing.txt')}}).turn({prompt:'r',timeoutMs:60000});
    assert.equal(noKey.state,'not-started');assert.equal(noKey.reason,'local-review-key-unavailable');
    const withdrawn=await localSession(dir,postLocal,{beforeTurn:()=>{throw Error('document-source-withdrawn');}}).turn({prompt:'r',timeoutMs:60000});
    assert.equal(withdrawn.state,'not-started');assert.match(withdrawn.reason,/document-source-withdrawn/);
    assert.equal((await localSession(dir,postLocal).turn({prompt:'r',timeoutMs:9e6})).reason,'invalid-input');
    assert.equal(calls.length,0);
    assert.throws(()=>localSession(dir,postLocal,{conversationId:'00000000-0000-4000-8000-000000000000'}),/one-shot/);
  }finally{cleanup();}
});

test('route config: agy/local kinds only on their review route; endpoint only and always on local-review; exact model ids',()=>{
  const dir='C:/x';
  assert.doesNotThrow(()=>assertAgentModels(agyRoute(dir)));assert.doesNotThrow(()=>assertAgentModels(localRoute(dir)));
  assert.throws(()=>assertAgentModels({...agyRoute(dir),route:'pi-agent'}),/agent-kind-review-only:agy/);
  assert.throws(()=>assertAgentModels({...localRoute(dir),route:'claude-agent',endpoint:undefined}),/agent-kind-review-only:local/);
  assert.throws(()=>assertAgentModels({...agyRoute(dir),route:'pi-review'}),/agent-kind-route-mismatch:agy/);
  assert.throws(()=>assertAgentModels({...agyRoute(dir),route:'local-review'}),/agent-kind-route-mismatch:agy/);
  assert.throws(()=>assertAgentModels({...agyRoute(dir),kind:'pi',grant:{...agyRoute(dir).grant,models:{'openai-codex/gpt-6.1-sol:medium':'o'}}}),/agent-kind-route-mismatch:pi/);
  assert.throws(()=>assertAgentModels({...localRoute(dir),endpoint:undefined}),/invalid-local-review-endpoint/);
  assert.throws(()=>assertAgentModels({...agyRoute(dir),endpoint:localRoute(dir).endpoint}),/endpoint-only-for-local-review/);
  assert.throws(()=>assertAgentModels({route:'pi-review',kind:'pi',executable:'C:/n.exe',stateDir:'C:/s',endpoint:localRoute(dir).endpoint,
    grant:{...agyRoute(dir).grant,models:{'openai-codex/gpt-6.1-sol:medium':'o'}}}),/endpoint-only-for-local-review/);
  for(const baseUrl of ['http://10.0.0.5:8000/v1','https://127.0.0.1:8000/v1','http://localhost:8000/v1','http://127.0.0.1:8000/v1/x','http://127.0.0.1:99999/v1','http://127.0.0.1:8000'])
    assert.throws(()=>assertAgentModels(localRoute(dir,{endpoint:{baseUrl,apiKeyFile:'C:/k.txt'}})),/loopback-required/,baseUrl);
  assert.doesNotThrow(()=>assertAgentModels(localRoute(dir,{endpoint:{baseUrl:'http://[::1]:18020/v1',apiKeyFile:'C:/k.txt'}})));
  assert.throws(()=>assertAgentModels(localRoute(dir,{endpoint:{baseUrl:'http://127.0.0.1:18020/v1',apiKeyFile:'key.txt'}})),/absolute/);
  assert.throws(()=>assertAgentModels(localRoute(dir,{endpoint:{baseUrl:'http://127.0.0.1:18020/v1',apiKeyFile:'C:/k',extra:1}})),/invalid-local-review-endpoint/);
  for(const model of ['gemini-3.8-flash','gemini-3.8-flash-high:high','claude-opus-5-5-high','google/gemini-3.8-flash-high','gpt-oss-120b-medium'])
    assert.throws(()=>assertAgentModels(agyRoute(dir,{grant:{...agyRoute(dir).grant,models:{[model]:'agy'}}})),/exact-gemini-id/,model);
  assert.throws(()=>assertAgentModels(localRoute(dir,{grant:{...localRoute(dir).grant,models:{'Qwen3.8-27B':'local'}}})),/served-id/);
  assert.throws(()=>assertAgentModels(localRoute(dir,{grant:{...localRoute(dir).grant,models:{[QWEN]:'local','other':'local'}}})),/exactly-one-served-model/);
  assert.throws(()=>assertAgentModels(agyRoute(dir,{prefixArgs:['x']})),/no-prefix-args/);
  assert.deepEqual(agentRouteNames['agy-review'],{tool:'agy_review',prefix:'agyreview-'});
  assert.deepEqual(agentRouteNames['local-review'],{tool:'local_review',prefix:'localreview-'});
});

test('quota route: agy-review spends the agy pool (reserve gate applies); local-review has none',()=>{
  assert.equal(agentQuotaRoute('agy',GEMINI),'agy');
  assert.equal(agentQuotaRoute('local',QWEN),undefined);
  assert.equal(agentQuotaRoute('pi','openai-codex/gpt-6.1-sol:medium'),'openai','existing kinds unchanged');
});

test('createAgentWorker builds review workers for agy and local kinds and still rejects them as drafters',async()=>{
  const {dir,authority,cleanup}=setup();
  const base={authority,approve:()=>true,checks:[],settings:{}};
  try{
    const agy=createAgentWorker({...base,config:agyRoute(dir),filename:join(dir,'a.sqlite')});
    const local=createAgentWorker({...base,config:localRoute(dir),filename:join(dir,'l.sqlite')});
    assert.equal(agy.resources().maximumTimeoutMs,60000);assert.equal(local.resources().maximumTimeoutMs,60000);
    await agy.shutdown();await local.shutdown();
    assert.throws(()=>createAgentWorker({...base,config:{...agyRoute(dir),route:'pi-agent',grant:{...agyRoute(dir).grant,candidateWorkspace:{root:join(dir,'c')}}},filename:join(dir,'b.sqlite')}),/review-only:agy/);
    assert.throws(()=>createAgentWorker({...base,config:agyRoute(dir,{executable:'C:/agy/agy.cmd'}),filename:join(dir,'c.sqlite')}),/native-executable/);
    assert.throws(()=>createAgentWorker({...base,config:agyRoute(dir,{loopChecks:['unit']}),filename:join(dir,'d.sqlite')}),/review-route-has-no-loop/);
  }finally{cleanup();}
});

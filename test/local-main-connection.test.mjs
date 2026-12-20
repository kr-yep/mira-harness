import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {normalizeContext} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {localMainConnection,localMainPacket,LOCAL_MAIN_PROVIDER} from '../src/runtime/providers/local-main-connection.ts';

const base={model:'Qwen3.8-27B',contextWindow:4096,maxTokens:256,reasoning:'none'};
const context={systemPrompt:'Host instruction',messages:[{role:'user',content:'Use echo',timestamp:1}],
  tools:[{name:'echo',description:'Echo text',parameters:Type.Object({text:Type.String()})}]};
const usage={prompt_tokens:18,completion_tokens:7,total_tokens:25,
  prompt_tokens_details:{cached_tokens:3},completion_tokens_details:{reasoning_tokens:0}};
const response=(extra={})=>({id:'completion-1',model:base.model,usage,choices:[{finish_reason:'stop',
  message:{role:'assistant',content:'ok'}}],...extra});
async function fixture(t,handler,reasoning=base.reasoning,profile={}){
  const packets=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const raw=Buffer.concat(chunks).toString('utf8');
    packets.push({method:req.method,url:req.url,headers:req.headers,raw,body:JSON.parse(raw)});
    await handler(req,res,packets);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    const logs=process.env.MIRA_LOCAL_TEST_EVIDENCE;
    if(logs){mkdirSync(logs,{recursive:true});writeFileSync(`${logs}/packets-${t.name.replace(/[^a-z0-9]+/gi,'-')}.json`,JSON.stringify(packets,null,2)+'\n');}});
  const connection=localMainConnection({...base,reasoning,...profile,baseUrl:`http://127.0.0.1:${server.address().port}/v1`});
  return {connection,packets,model:connection.models.getModel(LOCAL_MAIN_PROVIDER,base.model)};
}
function json(res,value){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));}
for(const mutation of ['model','messages','tools'])for(const returnPacket of [false,true])
test(`payload observer cannot mutate ${mutation}, returning ${returnPacket?'the same packet':'undefined'}`,async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()));
  const result=await infer(f,context,{onPayload:packet=>{
    if(mutation==='model')packet.model='unapproved';
    else if(mutation==='messages')packet.messages[0].content='unapproved';
    else packet.tools[0].function.parameters.properties.text.type='number';
    return returnPacket?packet:undefined;
  }});
  assert.equal(result.stopReason,'error');assert.match(result.errorMessage,/payload-hook-unsupported/);
  assert.equal(f.packets.length,0);
});
test('payload observer cannot retain a mutable alias to the transmitted packet',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()));let observed;
  const result=await infer(f,context,{onPayload:packet=>{observed=packet;}});
  assert.equal(result.stopReason,'stop');observed.messages[0].content='later mutation';
  assert.equal(f.packets[0].body.messages[0].content,'Host instruction');
});
async function infer(f,ctx=context,options={}){return f.connection.models.completeSimple(f.model,ctx,
  {...await f.connection.authorize(),maxRetries:0,deferred:false,transport:'sse',...options});}

test('Edge named-field output sends its constrained schema to the loopback model',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()));
  const result=await infer(f,{...context,tools:[]},{analysisSelection:[{name:'cost',type:'integer'}]});
  assert.equal(result.stopReason,'stop');
  const schema=f.packets[0].body.response_format.json_schema.schema;
  assert.deepEqual(schema.properties.answer.properties.cost,{anyOf:[{type:'integer'},{type:'null'}]});
  assert.deepEqual(schema.properties.answer.required,['cost']);
  assert.equal(schema.properties.answer.additionalProperties,false);
  assert.equal(f.packets[0].body.temperature,0);
});

test('invalid HTTP JSON has a stable error without replay or invented usage',async t=>{
  const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('{"broken":');});
  const result=await infer(f);assert.equal(result.stopReason,'error');
  assert.match(result.errorMessage,/local-main-usage-unconfirmed: local-main-invalid-json/);
  assert.equal(result.usage.totalTokens,0,'SDK placeholder remains explicitly unconfirmed');assert.equal(f.packets.length,1);
});
for(const content of ['',null,' \t\n'])test(`empty stop answer ${JSON.stringify(content)} is not accepted`,async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})));
  const result=await infer(f);assert.equal(result.stopReason,'error');assert.match(result.errorMessage,/local-main-empty-response/);
  assert.equal(f.packets.length,1);
});
test('reasoning-only stop is empty, but length-truncated reasoning retains its actual receipt',async t=>{
  let reason='stop';const f=await fixture(t,(_req,res)=>json(res,response({choices:[{finish_reason:reason,
    message:{role:'assistant',content:null,reasoning_content:'Not enough output capacity to finish'}}]})),'medium');
  const empty=await infer(f,context,{reasoning:'medium'});assert.equal(empty.stopReason,'error');assert.match(empty.errorMessage,/local-main-empty-response/);
  reason='length';const truncated=await infer(f,context,{reasoning:'medium'});assert.equal(truncated.stopReason,'length');
  assert.equal(truncated.usage.totalTokens,25);assert.equal(truncated.content[0].type,'thinking');assert.equal(f.packets.length,2);
});
test('tool-only local completion is valid and is not an empty final answer',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response({choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,
    tool_calls:[{id:'only-tool',type:'function',function:{name:'echo',arguments:'{"text":"ok"}'}}]}}]})));
  const result=await infer(f);assert.equal(result.stopReason,'toolUse');assert.equal(result.content[0].type,'toolCall');
  assert.equal(result.usage.totalTokens,25);assert.equal(f.packets.length,1);
});

test('passive factory/auth, canonical identity, literal endpoint and profile fencing',async()=>{
  for(const endpoint of ['http://localhost:8000/v1','http://127.1:8000/v1','http://2130706433:8000/v1',
    'http://127.0.0.2:8000/v1','https://127.0.0.1:8000/v1','http://127.0.0.1/v1',
    'http://127.0.0.1:0/v1','http://127.0.0.1:65536/v1','http://127.0.0.1:08000/v1',
    'http://user:password@127.0.0.1:8000/v1','http://127.0.0.1:8000/v1?x=1',
    'http://127.0.0.1:8000/v1#x','http://127.0.0.1:8000/v1/','http://example.com:8000/v1'])
    assert.throws(()=>localMainConnection({...base,baseUrl:endpoint}),/loopback/);
  const config={...base,baseUrl:'http://[::1]:8123/v1'};
  const c=localMainConnection(config);
  assert.equal(c.configIdentity,localMainConnection({baseUrl:config.baseUrl,...base}).configIdentity);
  assert.equal(c.models.getModels().length,1);assert.equal(c.route.streaming,false);
  assert.equal(c.route.deferred,false);assert.equal(c.route.maxRetries,0);assert.equal(c.route.paidFallback,false);
  assert.deepEqual(await c.authorize(),{apiKey:'local-no-secret'});
  assert.equal((await c.models.getAuth(LOCAL_MAIN_PROVIDER)).source,'local-no-secret');
  assert.throws(()=>localMainConnection({...config,model:'another'}),/profile/);
  assert.throws(()=>localMainConnection({...config,reasoning:'high'}),/profile/);
  assert.throws(()=>localMainConnection({...config,maxTokens:4097}),/profile/);
});

test('optional sampling preserves the captured legacy packet and canonical identity',()=>{
  const config={...base,baseUrl:'http://127.0.0.1:8818/v1'},connection=localMainConnection(config);
  const packet=localMainPacket(connection.config,normalizeContext(context));
  // Captured before the new profile existed; legacy recovery must keep bytes.
  assert.equal(createHash('sha256').update(JSON.stringify(packet)).digest('hex'),'fd906456025715d7e6f2bae5bee7b6a007b231fcbec04f307712a9a7753ee38b');
  assert.equal(connection.configIdentity,'3316a32e84d70c0271d0519b22dbbdc3e1106ad05988263b8d931c3d29999370');
  assert.equal(localMainConnection({...config,sampling:undefined}).configIdentity,connection.configIdentity);
  const official=localMainConnection({...config,sampling:'qwen3.8-official-v1'});
  assert.notEqual(official.configIdentity,connection.configIdentity);
  assert.equal(localMainConnection({sampling:'qwen3.8-official-v1',...config}).configIdentity,official.configIdentity);
  for(const sampling of [null,'latest','qwen3.8-official-v2',{temperature:1}])
    assert.throws(()=>localMainConnection({...config,sampling}),/profile/);
});

test('optional elapsed deadline is profile-pinned, range-checked and never changes model request bytes',()=>{
  const config={...base,baseUrl:'http://127.0.0.1:8818/v1'},legacy=localMainConnection(config);
  assert.equal(localMainConnection({...config,requestTimeoutMs:undefined}).configIdentity,legacy.configIdentity);
  for(const requestTimeoutMs of [null,'1800000',99,1800001,100.5,NaN,Infinity,{}])
    assert.throws(()=>localMainConnection({...config,requestTimeoutMs}),/profile/);
  for(const requestTimeoutMs of [100,1800000]){
    const selected=localMainConnection({...config,requestTimeoutMs});assert.equal(selected.config.requestTimeoutMs,requestTimeoutMs);
    assert.notEqual(selected.configIdentity,legacy.configIdentity);
    assert.equal(localMainConnection({requestTimeoutMs,...config}).configIdentity,selected.configIdentity);
    assert.deepEqual(localMainPacket(selected.config,normalizeContext(context)),localMainPacket(legacy.config,normalizeContext(context)));
    assert.equal(localMainPacket(selected.config,normalizeContext(context)).requestTimeoutMs,undefined);
  }
  assert.notEqual(localMainConnection({...config,requestTimeoutMs:100}).configIdentity,localMainConnection({...config,requestTimeoutMs:101}).configIdentity);
});

test('opted-in total elapsed deadline aborts trickling keepalive with unknown usage and no resend',{timeout:3000},async t=>{
  const f=await fixture(t,(_req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});res.write(' ');
    const timer=setInterval(()=>res.write(' '),15);res.on('close',()=>clearInterval(timer));
  },'medium',{requestTimeoutMs:140});
  const start=performance.now(),result=await infer(f,context,{reasoning:'medium',timeoutMs:900});
  assert.equal(result.stopReason,'error');assert.match(result.errorMessage,/usage-unconfirmed.*elapsed-timeout/);
  assert.equal(result.usage.totalTokens,0);assert.equal(f.packets.length,1);
  assert.ok(performance.now()-start<700,'profile deadline must bound longer explicit caller timeout despite response traffic');
});

test('opted-in profile keeps explicit shorter timeouts and external cancellation authoritative',{timeout:3000},async t=>{
  const f=await fixture(t,(_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.write(' ');
    const timer=setInterval(()=>res.write(' '),10);res.on('close',()=>clearInterval(timer));},'medium',{requestTimeoutMs:1000});
  const start=performance.now(),short=await infer(f,context,{reasoning:'medium',timeoutMs:70});
  assert.match(short.errorMessage,/usage-unconfirmed.*elapsed-timeout/);assert.ok(performance.now()-start<600);
  const controller=new AbortController();const cancelled=infer(f,context,{reasoning:'medium',signal:controller.signal});
  setTimeout(()=>controller.abort(),30);assert.equal((await cancelled).stopReason,'aborted');assert.equal(f.packets.length,2);
});

test('opted-in 32K profile retains short counter requests and fail-closed completion codec',async t=>{
  const {ClientRequest}=await import('node:http');const original=ClientRequest.prototype.setTimeout,seen=[];
  t.mock.method(ClientRequest.prototype,'setTimeout',function(ms,cb){seen.push(ms);return original.call(this,ms,cb);});
  const f=await fixture(t,(req,res)=>{
    if(req.url==='/apply-template')json(res,{prompt:'rendered exact prompt'});
    else if(req.url==='/tokenize')json(res,{tokens:[1,2,3]});
    else json(res,response({usage:undefined}));
  },'xhigh',{sampling:'qwen3.8-official-v1',contextWindow:98304,maxTokens:32768,requestTimeoutMs:1800000});
  assert.equal(await f.connection.localContextCounter.count(context),3);assert.deepEqual(seen,[15000,15000]);
  const invalid=await infer(f,context,{reasoning:'xhigh'});assert.equal(invalid.stopReason,'error');assert.match(invalid.errorMessage,/usage-unconfirmed/);
  assert.equal(invalid.usage.totalTokens,0);assert.equal(seen.at(-1),1800000);
  assert.ok(f.packets.every(p=>p.body.requestTimeoutMs===undefined));assert.equal(f.packets.length,3);
});

test('xhigh is explicit, official-profile-only, and has a separate canonical identity',()=>{
  const config={...base,baseUrl:'http://127.0.0.1:8818/v1',reasoning:'xhigh'};
  assert.throws(()=>localMainConnection(config),/profile/);
  const c=localMainConnection({...config,sampling:'qwen3.8-official-v1'}),model=c.models.getModels()[0];
  assert.equal(model.reasoning,true);assert.equal(model.thinkingLevelMap.xhigh,'xhigh');assert.equal(model.thinkingLevelMap.medium,null);
  assert.notEqual(c.configIdentity,localMainConnection({...c.config,reasoning:'medium'}).configIdentity);
});

test('available-tool protocol is opt-in, requires official tuning, and preserves the model packet',()=>{
  const config={...base,baseUrl:'http://127.0.0.1:8818/v1',sampling:'qwen3.8-official-v1'};
  const legacy=localMainConnection(config),selected=localMainConnection({...config,toolProtocol:'qwen3.8-available-v1'});
  assert.notEqual(legacy.configIdentity,selected.configIdentity);
  assert.deepEqual(localMainPacket(legacy.config,normalizeContext(context)),localMainPacket(selected.config,normalizeContext(context)));
  assert.equal(localMainConnection({...config,toolProtocol:undefined}).configIdentity,legacy.configIdentity);
  for(const toolProtocol of [null,'latest','available-v2',{}])assert.throws(()=>localMainConnection({...config,toolProtocol}),/profile/);
  assert.throws(()=>localMainConnection({...base,baseUrl:config.baseUrl,toolProtocol:'qwen3.8-available-v1'}),/profile/);
});

test('xhigh preserves thought/tool history and rejects a lower-effort caller before sending',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response({choices:[{finish_reason:'stop',message:{role:'assistant',content:'done',reasoning_content:'reasoning'}}]})),
    'xhigh',{sampling:'qwen3.8-official-v1'});
  const ctx={...context,messages:[...context.messages,{role:'assistant',content:[{type:'thinking',thinking:'earlier reasoning'},
    {type:'toolCall',id:'e1',name:'echo',arguments:{text:'hello'}}],timestamp:2},{role:'toolResult',toolCallId:'e1',toolName:'echo',
    content:[{type:'text',text:'hello'}],isError:false,timestamp:3}]};
  const result=await infer(f,ctx,{reasoning:'xhigh'});assert.equal(result.stopReason,'stop');assert.equal(result.content[0].thinking,'reasoning');
  const body=f.packets[0].body;assert.equal(body.reasoning_effort,'xhigh');assert.equal(body.temperature,1);assert.equal(body.min_p,0);
  assert.deepEqual(body.chat_template_kwargs,{enable_thinking:true,preserve_thinking:true});assert.equal(body.messages.at(-2).reasoning_content,'earlier reasoning');
  for(const options of [{},{reasoning:'medium'},{reasoning:'high'}])assert.equal((await infer(f,ctx,options)).stopReason,'error');
  assert.equal(f.packets.length,1);
});

test('thinkingHistory latest resends only the newest reasoning of the current exchange; omission keeps every block',()=>{
  const config={...base,baseUrl:'http://127.0.0.1:8818/v1',reasoning:'medium',sampling:'qwen3.8-official-v1'};
  const step=(n)=>[{role:'assistant',content:[{type:'thinking',thinking:'thought '+n},{type:'toolCall',id:'c'+n,name:'echo',arguments:{text:String(n)}}],timestamp:n*2},
    {role:'toolResult',toolCallId:'c'+n,toolName:'echo',content:[{type:'text',text:String(n)}],isError:false,timestamp:n*2+1}];
  const ctx={...context,messages:[...context.messages,...step(1),...step(2),...step(3)]};
  const thoughts=(c,cfg)=>localMainPacket(localMainConnection(cfg).config,normalizeContext(c),{reasoning:'medium'}).messages
    .filter(m=>m.role==='assistant').map(m=>m.reasoning_content??null);
  assert.deepEqual(thoughts(ctx,config),['thought 1','thought 2','thought 3'],'legacy keeps all');
  const latest={...config,thinkingHistory:'latest'};
  assert.deepEqual(thoughts(ctx,latest),[null,null,'thought 3']);
  const later={...ctx,messages:[...ctx.messages,{role:'user',content:'next question',timestamp:99}]};
  assert.deepEqual(thoughts(later,latest),[null,null,null],'a new user message ends the exchange');
  const legacy=localMainConnection(config),selected=localMainConnection(latest);
  assert.notEqual(legacy.configIdentity,selected.configIdentity);
  assert.equal(localMainConnection({...config,thinkingHistory:undefined}).configIdentity,legacy.configIdentity);
  assert.deepEqual(localMainPacket(selected.config,normalizeContext(context),{reasoning:'medium'}),localMainPacket(legacy.config,normalizeContext(context),{reasoning:'medium'}),
    'no reasoning history means identical bytes');
  for(const thinkingHistory of [null,'all','none',{}])assert.throws(()=>localMainConnection({...config,thinkingHistory}),/profile/);
  assert.throws(()=>localMainConnection({...base,baseUrl:config.baseUrl,thinkingHistory:'latest'}),/profile/,'needs a thinking profile');
  const vllm=localMainConnection({...latest,server:{kind:'vllm',servedModel:'qwen3.8-27b',apiKeyFile:'C:/no/key.txt'}});
  assert.deepEqual(localMainPacket(vllm.config,normalizeContext(ctx),{reasoning:'medium'}).messages.filter(m=>m.role==='assistant').map(m=>m.reasoning??null),
    [null,null,'thought 3'],'the vLLM field follows the same rule');
});

for(const [reasoning,expected] of [['medium',{temperature:1,top_p:0.95,top_k:20,min_p:0,presence_penalty:0,repeat_penalty:1}],
 ['none',{temperature:0.7,top_p:0.8,top_k:20,min_p:0,presence_penalty:1.5,repeat_penalty:1}]])
test('official '+reasoning+' profile reaches the HTTP request and rejects caller overrides',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()),reasoning,{sampling:'qwen3.8-official-v1'});
  assert.equal((await infer(f,context,reasoning==='medium'?{reasoning}:{})).stopReason,'stop');
  const body=f.packets[0].body;
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key=>[key,body[key]])),expected);
  assert.equal(body.repetition_penalty,undefined);assert.equal(body.reasoning_effort,reasoning==='medium'?'medium':undefined);
  assert.equal(body.chat_template_kwargs.preserve_thinking,reasoning==='medium');
  assert.equal(f.packets[0].headers.authorization,undefined);
  assert.equal((await infer(f,context,{...(reasoning==='medium'?{reasoning}:{}),temperature:0})).stopReason,'error');
  assert.equal(f.packets.length,1);
});

test('full packets preserve host tools, calls/results, pinned model and provider usage',async t=>{
  const f=await fixture(t,(_req,res,packets)=>json(res,packets.length===1?response({choices:[{
    finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call-1',type:'function',
      function:{name:'echo',arguments:'{"text":"hello"}'}}]}}]}):response()));
  assert.equal(f.packets.length,0);await f.connection.authorize();assert.equal(f.packets.length,0);
  const first=await infer(f);assert.equal(first.stopReason,'toolUse',first.errorMessage);
  assert.deepEqual(first.content,[{type:'toolCall',id:'call-1',name:'echo',arguments:{text:'hello'}}]);
  const final=await infer(f,{...context,messages:[...context.messages,first,{role:'toolResult',toolCallId:'call-1',
    toolName:'echo',content:[{type:'text',text:'hello result'}],isError:false,timestamp:2}]});
  assert.equal(final.stopReason,'stop');assert.deepEqual(final.usage,{input:15,output:7,cacheRead:3,cacheWrite:0,
    totalTokens:25,reasoning:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}});
  for(const p of f.packets){assert.equal(p.method,'POST');assert.equal(p.url,'/v1/chat/completions');
    assert.equal(p.headers.authorization,undefined);assert.equal(p.body.model,base.model);assert.equal(p.body.max_tokens,256);
    assert.equal(p.body.stream,false);assert.deepEqual(p.body.chat_template_kwargs,{enable_thinking:false,preserve_thinking:false});
    assert.equal(p.body.tools[0].function.name,'echo');assert.equal(p.body.tools[0].function.parameters.properties.text.type,'string');
    assert.equal(p.body.messages[0].content,'Host instruction');assert.equal(p.body.reasoning_effort,undefined);}
  assert.deepEqual(f.packets[1].body.messages.at(-2).tool_calls,[{id:'call-1',type:'function',function:{name:'echo',arguments:'{"text":"hello"}'}}]);
  assert.deepEqual(f.packets[1].body.messages.at(-1),{role:'tool',tool_call_id:'call-1',content:'hello result'});
});

test('missing and malformed usage never becomes a successful receipt',async t=>{
  const values=[undefined,{prompt_tokens:18,completion_tokens:7},
    {prompt_tokens:'18',completion_tokens:7,total_tokens:25},
    {prompt_tokens:-1,completion_tokens:7,total_tokens:6},
    {prompt_tokens:18,completion_tokens:7,total_tokens:26},
    {...usage,prompt_tokens_details:{cached_tokens:19}}];
  let index=0;const f=await fixture(t,(_req,res)=>json(res,response({usage:values[index++]})));
  for(const _value of values){const result=await infer(f);assert.equal(result.stopReason,'error');
    assert.match(result.errorMessage,/usage-unconfirmed/);}
  assert.equal(f.packets.length,values.length);
});

test('unexpected models, thinking, tool JSON and finish reasons fail closed',async t=>{
  const values=[response({model:'other'}),response({choices:[]}),response({choices:[{finish_reason:'stop',
    message:{role:'assistant',content:'ok',reasoning_content:'hidden thoughts'}}]}),
    response({choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{
      id:'bad',type:'function',function:{name:'echo',arguments:'[]'}}]}}]}),
    response({choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{
      id:'bad',type:'function',function:{name:'echo',arguments:'not JSON'}}]}}]}),
    response({choices:[{finish_reason:'content_filter',message:{role:'assistant',content:null}}]})];
  let index=0;const f=await fixture(t,(_req,res)=>json(res,values[index++]));
  for(const _value of values)assert.equal((await infer(f)).stopReason,'error');
  assert.equal(f.packets.length,values.length);
});

test('redirect never reaches another loopback server and HTTP failure does not retry',async t=>{
  let targets=0;const target=createServer((_req,res)=>{targets++;json(res,response());});
  target.listen(0,'127.0.0.1');await once(target,'listening');
  t.after(async()=>{target.closeAllConnections();await new Promise(resolve=>target.close(resolve));});
  const f=await fixture(t,(_req,res,packets)=>{res.writeHead(packets.length===1?307:503,
    {location:`http://127.0.0.1:${target.address().port}/v1/chat/completions`});res.end();});
  assert.match((await infer(f)).errorMessage,/redirect-denied/);assert.equal(targets,0);assert.equal(f.packets.length,1);
  assert.match((await infer(f)).errorMessage,/http-error:503/);assert.equal(f.packets.length,2);assert.equal(targets,0);
});

test('cancellation aborts an in-flight request and pre-abort sends nothing',{timeout:3000},async t=>{
  let received;const arrival=new Promise(resolve=>{received=resolve;});
  const f=await fixture(t,()=>received());
  const controller=new AbortController();const pending=infer(f,context,{signal:controller.signal});
  await arrival;controller.abort();assert.equal((await pending).stopReason,'aborted');assert.equal(f.packets.length,1);
  const preaborted=await infer(f,context,{signal:controller.signal});
  assert.ok(['aborted','error'].includes(preaborted.stopReason));assert.equal(f.packets.length,1);
  await assert.rejects(()=>f.connection.authorize(controller.signal),/abort/i);
});

test('pin bypass, unknown controls, credentials, deferred and caller transport overrides fail before send',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()));
  for(const options of [{reasoning:'high'},{reasoningEffort:'low'},{samplingParams:{model:'evil'}},
    {maxTokens:257},{maxRetries:1},{deferred:true},{transport:'websocket'},{apiKey:'secret'},{headers:{authorization:'Bearer secret'}},
    {fetch:globalThis.fetch},{onPayload:()=>({model:'evil'})},{env:{OPENAI_API_KEY:'secret'}}]){
    assert.equal((await infer(f,context,options)).stopReason,'error');}
  for(const changes of [{id:'evil'},{baseUrl:'http://example.com/v1'},{maxTokens:999},{contextWindow:8192}])
    assert.equal((await f.connection.models.completeSimple({...f.model,...changes},context)).stopReason,'error');
  assert.equal(f.packets.length,0);
});

 test('medium thinking preserves reasoning across text and tool rounds with confirmed total usage',async t=>{
  const f=await fixture(t,(_req,res,packets)=>json(res,response({usage:{prompt_tokens:18,completion_tokens:7,total_tokens:25},choices:[{
    finish_reason:packets.length===1?'tool_calls':'stop',message:{role:'assistant',content:packets.length===1?'checking':'done',reasoning_content:'Think before answering',
      ...(packets.length===1?{tool_calls:[{id:'call-1',type:'function',function:{name:'echo',arguments:'{"text":"hello"}'}}]}:{})}}]})), 'medium');
  assert.equal(f.model.reasoning,true);assert.equal(f.connection.route.reasoning,'medium');
  const first=await infer(f,context,{reasoning:'medium'});
  assert.equal(first.stopReason,'toolUse',first.errorMessage);
  assert.deepEqual(first.content.slice(0,2),[{type:'thinking',thinking:'Think before answering'},{type:'text',text:'checking'}]);
  assert.equal(first.content[0].thinkingSignature,undefined);assert.equal(first.usage.output,7);assert.equal(first.usage.totalTokens,25);
  assert.equal(first.usage.reasoning,undefined);
  const ctx={...context,messages:[...context.messages,first,{role:'toolResult',toolCallId:'call-1',toolName:'echo',
    content:[{type:'text',text:'hello result'}],isError:false,timestamp:2}]};
  const events=[];for await(const event of f.connection.models.streamSimple(f.model,ctx,{reasoning:'medium'}))events.push(event);
  assert.deepEqual(events.map(e=>e.type),['start','done']);
  assert.deepEqual(events.at(-1).message.content,[{type:'thinking',thinking:'Think before answering'},{type:'text',text:'done'}]);
  for(const packet of f.packets){assert.equal(packet.body.reasoning_effort,'medium');
    assert.deepEqual(packet.body.chat_template_kwargs,{enable_thinking:true,preserve_thinking:true});}
  assert.equal(f.packets[1].body.messages.at(-2).reasoning_content,'Think before answering');
  assert.equal(f.packets[1].body.messages.at(-2).content,'checking');assert.equal(f.packets[1].body.messages.at(-2).tool_calls.length,1);
});

test('medium thinking requires exact effort and rejects malformed or opaque history before sending',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()),'medium');
  for(const options of [{},{reasoning:'none'},{reasoning:'low'},{reasoning:'high'}])
    assert.equal((await infer(f,context,options)).stopReason,'error');
  assert.equal((await f.connection.models.completeSimple({...f.model,reasoning:false},context,{reasoning:'medium'})).stopReason,'error');
  for(const thought of [{type:'thinking',thinking:42},{type:'thinking',thinking:'private',redacted:true},
    {type:'thinking',thinking:'private',thinkingSignature:'opaque'}]) {
    const ctx={...context,messages:[...context.messages,{role:'assistant',content:[thought],timestamp:1}]};
    assert.equal((await infer(f,ctx,{reasoning:'medium'})).stopReason,'error');
  }
  assert.equal(f.packets.length,0);
});

test('medium malformed thinking fails closed; supplied timeout aborts with unknown usage and no retry',async t=>{
  const f=await fixture(t,(_req,res,packets)=>{if(packets.length===1)json(res,response({choices:[{finish_reason:'stop',
    message:{role:'assistant',content:'ok',reasoning_content:{text:'not string'}}}]}));},'medium');
  const malformed=await infer(f,context,{reasoning:'medium'});assert.equal(malformed.stopReason,'error');
  const timeout=await infer(f,context,{reasoning:'medium',timeoutMs:30});assert.equal(timeout.stopReason,'error');
  assert.match(timeout.errorMessage,/usage-unconfirmed.*timeout/);assert.equal(f.packets.length,2);
});

test('none profile rejects thinking history and keeps canonical config identity',async t=>{
  const f=await fixture(t,(_req,res)=>json(res,response()));
  const ctx={...context,messages:[...context.messages,{role:'assistant',content:[{type:'thinking',thinking:'old'}],timestamp:1}]};
  assert.equal((await infer(f,ctx)).stopReason,'error');assert.equal(f.packets.length,0);
  const medium=localMainConnection({...f.connection.config,reasoning:'medium'});
  assert.notEqual(medium.configIdentity,f.connection.configIdentity);
});



test('profile default timeouts are finite; explicit timeout remains authoritative',async t=>{
  const {ClientRequest}=await import('node:http');
  const original=ClientRequest.prototype.setTimeout;const seen=[];
  t.mock.method(ClientRequest.prototype,'setTimeout',function(ms,cb){seen.push(ms);return original.call(this,ms,cb);});
  const none=await fixture(t,(_req,res)=>json(res,response()));
  const medium=await fixture(t,(_req,res)=>json(res,response()),'medium');
  assert.equal((await infer(none)).stopReason,'stop');
  assert.equal((await infer(medium,context,{reasoning:'medium'})).stopReason,'stop');
  assert.equal((await infer(medium,context,{reasoning:'medium',timeoutMs:9000})).stopReason,'stop');
  assert.deepEqual(seen,[120000,600000,9000]);
});

test('medium usage breakdown never doubles output and cancellation never confirms unknown usage',async t=>{
  let arrive;const arrived=new Promise(resolve=>{arrive=resolve;});
  const f=await fixture(t,(_req,res,packets)=>{
    if(packets.length===1)json(res,response({usage:{...usage,completion_tokens_details:{reasoning_tokens:5}},
      choices:[{finish_reason:'stop',message:{role:'assistant',content:'ok',reasoning_content:'thought'}}]}));
    else if(packets.length===2)json(res,response({usage:{...usage,completion_tokens_details:{reasoning_tokens:8}}}));
    else arrive();
  },'medium');
  const valid=await infer(f,context,{reasoning:'medium'});assert.equal(valid.usage.reasoning,5);
  assert.equal(valid.usage.output,7);assert.equal(valid.usage.totalTokens,25);
  assert.match((await infer(f,context,{reasoning:'medium'})).errorMessage,/usage-unconfirmed/);
  const controller=new AbortController();const pending=infer(f,context,{reasoning:'medium',signal:controller.signal});
  await arrived;controller.abort();const cancelled=await pending;
  assert.equal(cancelled.stopReason,'aborted');assert.match(cancelled.errorMessage,/usage-unconfirmed/);
  assert.equal(f.packets.length,3);assert.equal(cancelled.usage.totalTokens,0);
});
const vllmKey='fixture-not-a-credential';
function vllmFixture(t,handler,reasoning='none'){
  const dir=mkdtempSync(join(tmpdir(),'mira-vllm-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const apiKeyFile=join(dir,'key.txt');writeFileSync(apiKeyFile,vllmKey+'\n');
  return {apiKeyFile,start:()=>fixture(t,handler,reasoning,{sampling:'qwen3.8-official-v1',
    server:{kind:'vllm',servedModel:'qwen3.8-27b',apiKeyFile}})};
}
test('vLLM profile keeps the Mira model name, sends the served name and key, and uses vLLM field names',async t=>{
  const {start,apiKeyFile}=vllmFixture(t,(req,res,packets)=>json(res,{id:'c',model:'qwen3.8-27b',
    usage:{prompt_tokens:18,completion_tokens:7,total_tokens:25,prompt_tokens_details:null,completion_tokens_details:null},
    choices:[{finish_reason:'stop',message:{role:'assistant',content:'ok',reasoning:'thought',reasoning_content:null}}]}),'medium');
  const f=await start();
  assert.equal(f.model.id,'Qwen3.8-27B');assert.equal(f.connection.config.server.apiKeyFile,apiKeyFile);
  assert.ok(!JSON.stringify(f.connection.config).includes(vllmKey));
  const message=await infer(f,context,{reasoning:'medium'});
  const packet=f.packets[0];
  assert.equal(packet.headers.authorization,'Bearer '+vllmKey);assert.equal(packet.body.model,'qwen3.8-27b');
  assert.equal(packet.body.repetition_penalty,1);assert.equal('repeat_penalty' in packet.body,false);
  assert.deepEqual(message.usage.cacheRead,0);assert.equal(message.model,'Qwen3.8-27B');
  assert.deepEqual(message.content.map(item=>item.type),['thinking','text']);
});
test('a same-size key rotation with the same mtime changes the next Authorization header',async t=>{
  const {start,apiKeyFile}=vllmFixture(t,(_req,res)=>json(res,response({model:'qwen3.8-27b'})));
  const f=await start(),rotated='rotated'+vllmKey.slice(7),mtime=new Date('2025-01-01T00:00:00Z');
  utimesSync(apiKeyFile,mtime,mtime);
  assert.equal((await infer(f)).stopReason,'stop');
  writeFileSync(apiKeyFile,rotated+'\n');
  utimesSync(apiKeyFile,mtime,mtime);
  assert.equal((await infer(f)).stopReason,'stop');
  assert.deepEqual(f.packets.map(packet=>packet.headers.authorization),['Bearer '+vllmKey,'Bearer '+rotated]);
});
test('vLLM profile counts through /tokenize with the packet tools and sends thinking history as reasoning',async t=>{
  const {start}=vllmFixture(t,(req,res)=>json(res,{count:321,max_model_len:40960,tokens:[]}));
  const f=await start();
  assert.equal(await f.connection.localContextCounter.count(context),321);
  const packet=f.packets[0];
  assert.equal(packet.url,'/tokenize');assert.equal(packet.body.model,'qwen3.8-27b');assert.equal(packet.body.add_generation_prompt,true);
  assert.equal(packet.body.tools[0].function.name,'echo');assert.equal(packet.headers.authorization,'Bearer '+vllmKey);
  assert.deepEqual(Object.keys(packet.body).sort(),['add_generation_prompt','chat_template_kwargs','messages','model','tools']);
  const thinking=localMainPacket({...base,reasoning:'medium',baseUrl:'http://127.0.0.1:18020/v1',server:{kind:'vllm',servedModel:'qwen3.8-27b',apiKeyFile:'C:/k'}},
    normalizeContext({messages:[{role:'user',content:'q',timestamp:1},{role:'assistant',content:[{type:'thinking',thinking:'t'},{type:'text',text:'a'}],timestamp:2}]}),{reasoning:'medium'});
  const history=thinking.messages.find(m=>m.role==='assistant');assert.equal(history.reasoning,'t');assert.equal('reasoning_content' in history,false);
});
test('input that does not fit the real vLLM window stops before generation; input that fits still proceeds',async t=>{
  const fits=vllmFixture(t,(req,res)=>json(res,{count:321,max_model_len:2048,tokens:[]}));
  assert.equal(await (await fits.start()).connection.localContextCounter.count(context),321);
  const {start}=vllmFixture(t,(req,res)=>json(res,{count:2048,max_model_len:2048,tokens:[]}));
  const f=await start();
  await assert.rejects(f.connection.localContextCounter.count(context),/server-window-exceeded: input 2048 tokens >= server max_model_len 2048 \(configured contextWindow 4096\)/);
  // With adaptive generation the send path counts first too, so nothing reaches /v1/chat/completions.
  const g=await fixture(t,(req,res)=>json(res,{count:2048,max_model_len:2048,tokens:[]}),'medium',{sampling:'qwen3.8-official-v1',
    server:f.connection.config.server,generation:{mode:'adaptive',minOutputTokens:128}});
  const sent=await infer(g,context,{reasoning:'medium'});
  assert.match(sent.errorMessage,/server-window-exceeded/);assert.ok(g.packets.length>0&&g.packets.every(p=>p.url==='/tokenize'));
  // A server window at least as large as the configured one leaves an oversized input to the host budget (capacity stop),
  // so the count is returned rather than reported as a counting failure.
  const wide=vllmFixture(t,(req,res)=>json(res,{count:5000,max_model_len:4096,tokens:[]}));
  assert.equal(await (await wide.start()).connection.localContextCounter.count(context),5000);
});
test('a non-200 reply keeps a short excerpt of the server error body',async t=>{
  const {start}=vllmFixture(t,(req,res)=>{
    if(req.url==='/tokenize')return json(res,{count:321,max_model_len:4096,tokens:[]});
    res.writeHead(400,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{message:'This model\'s maximum context length is 4096 tokens.\n'+'x'.repeat(5000)}}));});
  const f=await start();
  const failed=await infer(f,context);
  assert.match(failed.errorMessage,/local-main-http-error:400 .*maximum context length is 4096 tokens\./);
  assert.ok(!failed.errorMessage.includes('\n'));assert.ok(failed.errorMessage.length<420);
});
test('local-main accepts all reasoning levels at 262144 and rejects oversized or unknown profiles',()=>{
  const config={...base,baseUrl:'http://127.0.0.1:18020/v1',model:'local-main',contextWindow:262144,sampling:'qwen4-official-v1'};
  for(const reasoning of ['none','low','medium','high','xhigh']){
    const {models}=localMainConnection({...config,reasoning});
    assert.equal(models.getModel(LOCAL_MAIN_PROVIDER,'local-main').contextWindow,262144);
  }
  assert.throws(()=>localMainConnection({...config,contextWindow:262145}),/invalid-local-main-model-profile/);
  assert.throws(()=>localMainConnection({...config,model:'another'}),/invalid-local-main-model-profile/);
});

test('vLLM profile is rejected unless fully specified, and llama.cpp profiles keep their request bytes',()=>{
  const baseUrl='http://127.0.0.1:18020/v1';
  for(const server of [{kind:'vllm',servedModel:'qwen3.8-27b'},{kind:'other',servedModel:'q',apiKeyFile:'C:/k'},
    {kind:'vllm',servedModel:'bad name',apiKeyFile:'C:/k'},{kind:'vllm',servedModel:'q',apiKeyFile:'relative/k'},
    {kind:'vllm',servedModel:'q',apiKeyFile:'C:/k',extra:1},null])
    assert.throws(()=>localMainConnection({...base,baseUrl,server}),/invalid-local-server/);
  const legacy=localMainPacket({...base,baseUrl,sampling:'qwen3.8-official-v1'},normalizeContext(context));
  assert.equal(legacy.model,'Qwen3.8-27B');assert.equal(legacy.repeat_penalty,1);assert.equal('repetition_penalty' in legacy,false);
  assert.notEqual(localMainConnection({...base,baseUrl}).configIdentity,
    localMainConnection({...base,baseUrl,server:{kind:'vllm',servedModel:'qwen3.8-27b',apiKeyFile:'C:/k'}}).configIdentity);
});

test('a connection that never opens is retried once, then reported as not sent; an opened one stays unknown (ablation 2026-12-01)',async t=>{
 // A free port with nothing listening: connection refused, so no byte of the request left.
 const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
 const refused=localMainConnection({...base,baseUrl:`http://127.0.0.1:${port}/v1`});
 const started=Date.now();
 const lost=await refused.models.completeSimple(refused.models.getModel(LOCAL_MAIN_PROVIDER,base.model),context,{...await refused.authorize(),maxRetries:0,deferred:false});
 assert.equal(lost.stopReason,'error');assert.match(lost.errorMessage,/^request-not-sent: local-main-not-connected: /);
 assert.ok(Date.now()-started>=1900,'one reconnect after a pause');
 // The server comes back during the pause: the one reconnect delivers the request.
 const late=createServer(async(req,res)=>{for await(const _ of req);json(res,response());});
 setTimeout(()=>late.listen(port,'127.0.0.1'),300);t.after(()=>new Promise(r=>{late.closeAllConnections();late.close(r);}));
 const back=await refused.models.completeSimple(refused.models.getModel(LOCAL_MAIN_PROVIDER,base.model),context,{...await refused.authorize(),maxRetries:0,deferred:false});
 assert.equal(back.stopReason,'stop');
 // Connected, then the server drops the socket: the request may have arrived, so it is not called not-sent.
 const f=await fixture(t,(req)=>req.socket.destroy());
 const dropped=await infer(f);assert.equal(dropped.stopReason,'error');assert.match(dropped.errorMessage,/^local-main-usage-unconfirmed: /);
 assert.equal(f.packets.length,1);
});

test('Cyber-Frost-35B behind a llama-cpp proxy uses llama.cpp field names, bearer key, and /apply-template + /tokenize',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-llama-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const apiKeyFile=join(dir,'key.txt');writeFileSync(apiKeyFile,vllmKey+'\n');
  const f=await fixture(t,(req,res)=>{
    if(req.url==='/apply-template')return json(res,{prompt:'<|im_start|>user\nhi<|im_end|>'});
    if(req.url==='/tokenize')return json(res,{tokens:[1,2,3,4,5]});
    return json(res,{id:'c',model:'cyber-frost-35b',usage:{prompt_tokens:5,completion_tokens:4,total_tokens:9},
      choices:[{finish_reason:'stop',message:{role:'assistant',content:'ok',reasoning_content:'thought'}}]});
  },'high',{model:'Cyber-Frost-35B',contextWindow:131072,maxTokens:32768,sampling:'qwen4-official-v1',
    server:{kind:'llama-cpp',servedModel:'cyber-frost-35b',apiKeyFile}});
  assert.throws(()=>localMainConnection({...base,baseUrl:'http://127.0.0.1:18020/v1',model:'Cyber-Frost-35B',reasoning:'medium',sampling:'qwen4-official-v1'}),/invalid-local-main-model-profile/);
  assert.equal(await f.connection.localContextCounter.count(context),5);
  assert.deepEqual(f.packets.slice(0,2).map(p=>p.url),['/apply-template','/tokenize']);
  assert.equal(f.packets[0].headers.authorization,'Bearer '+vllmKey);
  const message=await infer({...f,model:f.connection.models.getModel(LOCAL_MAIN_PROVIDER,'Cyber-Frost-35B')},context,{reasoning:'high'});
  const send=f.packets[2];
  assert.equal(send.body.model,'cyber-frost-35b');assert.equal(send.body.reasoning_effort,'high');assert.equal(send.body.repeat_penalty,1);assert.equal('repetition_penalty' in send.body,false);
  assert.equal(message.model,'Cyber-Frost-35B');assert.deepEqual(message.content.map(i=>i.type),['thinking','text']);
});

test('Cyber-Frost-35B streaming mode parses SSE deltas, emits live events, and requires final usage',async t=>{
  const {liveStreamHub,withLiveWorkContext}=await import('../src/runtime/host/live-stream.ts');
  const dir=mkdtempSync(join(tmpdir(),'mira-stream-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const apiKeyFile=join(dir,'key.txt');writeFileSync(apiKeyFile,vllmKey+'\n');
  const seen=[];const unsub=liveStreamHub.subscribe(e=>seen.push(e));t.after(unsub);
  const f=await fixture(t,(req,res)=>{
    if(req.url==='/apply-template')return json(res,{prompt:'<|im_start|>user\nhi<|im_end|>'});
    if(req.url==='/tokenize')return json(res,{tokens:[1,2,3,4,5]});
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: '+JSON.stringify({id:'s1',model:'cyber-frost-35b',choices:[{index:0,delta:{role:'assistant',reasoning_content:'plan '},finish_reason:null}]})+'\n\n');
    res.write('data: '+JSON.stringify({id:'s1',model:'cyber-frost-35b',choices:[{index:0,delta:{content:'你好'},finish_reason:null}]})+'\n\n');
    res.write('data: '+JSON.stringify({id:'s1',model:'cyber-frost-35b',choices:[{index:0,delta:{content:'！'},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}})+'\n\n');
    res.end('data: [DONE]\n\n');
  },'high',{model:'Cyber-Frost-35B',contextWindow:98304,maxTokens:32768,sampling:'qwen4-official-v1',streaming:true,
    server:{kind:'llama-cpp',servedModel:'cyber-frost-35b',apiKeyFile}});
  const message=await withLiveWorkContext('stream-work',()=>infer({...f,model:f.connection.models.getModel(LOCAL_MAIN_PROVIDER,'Cyber-Frost-35B')},context,{reasoning:'high'}));
  assert.equal(message.stopReason,'stop');
  assert.deepEqual(message.content,[{type:'thinking',thinking:'plan '},{type:'text',text:'你好！'}]);
  assert.equal(message.usage.totalTokens,8);
  assert.ok(seen.some(e=>e.kind==='delta'&&e.workId==='stream-work'&&e.channel==='thinking'&&e.text==='plan '));
  assert.ok(seen.some(e=>e.kind==='delta'&&e.workId==='stream-work'&&e.channel==='text'&&e.text==='你好'));
  assert.ok(seen.some(e=>e.kind==='delta-done'&&e.workId==='stream-work'));
});

test('openai-compatible server (Strata / LM Studio / Ollama) works keyless on loopback, estimates tokens locally, and streams cleanly',async t=>{
  let templateHits=0,tokenizeHits=0;
  const f=await fixture(t,(req,res)=>{
    if(req.url==='/apply-template'){templateHits++;res.writeHead(404).end();return;}
    if(req.url==='/tokenize'){tokenizeHits++;res.writeHead(404).end();return;}
    if(req.url==='/v1/chat/completions'||req.url==='/chat/completions'){
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('data: '+JSON.stringify({id:'s2',model:'strata-canonical-pack-id',choices:[{index:0,delta:{role:'assistant',reasoning_content:'思考中 '},finish_reason:null}]})+'\n\n');
      res.write('data: '+JSON.stringify({id:'s2',model:'strata-canonical-pack-id',choices:[{index:0,delta:{content:'Strata 接通'},finish_reason:'stop'}],usage:{prompt_tokens:22,completion_tokens:4,total_tokens:26}})+'\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404).end();
  },'high',{
    model:'local-main',contextWindow:131072,maxTokens:32768,sampling:'qwen4-official-v1',streaming:true,
    generation:{mode:'adaptive',minOutputTokens:16384},
    server:{kind:'openai-compatible',servedModel:'qwen4-35b-a3b:balanced'}
  });
  const count=await f.connection.localContextCounter.count(context);
  assert.ok(Number.isSafeInteger(count)&&count>0);
  assert.equal(templateHits,0);
  assert.equal(tokenizeHits,0);

  const packet=localMainPacket({...f.connection.config},normalizeContext(context),{reasoning:'high'});
  assert.equal(packet.model,'qwen4-35b-a3b:balanced');
  assert.equal('chat_template_kwargs' in packet,false);
  assert.equal('repeat_penalty' in packet,false);
  assert.equal('repetition_penalty' in packet,false);
  assert.equal('top_k' in packet,false);
  assert.equal('min_p' in packet,false);

  const message=await infer({...f,model:f.connection.models.getModel(LOCAL_MAIN_PROVIDER,'local-main')},context,{reasoning:'high'});
  assert.equal(message.stopReason,'stop');
  assert.deepEqual(message.content,[{type:'thinking',thinking:'思考中 '},{type:'text',text:'Strata 接通'}]);
  assert.equal(f.packets.length,1);
  assert.equal(f.packets[0].headers.authorization,undefined);

  assert.throws(()=>localMainConnection({model:'local-main',contextWindow:131072,maxTokens:32768,reasoning:'high',sampling:'qwen4-official-v1',
    baseUrl:'https://example.com/v1',server:{kind:'openai-compatible',servedModel:'qwen4-35b-a3b:balanced'}}),/local-main-literal-loopback-required/);
  assert.throws(()=>localMainConnection({...base,baseUrl:'http://127.0.0.1:18020/v1',
    server:{kind:'vllm',servedModel:'qwen3.8-27b'}}),/invalid-local-server/);
});

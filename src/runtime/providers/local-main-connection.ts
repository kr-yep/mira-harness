import {request,type ClientRequest,type IncomingMessage} from 'node:http';
import {readFileSync,statSync,type BigIntStats} from 'node:fs';
import {resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {createModels, createProvider, createAssistantMessageEventStream, collapseSystemMessages,normalizeContext,
  getCurrentTools, getSystemMessageText, type Model, type Api, type TranscriptContext,type Context,
  type SimpleStreamOptions, type AssistantMessage, type Usage} from '@earendil-works/pi-ai';
import {REQUEST_NOT_SENT,type MainAuth} from '../main/main-journal.ts';
import {localContextBudget,localGenerationSelection,type LocalContextCounter,type AdaptiveGenerationPolicy} from './local-context-budget.ts';
import {localThinkingSelection,validateLocalThinkingBudget,type LocalThinkingBudgetPolicy} from './local-thinking-budget.ts';
import {liveStreamHub,currentLiveWorkId} from '../host/live-stream.ts';

const apiKeys=new Map<string,{stat:BigIntStats;key:string}>();

export function readLocalApiKey(file:string):string {
  const path=resolve(file);
  try{
    const stat=statSync(path,{bigint:true}),cached=apiKeys.get(path);
    if(cached&&stat.ino===cached.stat.ino&&stat.size===cached.stat.size&&
      stat.mtimeNs===cached.stat.mtimeNs&&stat.ctimeNs===cached.stat.ctimeNs)return cached.key;
    const key=readFileSync(path,'utf8').trim();
    apiKeys.set(path,{stat,key});return key;
  }catch(error){apiKeys.delete(path);throw error;}
}

export const LOCAL_MAIN_PROVIDER = 'local-openai';
const LOCAL_AUTH = 'local-no-secret';
export const LOCAL_MAIN_MODELS=['Qwen3.8-27B','Qwen4-35B-A3B','Cyber-Frost-35B','local-main'] as const;
export type LocalMainModel=(typeof LOCAL_MAIN_MODELS)[number];
export const isLocalMainModel=(model:string):model is LocalMainModel=>(LOCAL_MAIN_MODELS as readonly string[]).includes(model);
export type LocalMainConfig = Readonly<{baseUrl:string;model:LocalMainModel;contextWindow:number;
  maxTokens:number;reasoning:'none'|'low'|'medium'|'high'|'xhigh';sampling?:'qwen3.8-official-v1'|'qwen4-official-v1';toolProtocol?:'qwen3.8-available-v1';
  /** Optional total elapsed HTTP deadline. Explicit caller timeouts may shorten, never enlarge it. */
  requestTimeoutMs?:number;generation?:AdaptiveGenerationPolicy;thinkingBudget?:LocalThinkingBudgetPolicy;
  /** 'latest' sends only the newest assistant reasoning of the current exchange; earlier reasoning stays in the
   * durable transcript but is not resent. Omission retains every past reasoning block (legacy bytes). */
  thinkingHistory?:'latest';
  /** The no-egress local inference stack (vLLM or llama.cpp) behind its loopback proxy. Omission retains plain llama.cpp request bytes.
   * Only the key's path enters the config and its identity, never the key. */
  server?:LocalServer;
  /** Optional ephemeral token streaming for live UI display; durable receipts still require final finish_reason + usage. */
  streaming?:boolean;
  /** Optional multimodal vision support (requires llama-server --mmproj). */
  vision?:boolean}>;
type LocalServer=Readonly<{kind:'vllm'|'llama-cpp'|'openai-compatible';servedModel:string;apiKeyFile?:string}>;
const isVllm=(config:LocalMainConfig)=>config.server?.kind==='vllm';
const isGenericOpenAI=(config:LocalMainConfig)=>config.server?.kind==='openai-compatible';
function validLocalServer(server:unknown):server is LocalServer {
  if(!server||typeof server!=='object'||Array.isArray(server))return false;
  const s=server as Record<string,unknown>,keys=Object.keys(s).sort().join();
  if(s.kind==='openai-compatible'){
    if(keys!=='kind,servedModel'&&keys!=='apiKeyFile,kind,servedModel')return false;
    return typeof s.servedModel==='string'&&/^[A-Za-z0-9._:/-]{1,120}$/.test(s.servedModel)&&
      (s.apiKeyFile===undefined||(typeof s.apiKeyFile==='string'&&/^(?:[A-Za-z]:[\\/]|\/)/.test(s.apiKeyFile)));
  }
  return keys==='apiKeyFile,kind,servedModel'&&(s.kind==='vllm'||s.kind==='llama-cpp')&&
    typeof s.servedModel==='string'&&/^[A-Za-z0-9._-]{1,100}$/.test(s.servedModel)&&
    typeof s.apiKeyFile==='string'&&/^(?:[A-Za-z]:[\\/]|\/)/.test(s.apiKeyFile);
}

/** Validate the literal before URL parsing can normalize alternate IP spellings or paths. */
export function validateLocalMainConfig(config:LocalMainConfig):LocalMainConfig {
  if(!config || Object.keys(config).some(key=>!['baseUrl','model','contextWindow','maxTokens','reasoning','sampling','toolProtocol','requestTimeoutMs','generation','thinkingBudget','thinkingHistory','server','streaming','vision'].includes(key)))
    throw Error('invalid-local-main-config');
  const match=/^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/v1$/.exec(config.baseUrl);
  if(!match || Number(match[1])>65535)throw Error('local-main-literal-loopback-required');
  const validSampling=config.sampling==='qwen3.8-official-v1'||config.sampling==='qwen4-official-v1';
  const isQwen4=config.model==='Qwen4-35B-A3B'||config.model==='Cyber-Frost-35B';
  if(!(LOCAL_MAIN_MODELS as readonly string[]).includes(config.model) || !['none','low','medium','high','xhigh'].includes(config.reasoning) ||
    (isQwen4&&config.reasoning==='medium') ||
    (['low','high','xhigh'].includes(config.reasoning)&&!validSampling) ||
    (config.toolProtocol!==undefined&&(config.toolProtocol!=='qwen3.8-available-v1'||!validSampling)) ||
    (config.sampling!==undefined&&!validSampling) ||
    (config.thinkingHistory!==undefined&&(config.thinkingHistory!=='latest'||config.reasoning==='none')) ||
    (config.requestTimeoutMs!==undefined&&(!Number.isSafeInteger(config.requestTimeoutMs)||config.requestTimeoutMs<100||config.requestTimeoutMs>1800000)) ||
    (config.generation!==undefined&&(!config.generation||typeof config.generation!=='object'||Array.isArray(config.generation)||
      Object.keys(config.generation).length!==2||config.generation.mode!=='adaptive'||
      !Number.isSafeInteger(config.generation.minOutputTokens)||config.generation.minOutputTokens<1||config.generation.minOutputTokens>config.maxTokens||
      config.reasoning==='none'||!validSampling||config.contextWindow>(config.model==='Qwen3.8-27B'?98304:262144))) ||
    !Number.isSafeInteger(config.contextWindow) || config.contextWindow<1 ||
    (config.model==='local-main'&&config.contextWindow>262144) ||
    !Number.isSafeInteger(config.maxTokens) || config.maxTokens<1 || config.maxTokens>config.contextWindow)
    throw Error('invalid-local-main-model-profile');
  if(config.server!==undefined&&!validLocalServer(config.server))throw Error('invalid-local-server');
  if(config.streaming!==undefined&&typeof config.streaming!=='boolean')throw Error('invalid-local-main-config');
  if(config.vision!==undefined&&typeof config.vision!=='boolean')throw Error('invalid-local-main-config');
  if(config.thinkingBudget!==undefined&&(!config.generation||config.reasoning==='none'||!validSampling))
    throw Error('invalid-local-thinking-budget-profile');
  const thinkingBudget=config.thinkingBudget===undefined?undefined:validateLocalThinkingBudget(config.thinkingBudget,config.generation!.minOutputTokens);
  return Object.freeze({baseUrl:config.baseUrl,model:config.model,contextWindow:config.contextWindow,
    maxTokens:config.maxTokens,reasoning:config.reasoning,...(config.sampling?{sampling:config.sampling}:{}),
    ...(config.toolProtocol?{toolProtocol:config.toolProtocol}:{}),
    ...(config.requestTimeoutMs!==undefined?{requestTimeoutMs:config.requestTimeoutMs}:{}),
    ...(config.generation?{generation:Object.freeze({mode:'adaptive' as const,minOutputTokens:config.generation.minOutputTokens})}:{}),
    ...(thinkingBudget?{thinkingBudget}:{}),...(config.thinkingHistory?{thinkingHistory:config.thinkingHistory}:{}),
    ...(config.server?{server:Object.freeze({kind:config.server.kind,servedModel:config.server.servedModel,...(config.server.apiKeyFile!==undefined?{apiKeyFile:config.server.apiKeyFile}:{})})}:{}),
    ...(config.streaming?{streaming:true}:{}),...(config.vision?{vision:true}:{})});
}

/** Pure host allocation for durable recording before admission; uses the same policy as the final body. */
export function localMainGenerationAllocation(input:LocalMainConfig,inputTokens:number){
  const config=validateLocalMainConfig(input);
  const identity=createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const selected=localGenerationSelection(localContextBudget(config.contextWindow,config.maxTokens,identity,
    config.generation?.minOutputTokens),inputTokens);
  return Object.freeze({...selected,...(config.thinkingBudget?{thinking:localThinkingSelection(config.thinkingBudget,selected.selectedOutputTokens)}:{})});
}

// Qwen3.8-27B model card, checked 2026-10-12. b11429 forwards native
// repeat_penalty through its OAI endpoint (not repetition_penalty).
// Opt in on a new connection profile; omission retains legacy request bytes.
// vLLM names the same control repetition_penalty.
const forServer=(config:LocalMainConfig,{repeat_penalty,top_k,min_p,...sampling}:typeof officialThinking|typeof officialInstruct|typeof qwen4Instruct)=>
  isGenericOpenAI(config)
    ?{temperature:sampling.temperature,top_p:sampling.top_p,presence_penalty:sampling.presence_penalty}
    :{...sampling,top_k,min_p,...(isVllm(config)?{repetition_penalty:repeat_penalty}:{repeat_penalty})};
const officialThinking=Object.freeze({temperature:1,top_p:0.95,top_k:20,min_p:0,presence_penalty:0,repeat_penalty:1});
const officialInstruct=Object.freeze({temperature:0.7,top_p:0.80,top_k:20,min_p:0,presence_penalty:1.5,repeat_penalty:1});
const qwen4Instruct=Object.freeze({temperature:0.7,top_p:0.80,top_k:20,min_p:0,presence_penalty:0,repeat_penalty:1});

function textOnly(content:string|readonly {type:string;text?:string}[]):string {
  if(typeof content==='string')return content;
  if(content.some(item=>item.type!=='text'||typeof item.text!=='string'))throw Error('local-main-text-only');
  return content.map(item=>item.text!).join('\n');
}
function userContent(content:string|readonly {type:string;text?:string;data?:string;mimeType?:string}[],vision=false):string|Array<Record<string,unknown>> {
  if(typeof content==='string')return content;
  const hasImage=content.some(item=>item.type==='image');
  if(!hasImage)return textOnly(content);
  if(!vision)throw Error('local-main-text-only');
  return content.map(item=>{
    if(item.type==='text'&&typeof item.text==='string')return {type:'text',text:item.text};
    if(item.type==='image'&&typeof item.data==='string'&&typeof item.mimeType==='string')
      return {type:'image_url',image_url:{url:`data:${item.mimeType};base64,${item.data}`}};
    throw Error('local-main-text-only');
  });
}
export function localMainPacket(config:LocalMainConfig, context:TranscriptContext, options:SimpleStreamOptions & {lineSelection?:true;promptSelection?:true;analysisSelection?:true|'fields'|'work'|'work-fields'|'delivery'|{name:string;type:string}[]}={}) {
  const named=Array.isArray(options.analysisSelection)?options.analysisSelection:undefined;
  const delivery=options.analysisSelection==='delivery';
  const work=options.analysisSelection==='work'||options.analysisSelection==='work-fields';
  const allowed=new Set(['signal','apiKey','headers','maxRetries','deferred','reasoning','maxTokens','lineSelection','promptSelection','analysisSelection',
    'timeoutMs','sessionId','cacheRetention','toolChoice','env','transport',
    // pi-durable 1.5 forwards its phase telemetry and the beforeProviderRequest hook chain; neither shapes the packet.
    // identity only shapes User-Agent/attribution headers, which this packet never sends.
    'telemetry','onPayload','identity']);
  if(Object.keys(options).some(key=>!allowed.has(key)) ||
    (options.reasoning!==undefined && options.reasoning!==config.reasoning) ||
    (config.reasoning!=='none' && options.reasoning!==config.reasoning) ||
    // Pi's loop supplies its HTTP/SSE preference even for a final-only provider. No websocket exists.
    (options.transport!==undefined && options.transport!=='sse') ||
    (options.deferred!==undefined && options.deferred!==false) ||
    (options.maxRetries!==undefined && options.maxRetries!==0) ||
    (options.maxTokens!==undefined && (config.generation?
      !Number.isSafeInteger(options.maxTokens)||options.maxTokens<config.generation.minOutputTokens||options.maxTokens>config.maxTokens:
      options.maxTokens!==config.maxTokens)) ||
    (options.apiKey!==undefined && options.apiKey!==LOCAL_AUTH) ||
    (options.headers && Object.keys(options.headers).length) ||
    (options.env && Object.keys(options.env).length) ||
    (options.toolChoice!==undefined && !['auto','none'].includes(options.toolChoice)) ||
    (options.timeoutMs!==undefined && (!Number.isSafeInteger(options.timeoutMs)||options.timeoutMs<1)))
    throw Error('unsupported-local-main-request-options: '+Object.keys(options).join(','));
  const transcript=collapseSystemMessages(context);
  const tools=getCurrentTools(transcript.messages).map(tool=>{
    if(tool.constrainedSampling && (tool.constrainedSampling.type==='grammar'||tool.constrainedSampling.strict==='require'))
      throw Error('local-main-constrained-tool-unsupported');
    return {type:'function',function:{name:tool.name,description:tool.description,parameters:tool.parameters}};
  });
  // Old reasoning dominated long local runs (owner 2026-11-07). With 'latest', only the newest assistant message keeps
  // its reasoning, and only while no user message follows it; earlier turns are sent as empty think blocks.
  const newest=transcript.messages.findLastIndex(message=>message.role==='assistant');
  const keepThinking=(index:number)=>config.thinkingHistory!=='latest'||
    index===newest&&!transcript.messages.slice(index+1).some(message=>message.role==='user');
  const messages=transcript.messages.map((message,index)=>{
    if(message.role==='system')return {role:'system',content:getSystemMessageText(message)};
    if(message.role==='user')return {role:'user',content:userContent(message.content,config.vision===true)};
    if(message.role==='toolResult')return {role:'tool',tool_call_id:message.toolCallId,content:textOnly(message.content)};
    const thoughts=message.content.filter(item=>item.type==='thinking');
    if(thoughts.length && config.reasoning==='none')throw Error('local-main-thinking-history-unsupported');
    if(thoughts.some(item=>typeof item.thinking!=='string'||item.redacted||item.thinkingSignature!==undefined))
      throw Error('local-main-thinking-history-unsupported');
    const calls=message.content.filter(item=>item.type==='toolCall').map(call=>({id:call.id,type:'function',
      function:{name:call.name,arguments:JSON.stringify(call.arguments)}}));
    return {role:'assistant',content:message.content.filter(item=>item.type==='text').map(item=>item.text).join('\n')||null,
      ...(thoughts.length&&keepThinking(index)?{[isVllm(config)?'reasoning':'reasoning_content']:thoughts.map(item=>item.thinking).join('\n')}:{}),
      ...(calls.length?{tool_calls:calls}:{})};
  });
  const maxTokens=options.maxTokens??config.maxTokens;
  return {model:config.server?.servedModel??config.model,messages,max_tokens:maxTokens,stream:false,
    ...(options.lineSelection?{response_format:{type:'json_schema',json_schema:{name:'line_ids',strict:true,
      schema:{type:'array',items:{type:'integer',minimum:0},minItems:1,maxItems:12}}}}:{}),
    // llama.cpp server accepts reasoning_budget_tokens on the OAI route; vLLM accepts thinking_token_budget.
    ...(!isGenericOpenAI(config)&&config.thinkingBudget?{[isVllm(config)?'thinking_token_budget':'reasoning_budget_tokens']:localThinkingSelection(config.thinkingBudget,maxTokens).reasoningBudgetTokens}:{}),
    ...(config.sampling==='qwen3.8-official-v1'?forServer(config,config.reasoning!=='none'?officialThinking:officialInstruct):
      config.sampling==='qwen4-official-v1'?forServer(config,config.reasoning!=='none'?officialThinking:qwen4Instruct):{}),
    ...(!isGenericOpenAI(config)?{chat_template_kwargs:{enable_thinking:config.reasoning!=='none',preserve_thinking:config.reasoning!=='none'}}:{}),
    ...(config.reasoning!=='none'?{reasoning_effort:config.reasoning}:{}),...(tools.length?{tools}:{}),
    ...(options.analysisSelection?{temperature:0,response_format:{type:'json_schema',json_schema:{name:'source_analysis',
      schema:named?{type:'object',properties:{answer:{type:'object',
        properties:Object.fromEntries(named.map(({name,type})=>[name,{anyOf:[{type},{type:'null'}]}])),
        required:named.map(f=>f.name),additionalProperties:false}},required:['answer'],additionalProperties:false}:
      {type:'object',properties:{
        ...(work?{
          focus:{type:'string'},facts:{type:'array',items:{type:'string'}},
          calculations:{type:'array',items:{type:'object',properties:{label:{type:'string'},op:{type:'string',enum:['sum','sub','mul','div','mean','min','max']},
            values:{type:'array',items:{type:'number'}}},required:['label','op','values'],additionalProperties:false}}
        }:{}),
        ...(delivery?{labels:{type:'array',items:{type:'string'}}}:{citations:{type:'array',items:{type:'array',items:{type:'integer',minimum:1}}}}),
        answer:delivery||options.analysisSelection==='fields'||options.analysisSelection==='work-fields'?
          {type:'array',items:{anyOf:['number','boolean','string','null'].map(type=>({type}))}}:{type:'string'}},
        required:delivery?['labels','answer']:work?['focus','facts','calculations','citations','answer']:['citations','answer'],additionalProperties:false}}}}:{}),
    ...(options.promptSelection?{temperature:0,response_format:{type:'json_schema',json_schema:{name:'preflight',
      schema:{type:'object',properties:{action:{type:'string',enum:['pass','rewrite','clarify']},prompt:{type:'string'},question:{type:'string'}},
        required:['action'],additionalProperties:false}}}}:{}),
    ...(options.toolChoice?{tool_choice:options.toolChoice}:{})};
}
function integer(value:unknown):value is number {return Number.isSafeInteger(value)&&Number(value)>=0;}
function record(value:unknown):Record<string,unknown> {
  if(!value || typeof value!=='object'||Array.isArray(value))throw Error('local-main-malformed-completion');
  return value as Record<string,unknown>;
}
function usageReceipt(value:unknown):Usage {
  const u=record(value);
  if(!integer(u.prompt_tokens)||!integer(u.completion_tokens)||!integer(u.total_tokens)||
    u.total_tokens!==u.prompt_tokens+u.completion_tokens)throw Error('local-main-usage-unconfirmed');
  // vLLM sends explicit nulls unless its token-details flag is on.
  const cached=u.prompt_tokens_details==null?0:record(u.prompt_tokens_details).cached_tokens??0;
  const reasoning=u.completion_tokens_details==null?undefined:record(u.completion_tokens_details).reasoning_tokens??undefined;
  if(!integer(cached)||cached>u.prompt_tokens || (reasoning!==undefined&&(!integer(reasoning)||reasoning>u.completion_tokens)))
    throw Error('local-main-usage-unconfirmed');
  return {input:u.prompt_tokens-cached,output:u.completion_tokens,cacheRead:cached,cacheWrite:0,totalTokens:u.total_tokens,
    ...(reasoning===undefined?{}:{reasoning:reasoning as number}),cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
}
function completion(config:LocalMainConfig, value:unknown):AssistantMessage {
  const r=record(value);
  const expectedModel=config.server?.servedModel??config.model;
  const modelOk=isGenericOpenAI(config)?typeof r.model==='string'&&r.model.trim().length>0:r.model===expectedModel;
  if(!modelOk || !Array.isArray(r.choices)||r.choices.length!==1)throw Error('local-main-response-model-or-choice-mismatch');
  const choice=record(r.choices[0]);const reply=record(choice.message);
  const message=config.server?{...reply,reasoning_content:reply.reasoning??reply.reasoning_content}:reply;
  if(message.role!=='assistant'||!['stop','length','tool_calls'].includes(String(choice.finish_reason)) ||
    (message.content!==null&&message.content!==undefined&&typeof message.content!=='string') ||
    (message.reasoning_content!==undefined && message.reasoning_content!==null && typeof message.reasoning_content!=='string') ||
    (config.reasoning==='none' && typeof message.reasoning_content==='string' && message.reasoning_content!==''))
    throw Error('local-main-malformed-or-thinking-completion');
  const content:AssistantMessage['content']=[];
  if(typeof message.reasoning_content==='string'&&message.reasoning_content)
    content.push({type:'thinking',thinking:message.reasoning_content});
  if(typeof message.content==='string'&&message.content)content.push({type:'text',text:message.content});
  if(message.tool_calls!==undefined){
    if(!Array.isArray(message.tool_calls))throw Error('local-main-malformed-tool-calls');
    const ids=new Set<string>();
    for(const raw of message.tool_calls){
      const call=record(raw),fn=record(call.function);
      if(call.type!=='function'||typeof call.id!=='string'||!call.id||ids.has(call.id)||
        typeof fn.name!=='string'||!fn.name||typeof fn.arguments!=='string')throw Error('local-main-malformed-tool-calls');
      const args=record(JSON.parse(fn.arguments));ids.add(call.id);
      content.push({type:'toolCall',id:call.id,name:fn.name,arguments:args as never});
    }
  }
  const hasCalls=content.some(item=>item.type==='toolCall');
  if(hasCalls!==(choice.finish_reason==='tool_calls'))throw Error('local-main-tool-stop-mismatch');
  if(choice.finish_reason==='stop'&&!content.some(item=>item.type==='text'&&item.text.trim()))
    throw Error('local-main-empty-response');
  return {role:'assistant',api:'openai-completions',provider:LOCAL_MAIN_PROVIDER,model:config.model,
    responseModel:config.model,...(typeof r.id==='string'?{responseId:r.id}:{}),content,usage:usageReceipt(r.usage),
    stopReason:hasCalls?'toolUse':choice.finish_reason==='length'?'length':'stop',rawStopReason:String(choice.finish_reason),timestamp:Date.now()};
}

/** Node HTTP avoids ambient proxy/fetch overrides. Redirects are errors; no retry or alternate endpoint exists. */
/** The TCP connection to the local server never opened, so not one byte of the request left this process. */
export class LocalMainNotConnected extends Error{}
// One reconnect after this pause: a connection that never opened sent nothing, so trying again cannot double a request
// (ablation 2026-12-01: one `connect ETIMEDOUT` to the Qwen proxy stopped a whole conversation). Fixed: no signal
// predicts how long a proxy restart takes, and one try keeps a dead server from holding the turn.
const RECONNECT_PAUSE_MS=2000;
type PostResponseHandler=(res:IncomingMessage,req:ClientRequest,resolve:(body:unknown)=>void,
  reject:(error:Error)=>void,failed:(error:Error)=>void)=>void;
async function postWithReconnect(config:LocalMainConfig,body:unknown,options:SimpleStreamOptions,path:string,
  headers:Record<string,string>,handleResponse:PostResponseHandler):Promise<unknown> {
  try{return await postRequestOnce(config,body,options,path,headers,handleResponse);}
  catch(error){
    if(!(error instanceof LocalMainNotConnected)||options.signal?.aborted)throw error;
    await new Promise<void>(resolve=>{const t=setTimeout(resolve,RECONNECT_PAUSE_MS);options.signal?.addEventListener('abort',()=>{clearTimeout(t);resolve();},{once:true});});
    options.signal?.throwIfAborted();
    return postRequestOnce(config,body,options,path,headers,handleResponse);
  }
}
function postRequestOnce(config:LocalMainConfig,body:unknown,options:SimpleStreamOptions,path:string,
  headers:Record<string,string>,handleResponse:PostResponseHandler):Promise<unknown> {
  return new Promise((resolve,reject)=>{
    let connected=false;
    const encoded=JSON.stringify(body),url=new URL(config.baseUrl);url.pathname=path;
    const authorization=config.server?.apiKeyFile?{authorization:'Bearer '+readLocalApiKey(config.server.apiKeyFile)}:{};
    // Opt-in only: retain legacy idle deadlines/identity when absent. A trickling response
    // cannot reset this total elapsed bound; a caller may select a shorter bound.
    const timeoutMs=config.requestTimeoutMs===undefined?options.timeoutMs??(config.reasoning!=='none'?600000:120000):
      Math.min(config.requestTimeoutMs,options.timeoutMs??config.requestTimeoutMs);
    const deadline=config.requestTimeoutMs===undefined?undefined:AbortSignal.timeout(timeoutMs);
    const signal=deadline?AbortSignal.any([deadline,...(options.signal?[options.signal]:[])]):options.signal;
    const failed=(error:Error)=>reject(!connected&&!options.signal?.aborted?new LocalMainNotConnected('local-main-not-connected: '+error.message)
      :deadline?.aborted&&!options.signal?.aborted?Error('local-main-elapsed-timeout'):error);
    const req=request({hostname:url.hostname==='[::1]'?'::1':url.hostname,port:url.port,path:url.pathname,
      method:'POST',agent:false,signal,headers:{'content-type':'application/json','content-length':Buffer.byteLength(encoded),...headers,...authorization}},res=>{
      if(res.statusCode!==200){
        if(res.statusCode && res.statusCode>=300 && res.statusCode<400){res.resume();reject(Error('local-main-redirect-denied'));return;}
        // Keep a short excerpt of the server's reason (e.g. a context-length error); the body is bounded and single-line.
        const kept:Buffer[]=[];let size=0;
        res.on('data',(chunk:Buffer)=>{if(size<2048){kept.push(chunk);size+=chunk.length;}});
        res.on('error',()=>reject(Error('local-main-http-error:'+res.statusCode)));
        res.on('end',()=>{const detail=Buffer.concat(kept).toString('utf8').slice(0,300).replace(/\s+/g,' ').trim();
          reject(Error('local-main-http-error:'+res.statusCode+(detail?' '+detail:'')));});
        return;
      }
      handleResponse(res,req,resolve,reject,failed);
    });
    req.setTimeout(timeoutMs,()=>req.destroy(Error('local-main-timeout')));
    req.on('socket',socket=>{if(!socket.connecting)connected=true;else socket.once('connect',()=>{connected=true;});});
    req.on('error',failed);req.end(encoded);
  });
}
function post(config:LocalMainConfig,body:unknown,options:SimpleStreamOptions,path='/v1/chat/completions'):Promise<unknown> {
  return postWithReconnect(config,body,options,path,{},readJsonResponse);
}
function postStream(config:LocalMainConfig,body:unknown,options:SimpleStreamOptions):Promise<unknown> {
  return postWithReconnect(config,body,options,'/v1/chat/completions',{accept:'text/event-stream'},readStreamResponse);
}
const readJsonResponse:PostResponseHandler=(res,req,resolve,reject,failed)=>{
  const chunks:Buffer[]=[];let bytes=0;
  res.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>8*1024*1024){req.destroy(Error('local-main-response-too-large'));return;}chunks.push(chunk);});
  res.on('error',failed);res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
    catch(error){reject(Error('local-main-invalid-json',{cause:error}));}});
};
const readStreamResponse:PostResponseHandler=(res,req,resolve,reject,failed)=>{
  let buffer='',bytes=0,id:string|undefined,model:string|undefined,finishReason:string|null=null,usage:unknown=undefined,sawDone=false;
  let content='',reasoning='';
  const decoder=new StringDecoder('utf8');
  const liveWorkId=currentLiveWorkId();
  const generationId=randomUUID();
  let emittedDelta=false;
  const emitDeltaDone=()=>{if(liveWorkId&&emittedDelta){emittedDelta=false;liveStreamHub.emit({kind:'delta-done',workId:liveWorkId,generationId});}};
  const toolCalls=new Map<number,{id:string;type:string;function:{name:string;arguments:string}}>();
  const consume=(line:string)=>{
    const trimmed=line.trim();
    if(!trimmed||trimmed.startsWith(':'))return;
    if(!trimmed.startsWith('data:'))return;
    const payload=trimmed.slice(5).trim();
    if(payload==='[DONE]'){sawDone=true;return;}
    const chunk=JSON.parse(payload) as Record<string,unknown>;
    if(!chunk||typeof chunk!=='object'||Array.isArray(chunk))throw Error('local-main-invalid-chunk');
    if(typeof chunk.id==='string')id=chunk.id;
    if(typeof chunk.model==='string')model=chunk.model;
    if(chunk.usage&&typeof chunk.usage==='object')usage=chunk.usage;
    const choices=Array.isArray(chunk.choices)?chunk.choices:[];
    const first=choices[0] as Record<string,unknown>|undefined;
    if(!first)return;
    if(typeof first.finish_reason==='string')finishReason=first.finish_reason;
    const delta=first.delta as Record<string,unknown>|undefined;
    if(!delta)return;
    const rText=typeof delta.reasoning_content==='string'?delta.reasoning_content:typeof delta.reasoning==='string'?delta.reasoning:'';
    if(rText){
      reasoning+=rText;
      if(liveWorkId){emittedDelta=true;liveStreamHub.emit({kind:'delta',channel:'thinking',text:rText,workId:liveWorkId,generationId});}
    }
    if(typeof delta.content==='string'&&delta.content){
      content+=delta.content;
      if(liveWorkId){emittedDelta=true;liveStreamHub.emit({kind:'delta',channel:'text',text:delta.content,workId:liveWorkId,generationId});}
    }
    if(Array.isArray(delta.tool_calls)){
      for(const tc of delta.tool_calls as Array<Record<string,unknown>>){
        const idx=typeof tc.index==='number'?tc.index:0;
        const cur=toolCalls.get(idx)??{id:'',type:'function',function:{name:'',arguments:''}};
        if(typeof tc.id==='string'&&tc.id)cur.id=tc.id;
        if(typeof tc.type==='string'&&tc.type)cur.type=tc.type;
        const fn=tc.function as Record<string,unknown>|undefined;
        if(fn){
          if(typeof fn.name==='string')cur.function.name+=fn.name;
          if(typeof fn.arguments==='string')cur.function.arguments+=fn.arguments;
        }
        toolCalls.set(idx,cur);
      }
    }
  };
  res.on('data',(chunk:Buffer)=>{
    bytes+=chunk.length;if(bytes>16*1024*1024){emitDeltaDone();req.destroy(Error('local-main-response-too-large'));return;}
    buffer+=decoder.write(chunk);
    let nl=buffer.indexOf('\n');
    while(nl>=0){
      const line=buffer.slice(0,nl);buffer=buffer.slice(nl+1);
      try{consume(line);}catch(error){emitDeltaDone();req.destroy(Error('local-main-invalid-json',{cause:error}));return;}
      nl=buffer.indexOf('\n');
    }
  });
  res.on('error',err=>{emitDeltaDone();failed(err);});
  res.on('end',()=>{
    buffer+=decoder.end();
    emitDeltaDone();
    try{if(buffer.trim())consume(buffer);}catch(error){reject(Error('local-main-invalid-json',{cause:error}));return;}
    if(!sawDone&&!finishReason){reject(Error('local-main-stream-incomplete'));return;}
    const calls=[...toolCalls.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v);
    const msg:Record<string,unknown>={role:'assistant',content:content||null,
      ...(reasoning?{reasoning_content:reasoning}:{}),
      ...(calls.length?{tool_calls:calls}:{})};
    resolve({...(id?{id}:{}),model,usage,choices:[{finish_reason:finishReason,message:msg}]});
  });
};

/** Passive trusted-host connection. MainJournal must wrap every inference; this factory admits no calls itself.
 * Reasoning profile/template controls are pinned; actual GGUF/server compatibility requires the host pilot.
 * Error events carry SDK's zero placeholder, explicitly unconfirmed, never a successful usage receipt.
 */
function estimatePacketTokens(packet:ReturnType<typeof localMainPacket>):number {
  let cjk=0,other=0,images=0;
  const tally=(value:unknown)=>{
    if(typeof value!=='string'||!value)return;
    const wide=value.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g)?.length??0;
    cjk+=wide;other+=value.length-wide;
  };
  for(const m of packet.messages as Array<Record<string,unknown>>){
    if(typeof m.content==='string')tally(m.content);
    else if(Array.isArray(m.content)){
      for(const part of m.content as Array<Record<string,unknown>>){
        if(part?.type==='image_url')images++;
        else tally(part?.text);
      }
    }
    if(typeof m.reasoning_content==='string')tally(m.reasoning_content);
    if(typeof m.reasoning==='string')tally(m.reasoning);
    if(m.tool_calls!==undefined)tally(JSON.stringify(m.tool_calls));
  }
  if(packet.tools)tally(JSON.stringify(packet.tools));
  return Math.max(1,Math.ceil(16+packet.messages.length*8+cjk*1.5+other*0.32+images*512));
}
export function localMainConnection(input:LocalMainConfig) {
  const config=validateLocalMainConfig(input);
  const configIdentity=createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const countPacket=async(packet:ReturnType<typeof localMainPacket>)=>{
    if(isGenericOpenAI(config))return estimatePacketTokens(packet);
    if(isVllm(config)){
      // vLLM applies the chat template itself; the packet's own tools and kwargs are what it counts.
      const counted=record(await post(config,{model:packet.model,messages:packet.messages,...(packet.tools?{tools:packet.tools}:{}),
        add_generation_prompt:true,chat_template_kwargs:packet.chat_template_kwargs},{timeoutMs:15000},'/tokenize'));
      if(!integer(counted.count)||counted.count<1)throw Error('local-main-token-count-unavailable');
      // vLLM rejects (HTTP 400) a prompt that does not fit its real window, whatever the configured contextWindow says
      // (it shortens max_tokens itself). Stop before sending, with the reason, instead of an opaque rejected request.
      // Only a server window smaller than the configured one needs this: otherwise an input this large is already over the
      // host's input cap, and returning the count lets the budget report it as a capacity stop rather than a count failure.
      if(integer(counted.max_model_len)&&counted.max_model_len<config.contextWindow&&counted.count>=counted.max_model_len)
        throw Error('local-main-server-window-exceeded: input '+counted.count+' tokens >= server max_model_len '+counted.max_model_len
          +' (configured contextWindow '+config.contextWindow+')');
      return counted.count;
    }
    let imageCount=0;
    const countBody={...packet,messages:packet.messages.map(m=>{
      if(!Array.isArray(m.content))return m;
      const parts=(m.content as Array<Record<string,unknown>>).map(p=>{
        if(p.type==='image_url'){imageCount++;return '[image]';}
        return typeof p.text==='string'?p.text:'';
      }).filter(Boolean).join('\n');
      return {...m,content:parts};
    })};
    const applied=record(await post(config,countBody,{timeoutMs:15000},'/apply-template'));
    if(typeof applied.prompt!=='string'||!applied.prompt)throw Error('local-main-template-count-unavailable');
    const counted=record(await post(config,{content:applied.prompt,add_special:true,parse_special:true,with_pieces:false},
      {timeoutMs:15000},'/tokenize'));
    if(!Array.isArray(counted.tokens)||!counted.tokens.length||!counted.tokens.every(integer))throw Error('local-main-token-count-unavailable');
    return counted.tokens.length+imageCount*512;
  };
  const localContextCounter:LocalContextCounter=Object.freeze({budget:localContextBudget(config.contextWindow,config.maxTokens,configIdentity,config.generation?.minOutputTokens),
    ...(config.thinkingBudget?{allocate:(inputTokens:number)=>localMainGenerationAllocation(config,inputTokens)}:{}),
    async count(context:Context,maxTokens?:number){
      // b11429 server-context.cpp:4928 uses the same oaicompat_chat_params_parse
      // as chat completions, including tools and template kwargs (--jinja).
      // Its count_tokens path (:5453) tokenizes the prompt with true, true.
      const countOptions={...(config.reasoning!=='none'?{reasoning:config.reasoning}:{}),...(maxTokens!==undefined?{maxTokens}:{})};
      return countPacket(localMainPacket(config,normalizeContext(context),countOptions));
    }});
  const model:Model<'openai-completions'>=Object.freeze({id:config.model,name:config.model,provider:LOCAL_MAIN_PROVIDER,
    api:'openai-completions',baseUrl:config.baseUrl,input:(config.vision?['text','image']:['text']) as ('text'|'image')[],reasoning:config.reasoning!=='none',
    ...(config.reasoning!=='none'?{thinkingLevelMap:Object.freeze({off:null,minimal:null,
      low:config.reasoning==='low'?'low':null,medium:config.reasoning==='medium'?'medium':null,
      high:config.reasoning==='high'?'high':null,xhigh:config.reasoning==='xhigh'?'xhigh':null,max:null})}:{}),
    contextWindow:config.contextWindow,maxTokens:config.maxTokens,cost:Object.freeze({input:0,output:0,cacheRead:0,cacheWrite:0})});
  const stream=(supplied:Model<Api>,context:TranscriptContext,options:SimpleStreamOptions={})=>{
    const events=createAssistantMessageEventStream();
    void (async()=>{try{
      if(supplied.id!==model.id||supplied.provider!==model.provider||supplied.api!==model.api||
        supplied.baseUrl!==model.baseUrl||supplied.contextWindow!==model.contextWindow||supplied.maxTokens!==model.maxTokens||supplied.reasoning!==model.reasoning)
        throw Error('local-main-model-pin-mismatch');
      let packet=localMainPacket(config,context,options);
      if(config.generation){
        const inputTokens=await countPacket(packet);
        const selection=localMainGenerationAllocation(config,inputTokens);
        if(options.maxTokens!==undefined&&options.maxTokens!==config.maxTokens&&options.maxTokens!==selection.selectedOutputTokens)
          throw Error('local-main-generation-selection-mismatch');
        if(packet.max_tokens!==selection.selectedOutputTokens){
          packet=localMainPacket(config,context,{...options,maxTokens:selection.selectedOutputTokens});
          // llama.cpp renders the derived thinking budget into its template; the vLLM/generic OpenAI count body cannot change here.
          if(!isVllm(config)&&!isGenericOpenAI(config)&&await countPacket(packet)!==inputTokens)throw Error('local-main-template-count-mismatch');
        }
      }
      // The counted packet is final: a provider-request hook may observe it but never replace it.
      if(options.onPayload){
        const original=JSON.stringify(packet),observed=structuredClone(packet);
        const replaced=await options.onPayload(observed,structuredClone(supplied));
        if(JSON.stringify(observed)!==original||(replaced!==undefined&&JSON.stringify(replaced)!==original))
          throw Error('local-main-payload-hook-unsupported');
      }
      const rawResponse=config.streaming
        ?await postStream(config,{...packet,stream:true,stream_options:{include_usage:true}},options)
        :await post(config,packet,options);
      const result=completion(config,rawResponse);
      if(config.generation&&result.usage.output>packet.max_tokens)throw Error('local-main-generation-limit-exceeded');
      events.push({type:'start',partial:result});
      events.push({type:'done',reason:result.stopReason as 'stop'|'length'|'toolUse',message:result});
    }catch(error){
      const aborted=options.signal?.aborted===true;
      const failure:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],
        // Every post before the completion is a count, and a completion whose connection never opened was not sent:
        // REQUEST_NOT_SENT lets MainJournal record not-started instead of an unknown outcome.
        stopReason:aborted?'aborted':'error',errorMessage:(error instanceof LocalMainNotConnected&&!aborted?REQUEST_NOT_SENT:'local-main-usage-unconfirmed: ')+(error instanceof Error?error.message:String(error)),
        timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      events.push({type:'error',reason:aborted?'aborted':'error',error:failure});
    }})();return events;
  };
  const models=createModels({authContext:{env:async()=>undefined,fileExists:async()=>false}});
  models.setProvider(createProvider({id:LOCAL_MAIN_PROVIDER,name:'Pinned local Qwen',baseUrl:config.baseUrl,models:[model],
    auth:{apiKey:{name:'Local (no secret)',check:async()=>({type:'api_key',source:'local-no-secret'}),
      resolve:async()=>({auth:{apiKey:LOCAL_AUTH},source:'local-no-secret'})}},api:{stream,streamSimple:stream}}));
  const authorize:MainAuth=async signal=>{signal?.throwIfAborted();return {apiKey:LOCAL_AUTH};};
  return {models,authorize,config,configIdentity,localContextCounter,
    route:Object.freeze({id:'local-openai',kind:'model-gateway',provider:LOCAL_MAIN_PROVIDER,tools:'host-registry',
      conversation:'host-durable',metering:'per-inference',cancellation:'abort-best-effort',paidFallback:false,
      streaming:false,deferred:false,maxRetries:0,reasoning:config.reasoning,builtInServerTools:false})};
}

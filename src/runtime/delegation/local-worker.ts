import {randomUUID,createHash} from 'node:crypto';
import {edgeGpu} from './edge-resource.ts';
import {normalizeContext,type Models,type Message} from '@earendil-works/pi-ai';
import type {MainAuth} from '../main/main-journal.ts';
import {WorkAuthority} from '../main/work-authority.ts';
import {SubscriptionWorker,type WorkerGrant,type WorkerAttempt,type WorkerInput,type WorkerResult,type WorkerSettings} from './subscription-worker.ts';
import {LOCAL_MAIN_PROVIDER,validateLocalMainConfig,localMainPacket,type LocalMainConfig} from '../providers/local-main-connection.ts';
import {checkLocalContextCapacity,type LocalContextCounter} from '../providers/local-context-budget.ts';

export type LocalWorkerGrant=Omit<WorkerGrant,'models'|'maxConcurrent'|'maxPerPool'> & {maxConcurrent:1};
export type LocalWorkerConnection={models:Models;authorize:MainAuth;config:LocalMainConfig;configIdentity:string;localContextCounter:LocalContextCounter};

/** One text-only call. No tools, shell, production writes or implicit retry. */
export function localWorkerTransport(connection:LocalWorkerConnection){
  const {models,authorize,config,localContextCounter}=connection;
  return async(input:WorkerInput):Promise<WorkerResult>=>{
    const started=Date.now(),signal=AbortSignal.any([AbortSignal.timeout(input.timeoutMs),...(input.signal?[input.signal]:[])]);
    let sent=false;
    let release:(()=>void)|undefined;
    let requestContext:WorkerResult['requestContext'];
    const base=()=>({wallMs:Date.now()-started,stdout:'',stderr:'',exitCode:null,...(requestContext?{requestContext}:{})});
    try{
      const model=models.getModel(LOCAL_MAIN_PROVIDER,input.model);
      if(!model||model.id!==config.model||model.provider!==LOCAL_MAIN_PROVIDER||model.api!=='openai-completions'||
        model.baseUrl!==config.baseUrl||model.contextWindow!==config.contextWindow||model.maxTokens!==config.maxTokens||
        model.reasoning!==(config.reasoning!=='none')||input.thinking!==(config.reasoning==='none'?'off':config.reasoning))throw Error('local-worker-profile-mismatch');
      const analysis=input.requestId?.startsWith('local-analysis-');
      const edit=analysis||input.requestId?.startsWith('local-prompt-')?JSON.parse(input.prompt):undefined;
      const history:Message[]=[...(input.previous?.history??[]),{role:'user',content:analysis?edit.data:edit?JSON.stringify(edit.turns):input.prompt,timestamp:Date.now()}];
      if(history.some(m=>m.role!=='user'&&m.role!=='assistant')||history.some(m=>m.role==='assistant'&&m.content.some(c=>c.type!=='text'&&c.type!=='thinking')))
        throw Error('local-worker-text-history-required');
      const context={messages:history,...(edit?{systemPrompt:String(edit.system)}:{})};
      const generation={...(config.reasoning==='none'?{}:{reasoning:config.reasoning}),
        ...(analysis?{analysisSelection:edit.contract??(edit.delivery?'delivery' as const:edit.work?(edit.fields?'work-fields' as const:'work' as const):edit.fields?'fields' as const:true as const)}:edit?{promptSelection:true as const}:{}),
        ...(input.requestId?.startsWith('local-batch-')?{lineSelection:true as const}:{})};
      const packet=localMainPacket(config,normalizeContext(context),generation);
      requestContext={schema:'local-packet-context-1',packetHash:createHash('sha256').update(JSON.stringify(packet)).digest('hex'),
        messageCount:packet.messages.length,roles:packet.messages.reduce<Record<string,number>>((roles,m)=>{
          roles[m.role]=(roles[m.role]??0)+1;return roles;},{}),historyMessageCount:input.previous?.history?.length??0,
        thinkingMessageCount:packet.messages.filter(m=>('reasoning_content' in m&&!!m.reasoning_content)||('reasoning' in m&&!!m.reasoning)).length,
        preserveThinking:packet.chat_template_kwargs?.preserve_thinking??(config.reasoning!=='none')};
      release=await edgeGpu()?.acquire(signal);
      const capacity=await checkLocalContextCapacity(localContextCounter,context);requestContext.inputTokens=capacity.inputTokens!;
      const auth=await authorize(signal);signal.throwIfAborted();
      sent=true;
      const message=await models.completeSimple(model,context,{...auth,signal,
        ...generation,maxTokens:config.maxTokens,
        maxRetries:0,deferred:false,timeoutMs:input.timeoutMs,transport:'sse'});
      const response=message.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
      const keys=['input','output','cacheRead','cacheWrite','totalTokens'] as const;
      const validUsage=keys.every(k=>Number.isSafeInteger(message.usage[k])&&message.usage[k]>=0)&&
        message.usage.totalTokens===message.usage.input+message.usage.output+message.usage.cacheRead+message.usage.cacheWrite;
      const usage=validUsage&&!(['error','aborted'].includes(message.stopReason)&&keys.every(k=>message.usage[k]===0))?
        Object.fromEntries(keys.map(k=>[k,(input.previous?.usage?.[k]??0)+message.usage[k]])):undefined;
      const retained={history:[...history,message],response,usage};
      // A closed, identified, metered length stop is a known incomplete answer. Preserve its
      // evidence and counted call, release the GPU hold, and never continue or resend it implicitly.
      if(!signal.aborted&&message.stopReason==='length'&&message.api===model.api&&message.model===model.id&&message.provider===LOCAL_MAIN_PROVIDER&&
        message.responseModel===config.model&&usage&&message.content.every(c=>c.type==='text'||c.type==='thinking'))
        return {...base(),...retained,state:'failed',reason:'local-worker-output-truncated',reportedModel:message.responseModel};
      if(message.stopReason!=='stop'||message.model!==model.id||message.provider!==LOCAL_MAIN_PROVIDER||
        message.responseModel!==config.model||!usage||!response.trim()||message.content.some(c=>c.type!=='text'&&c.type!=='thinking'))
        return {...base(),...retained,state:'unconfirmed',reason:'local-worker-response-unconfirmed'};
      return {...base(),...retained,state:'completed',reportedModel:message.responseModel,
        conversationId:input.conversationId??randomUUID(),numTurns:(input.previous?.numTurns??0)+1};
    }catch(error){return {...base(),state:sent?'unconfirmed':'not-started',reason:sent?'local-worker-transport-unconfirmed':
      error instanceof Error&&error.message.startsWith('local-context-')?error.message:'local-worker-preflight-failed'};}
    finally{release?.();}
  };
}

/** Local GPU pool uses the shared durable lifecycle, independent of subscription identity. */
export class LocalWorker extends SubscriptionWorker{
  readonly config:LocalMainConfig;
  readonly configIdentity:string;
  constructor(filename:string,authority:WorkAuthority,grant:LocalWorkerGrant,approve:(attempt:WorkerAttempt)=>boolean,
    connection:LocalWorkerConnection,now:()=>number=Date.now,settings:Omit<WorkerSettings,'localProfile'>={}){
    const config=validateLocalMainConfig(connection.config);
    if(config.generation)throw Error('adaptive-local-worker-unsupported');
    const identity=createHash('sha256').update(JSON.stringify(config)).digest('hex');
    if(identity!==connection.configIdentity||connection.localContextCounter.budget.connectionProfile!==identity||
      connection.localContextCounter.budget.contextWindow!==config.contextWindow||connection.localContextCounter.budget.maxTokens!==config.maxTokens)
      throw Error('local-worker-connection-profile-mismatch');
    if(Object.keys(grant).some(k=>!['id','expiresAt','maxCalls','timeoutMs','maxConcurrent','window'].includes(k))||grant.maxConcurrent!==1)
      throw Error('invalid-local-worker-grant');
    const localProfile={connectionProfile:identity,reasoning:config.reasoning};
    super(filename,authority,{...structuredClone(grant),models:{[config.model]:LOCAL_MAIN_PROVIDER},localProfile} as WorkerGrant,
      approve,localWorkerTransport({...connection,config}),now,{...settings,localProfile,prepare:attempt=>{
        if(attempt.model!==config.model||attempt.thinking!==(config.reasoning==='none'?'off':config.reasoning))throw Error('local-worker-effort-not-granted');
        return settings.prepare?.(attempt)??{prompt:attempt.prompt,applied:[]};
      }});
    this.config=config;this.configIdentity=identity;
  }
}

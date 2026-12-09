import {createHash} from 'node:crypto';
import {SubscriptionWorker,type WorkerGrant,type WorkerInput,type WorkerResult,type WorkerSettings} from './subscription-worker.ts';
import {WorkAuthority,type Binding} from '../main/work-authority.ts';
import {OpenRouterBudget,utcBudgetPeriod,MONTHLY_SPEND_CEILING_MICROS} from '../usage/openrouter-budget.ts';
import {FreeQuota} from '../usage/free-quota.ts';
import {openRouterRequest,OpenRouterError} from '../../providers/openrouter-http.mjs';
import {priceUpperBound,decimalCeil} from '../../catalog/catalog.mjs';
import {sumAmounts,tokenCost,amount} from '../../usage/money.mjs';
import {parseChatReceipt} from '../../providers/openrouter-transport.mjs';
import {createOpenRouterEndpointObserver} from './openrouter-endpoint.ts';

export type OpenRouterRoute={modelId:string;upstream:string;maxOutputTokens:number;maxRequestMicros:number;effort?:string};
export type OpenRouterGrant=Omit<WorkerGrant,'models'|'maxPerPool'> & {routes:Record<string,OpenRouterRoute>};
export type EndpointObservation={modelId:string;canonicalId:string;upstream:string;upstreamName:string;
  contextWindow:number;maxOutputTokens:number;pricing:Record<string,unknown>;observedAt:number;
  supportedParameters:string[];efforts?:string[]};
export type OpenRouterPacket={model:string;upstream:string;effort?:string;messages:{role:'user';content:string}[]};
export type OpenRouterAvailability={state:'blocked'|'available';reason:string;evidence:string;observedAt:number};
export type OpenRouterWorkerOptions={
  budget:OpenRouterBudget;quota:FreeQuota;
  observeEndpoint?:(route:OpenRouterRoute,signal:AbortSignal)=>Promise<EndpointObservation>;
  /** Host authentication must establish the credits-only route; model output cannot assert billing scope. */
  authorize:(signal:AbortSignal)=>Promise<{apiKey:string;creditsOnly:boolean}>;
  /** Inspect the entire minimized packet, not a model's self-declared public flag. */
  approvePacket:(packet:OpenRouterPacket,binding:Binding,requestId:string)=>boolean;
  fetchImpl?:typeof fetch;now?:()=>number;
  prepare?:WorkerSettings['prepare'];
  /** Privacy mode: Main refuses this route while privacy is on (it has no masking). */
  egress?:WorkerSettings['egress'];
  availability?:()=>OpenRouterAvailability;
};
const validModel=(id:string)=>typeof id==='string'&&/^[a-z0-9_.-]+\/[a-z0-9_.-]+(?::free)?$/i.test(id)&&!id.includes('..');
const safeHttpCodes=new Set(['offline','request-not-allowed','invalid-request-options','aborted-or-timeout',
  'http-error','invalid-response-envelope','response-too-large','invalid-response-or-network']);

/** Text candidates only. Reuses shared worker concurrency/replay while keeping dollar accounting separate. */
export class OpenRouterWorker extends SubscriptionWorker {
  private readonly availabilityReader?:()=>OpenRouterAvailability;
  constructor(file:string,authority:WorkAuthority,grant:OpenRouterGrant,options:OpenRouterWorkerOptions,totalMaxConcurrent=8){
    const routes=structuredClone(grant.routes);
    if(!routes||!Object.keys(routes).length||Object.values(routes).some(r=>!validModel(r.modelId)||
      !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(r.upstream)||!Number.isSafeInteger(r.maxOutputTokens)||r.maxOutputTokens<1||r.maxOutputTokens>65536||
      !Number.isSafeInteger(r.maxRequestMicros)||r.maxRequestMicros<0||r.maxRequestMicros>MONTHLY_SPEND_CEILING_MICROS||
      (r.effort!==undefined&&!['none','minimal','low','medium','high','xhigh','max'].includes(r.effort))))throw Error('invalid-openrouter-routes');
    const policy={...grant,routes,models:Object.fromEntries(Object.keys(routes).sort().map(id=>[id,'openrouter']))};
    super(file,authority,policy,attempt=>!attempt.previousRequestId&&!attempt.thinking,
      openRouterWorkerTransport(authority,routes,options,grant.expiresAt),options.now??Date.now,{totalMaxConcurrent,prepare:options.prepare,...(options.egress?{egress:options.egress}:{})});
    this.availabilityReader=options.availability;
  }
  override resources(now?:number){return {...super.resources(now),
    ...(this.availabilityReader?{availability:checkedAvailability(this.availabilityReader)}:{})};}
}
function checkedAvailability(read:()=>OpenRouterAvailability):OpenRouterAvailability{
  try{const value=read();if(value&&['blocked','available'].includes(value.state)&&/^[a-z-]{1,60}$/.test(value.reason))return value;}catch{}
  return {state:'blocked',reason:'availability-unverified',evidence:'host-observation-unavailable',observedAt:0};
}

export function openRouterWorkerTransport(authority:WorkAuthority,suppliedRoutes:Record<string,OpenRouterRoute>,o:OpenRouterWorkerOptions,expiresAt:number){
  const routes=structuredClone(suppliedRoutes);
  const now=o.now??Date.now;
  const publicEndpoint=createOpenRouterEndpointObserver({fetchImpl:o.fetchImpl,now});
  return async(input:WorkerInput):Promise<WorkerResult>=>{
    const started=now(),signal=AbortSignal.any([AbortSignal.timeout(input.timeoutMs),...(input.signal?[input.signal]:[])]);
    const base=()=>({wallMs:Math.max(0,now()-started),stdout:'',stderr:'',exitCode:null});
    const bounded=async<T>(operation:()=>Promise<T>):Promise<T>=>{
      signal.throwIfAborted();let abort:()=>void=()=>{};
      try{return await Promise.race([operation(),new Promise<never>((_,reject)=>{
        abort=()=>reject(Error('openrouter-preflight-aborted'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
      })]);}finally{signal.removeEventListener('abort',abort);}
    };
    let sent=false,reserved=false,settled=false,actualCostUsd:number|undefined;let stage='packet';
    const id=input.requestId,binding=input.binding;
    try{
      if(!id||!binding||input.previous||input.thinking)throw Error('unsupported-openrouter-continuation');
      if(o.availability){
        const availability=checkedAvailability(o.availability);
        if(availability.state==='blocked')return {...base(),state:'not-started',reason:'openrouter-'+availability.reason+'-blocked',
          diagnostic:{route:'openrouter',stage:'availability',code:availability.reason}};
      }
      const route=routes[input.model];if(!route)throw Error('unknown-openrouter-route');
      if(!input.prompt.trim()||Buffer.byteLength(input.prompt)>24000)throw Error('invalid-openrouter-packet');
      const packet:OpenRouterPacket={model:route.modelId,upstream:route.upstream,...(route.effort?{effort:route.effort}:{}),
        messages:[{role:'user',content:input.prompt}]};
      if(!o.approvePacket(structuredClone(packet),binding,id))throw Error('openrouter-packet-not-approved');
      authority.assertCurrent(binding);signal.throwIfAborted();
      stage='endpoint';const endpoint=structuredClone(await bounded(()=>(o.observeEndpoint??publicEndpoint)(structuredClone(route),signal)));
      if(endpoint.modelId!==route.modelId||endpoint.upstream!==route.upstream||!endpoint.upstreamName||!validModel(endpoint.canonicalId)||
        !Number.isSafeInteger(endpoint.observedAt)||!Number.isSafeInteger(endpoint.contextWindow)||endpoint.contextWindow<1||
        !Number.isSafeInteger(endpoint.maxOutputTokens)||endpoint.maxOutputTokens<route.maxOutputTokens||
        !endpoint.supportedParameters.includes('max_tokens')||
        (route.effort&&(!endpoint.supportedParameters.includes('reasoning')||!endpoint.efforts?.includes(route.effort))))throw Error('endpoint-not-qualified');
      const assertFresh=()=>{
        const observedNow=now();
        if(endpoint.observedAt>observedNow||observedNow-endpoint.observedAt>900_000)throw Error('endpoint-not-qualified');
      };assertFresh();
      const price=priceUpperBound(endpoint.pricing,new Date(endpoint.observedAt).toISOString(),'openrouter-endpoint');
      // Full endpoint input capacity is conservative; UTF-8 length is not an exact tokenizer bound.
      const quote=sumAmounts(tokenCost(endpoint.contextWindow,price.inputMicrosPerMillion),
        tokenCost(route.maxOutputTokens,price.outputMicrosPerMillion),price.requestFeeMicros);
      const free=route.modelId.endsWith(':free');
      if((free&&quote!==0)||quote>route.maxRequestMicros)throw Error('route-price-not-admitted');
      stage='credential';const auth=await bounded(()=>o.authorize(signal));
      // A pinned free endpoint has zero upper-bound price and an explicit zero request ceiling.
      // Paid routes need verified credits-only billing; historical zero BYOK usage is not proof.
      if(auth.creditsOnly!==true&&!free)throw Error('credits-only-route-required');
      stage='allowance';const observationStart=now();
      const key=await openRouterRequest('/key',{apiKey:auth.apiKey,fetchImpl:o.fetchImpl,signal});
      const remaining=key?.data?.limit_remaining;
      if(!(remaining===null||(typeof remaining==='number'&&Number.isFinite(remaining)&&remaining>=0)))throw Error('key-allowance-unknown');
      // Check a numeric allowance without rounding it upward into extra available money.
      if(remaining!==null&&remaining<quote/1_000_000)throw Error('key-allowance-insufficient');
      if(!free){
        stage='credits';
        const credits=await openRouterRequest('/credits',{apiKey:auth.apiKey,fetchImpl:o.fetchImpl,signal});
        const total=credits?.data?.total_credits,usage=credits?.data?.total_usage;
        if(typeof total!=='number'||!Number.isFinite(total)||total<0||typeof usage!=='number'||!Number.isFinite(usage)||usage<0)
          throw Error('account-credits-unverified');
        if(total-usage<quote/1_000_000)throw Error('account-credits-insufficient');
      }
      authority.assertCurrent(binding);signal.throwIfAborted();assertFresh();
      stage='budget';const period=utcBudgetPeriod(now());
      const hold=o.budget.reserve({id,task:binding.workId,maxCostMicros:quote});
      if(!hold.granted)throw Error('monthly-reservation-rejected');reserved=true;
      if(free){stage='free-quota';const counter=key?.data?.free_model_daily_requests;
        if(!counter)throw Error('free-quota-unavailable');
        o.quota.reserve(id,{startedAt:observationStart,observedAt:now(),used:counter.used,limit:counter.limit,remaining:counter.remaining},now());}
      const body={model:route.modelId,messages:packet.messages,stream:false,max_tokens:route.maxOutputTokens,
        ...(route.effort?{reasoning:{effort:route.effort}}:{}),provider:{only:[route.upstream],order:[route.upstream],allow_fallbacks:false,
          // Free routes inherit the owner's account privacy choices, including separate
          // public-prompt/training exclusions. Do not override them with explicit allow.
          // Paid routes retain the stricter request-level opt-out.
          require_parameters:true,...(!free?{data_collection:'deny'}:{}),max_price:{prompt:price.inputMicrosPerMillion/1_000_000,
            completion:price.outputMicrosPerMillion/1_000_000,request:price.requestFeeMicros/1_000_000}}};
      authority.assertCurrent(binding);signal.throwIfAborted();assertFresh();
      if(utcBudgetPeriod(now())!==period)throw Error('budget-month-changed');
      if(now()>=expiresAt)throw Error('worker-grant-expired');
      if(!o.approvePacket(structuredClone(packet),binding,id))throw Error('openrouter-packet-no-longer-approved');
      if(o.availability&&checkedAvailability(o.availability).state==='blocked')throw Error('openrouter-availability-changed');
      authority.recordIntent(id,createHash('sha256').update(JSON.stringify(body)).digest('hex'),binding);
      stage='transport';sent=true;
      const raw=await openRouterRequest('/chat/completions',{apiKey:auth.apiKey,body,fetchImpl:o.fetchImpl,signal,timeoutMs:input.timeoutMs});
      authority.recordProviderResponse(id,JSON.stringify(raw));
      if(typeof raw?.id!=='string'||!/^[a-zA-Z0-9_-]{1,180}$/.test(raw.id))throw Error('generation-id-unavailable');
      o.budget.noteReceipt(id,raw.id);stage='receipt';
      const receipt=await openRouterRequest('/generation?id='+raw.id,{apiKey:auth.apiKey,fetchImpl:o.fetchImpl,signal});
      if(receipt?.data?.id!==raw.id||receipt.data.is_byok!==false||typeof receipt.data.total_cost!=='number'||
        !Number.isFinite(receipt.data.total_cost)||receipt.data.total_cost<0)throw Error('generation-cost-unverified');
      const actual=decimalCeil(String(receipt.data.total_cost),6);amount(actual);
      o.budget.settle(id,{actualCostMicros:actual,evidence:raw.id});settled=true;actualCostUsd=actual/1_000_000;
      if(free)o.quota.complete(id);
      stage='content';const parsed=parseChatReceipt(raw,{modelId:route.modelId,catalogModelId:endpoint.canonicalId,
        upstreamName:endpoint.upstreamName,contextWindow:endpoint.contextWindow,upstream:route.upstream},{maxOutputTokens:route.maxOutputTokens},[]);
      if(!parsed.ok||!('value' in parsed)||parsed.value.stopReason!=='stop'||parsed.actualCostMicros!==actual||actual>quote)
        throw Error('openrouter-response-rejected');
      const response=(parsed.value.content as {type:string;text?:string}[]).filter(c=>c.type==='text').map(c=>c.text).join('\n');
      if(!response.trim())throw Error('openrouter-response-empty');
      const result:WorkerResult={...base(),state:'completed',reportedModel:raw.model,response,actualCostUsd,
        usage:{input:parsed.value.inputTokens,output:parsed.value.outputTokens,totalTokens:parsed.value.inputTokens+parsed.value.outputTokens}};
      authority.recordResponse(id,JSON.stringify(result));return result;
    }catch(error){
      // Known pre-send failures settle only this call's newly acquired hold. Unknown POSTs never become free.
      if(reserved&&!sent&&id){try{o.budget.settle(id,{actualCostMicros:0,evidence:'not-sent:'+id});settled=true;actualCostUsd=0;}catch{}}
      const code=error instanceof OpenRouterError&&safeHttpCodes.has(error.code)?error.code:'local-check-failed';
      const httpStatus=error instanceof OpenRouterError&&code==='http-error'&&Number.isInteger(error.status)&&
        error.status>=400&&error.status<=599?error.status:undefined;
      const diagnostic:NonNullable<WorkerResult['diagnostic']>={route:'openrouter',stage,code,...(httpStatus?{httpStatus}:{})};
      if(sent&&stage==='transport'&&httpStatus&&id){
        // Record only the provider's HTTP rejection fact, never its arbitrary body, headers or reason text.
        // An HTTP error is not billing evidence and cannot release the monetary hold or enable retry.
        try{authority.recordProviderResponse(id,JSON.stringify({type:'openrouter-http-rejection',...diagnostic}));}catch{}
      }
      return {...base(),state:sent?'unconfirmed':'not-started',diagnostic,actualCostUsd,
        reason:'openrouter-'+stage+(httpStatus?'-http-'+httpStatus:'')+'-'+(settled?'accounted':'unconfirmed')};
    }
  };
}

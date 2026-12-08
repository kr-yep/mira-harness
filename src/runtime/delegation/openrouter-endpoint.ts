import {MODELS_URL,endpointsUrl,fetchMetadata} from '../../catalog/metadata.mjs';
import {priceUpperBound} from '../../catalog/catalog.mjs';
import type {OpenRouterRoute,EndpointObservation} from './openrouter-worker.ts';

type ObjectValue=Record<string,unknown>;
const object=(v:unknown):v is ObjectValue=>!!v&&typeof v==='object'&&!Array.isArray(v);
const text=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=300&&!/[\u0000-\u001f\u007f]/.test(v);
const positive=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const strings=(v:unknown):v is string[]=>Array.isArray(v)&&v.every(text);
const modelId=(v:unknown):v is string=>text(v)&&/^[a-z0-9_.-]+\/[a-z0-9_.-]+(?::free)?$/i.test(v)&&!v.includes('..');
const effortNames=new Set(['none','minimal','low','medium','high','xhigh','max']);

/** Public catalog evidence only: never establishes account login, credits or privacy permission. */
export function parseOpenRouterEndpoint(models:unknown,endpoints:unknown,route:OpenRouterRoute,observedAt:number):EndpointObservation {
  if(!modelId(route.modelId)||route.modelId.startsWith('openrouter/')||!text(route.upstream)||
    !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(route.upstream)||!Number.isSafeInteger(observedAt)||observedAt<0||
    !object(models)||!Array.isArray(models.data)||!object(endpoints)||!object(endpoints.data)||!Array.isArray(endpoints.data.endpoints))
    throw Error('invalid-endpoint-catalog');
  const matches=models.data.filter((m:unknown)=>object(m)&&(m.id===route.modelId||m.canonical_slug===route.modelId));
  if(matches.length!==1)throw Error('ambiguous-or-missing-model');
  const model=matches[0] as ObjectValue;
  if(!modelId(model.id)||!modelId(model.canonical_slug)||model.alias_target||endpoints.data.id!==model.id||
    !object(model.architecture)||!strings(model.architecture.input_modalities)||!model.architecture.input_modalities.includes('text')||
    !strings(model.architecture.output_modalities)||!model.architecture.output_modalities.includes('text')||!positive(model.context_length))
    throw Error('endpoint-model-mismatch');
  // A base provider tag can route to its variants. Include every available matching variant in the bound.
  const rows=endpoints.data.endpoints.filter((e:unknown)=>object(e)&&text(e.tag)&&
    (e.tag===route.upstream||(!route.upstream.includes('/')&&e.tag.startsWith(route.upstream+'/')))&&e.status===0) as ObjectValue[];
  if(!rows.length)throw Error('endpoint-unavailable');
  const seen=new Set<string>();const prices:ObjectValue[]=[];const contexts:number[]=[];const outputs:number[]=[];
  let supported:string[]|undefined,provider:string|undefined;
  for(const ep of rows){
    if(ep.model_id!==model.id||!text(ep.tag)||seen.has(ep.tag)||!text(ep.provider_name)||
      (provider!==undefined&&provider!==ep.provider_name)||!positive(ep.context_length)||!positive(ep.max_completion_tokens)||
      !strings(ep.supported_parameters)||!object(ep.pricing))throw Error('ambiguous-or-incomplete-endpoint');
    seen.add(ep.tag);provider=ep.provider_name;
    priceUpperBound(ep.pricing,new Date(observedAt).toISOString(),endpointsUrl(route.modelId));
    const {overrides,...base}=ep.pricing;
    prices.push(base,...(Array.isArray(overrides)?overrides as ObjectValue[]:[]));
    contexts.push(Math.min(model.context_length,ep.context_length));
    const modelOutput=object(model.top_provider)?model.top_provider.max_completion_tokens:undefined;
    outputs.push(positive(modelOutput)?Math.min(modelOutput,ep.max_completion_tokens):ep.max_completion_tokens);
    supported=supported===undefined?[...ep.supported_parameters]:supported.filter(p=>(ep.supported_parameters as string[]).includes(p));
  }
  const reasoning=object(model.reasoning)?model.reasoning:undefined;
  const efforts=strings(reasoning?.supported_efforts)?reasoning.supported_efforts.filter(e=>effortNames.has(e)&&
    !(e==='none'&&reasoning.mandatory===true)):[];
  // Largest routable capacity bounds input billing; smallest output limit works on every matching endpoint.
  return {modelId:route.modelId,canonicalId:model.canonical_slug,upstream:route.upstream,upstreamName:provider!,
    contextWindow:Math.max(...contexts),maxOutputTokens:Math.min(...outputs),
    pricing:{...prices[0],overrides:prices.slice(1)},observedAt,supportedParameters:supported!,efforts};
}

export function createOpenRouterEndpointObserver(o:{fetchImpl?:typeof fetch;now?:()=>number}={}) {
  return async(route:OpenRouterRoute,signal:AbortSignal):Promise<EndpointObservation>=>{
    // Validate before any network activity. No auth headers or task content go to metadata endpoints.
    if(!modelId(route.modelId)||route.modelId.startsWith('openrouter/'))throw Error('invalid-endpoint-model');
    const observedAt=(o.now??Date.now)();
    const [models,endpoints]=await Promise.all([
      fetchMetadata(MODELS_URL,{fetchImpl:o.fetchImpl,signal}),
      fetchMetadata(endpointsUrl(route.modelId),{fetchImpl:o.fetchImpl,signal})
    ]);
    return parseOpenRouterEndpoint(models,endpoints,route,observedAt);
  };
}

/** Host discovery from already fetched public metadata. Candidates are not execution grants.
 * Each endpoint is parsed with the same billing and identity checks used by dispatch. */
export function listOpenRouterFreeModelCandidates(models:unknown,observedAt:number):string[]{
  if(!object(models)||!Array.isArray(models.data)||!Number.isSafeInteger(observedAt)||observedAt<0)
    throw Error('invalid-endpoint-catalog');
  const ids=new Set<string>();
  for(const value of models.data){
    if(!object(value)||!modelId(value.id)||!value.id.endsWith(':free')||value.alias_target||
      !object(value.architecture)||!strings(value.architecture.input_modalities)||!value.architecture.input_modalities.includes('text')||
      !strings(value.architecture.output_modalities)||!value.architecture.output_modalities.includes('text')||!object(value.pricing))continue;
    try{const price=priceUpperBound(value.pricing,new Date(observedAt).toISOString(),MODELS_URL);
      if(price.inputMicrosPerMillion===0&&price.outputMicrosPerMillion===0&&price.requestFeeMicros===0)ids.add(value.id);
    }catch{/* Unqualified prices never establish a free route. */}
  }
  return [...ids].sort();
}

export function discoverOpenRouterFreeRoutes(models:unknown,endpoints:unknown,observedAt:number,maxOutputTokens=2048):
  {route:OpenRouterRoute;endpoint:EndpointObservation}[]{
  if(!positive(maxOutputTokens)||maxOutputTokens>65536||!object(endpoints)||!object(endpoints.data)||
    !modelId(endpoints.data.id)||!Array.isArray(endpoints.data.endpoints))throw Error('invalid-free-discovery-input');
  const id=endpoints.data.id;
  if(!listOpenRouterFreeModelCandidates(models,observedAt).includes(id))return [];
  const tags=[...new Set(endpoints.data.endpoints.filter((ep:unknown)=>object(ep)&&ep.status===0&&text(ep.tag))
    .map((ep:ObjectValue)=>ep.tag as string))].sort();
  const routes:{route:OpenRouterRoute;endpoint:EndpointObservation}[]=[];
  for(const tag of tags){
    const route:OpenRouterRoute={modelId:id,upstream:tag,maxOutputTokens,maxRequestMicros:0};
    try{const endpoint=parseOpenRouterEndpoint(models,endpoints,route,observedAt);
      const price=priceUpperBound(endpoint.pricing,new Date(observedAt).toISOString(),endpointsUrl(id));
      if(endpoint.supportedParameters.includes('max_tokens')&&endpoint.maxOutputTokens>=maxOutputTokens&&
        price.inputMicrosPerMillion===0&&price.outputMicrosPerMillion===0&&price.requestFeeMicros===0)routes.push({route,endpoint});
    }catch{/* One rejected endpoint cannot qualify itself through a different provider. */}
  }
  return routes;
}

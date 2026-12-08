import test from 'node:test';
import assert from 'node:assert/strict';
import {parseOpenRouterEndpoint,createOpenRouterEndpointObserver,listOpenRouterFreeModelCandidates,discoverOpenRouterFreeRoutes} from '../src/runtime/delegation/openrouter-endpoint.ts';
import {priceUpperBound} from '../src/catalog/catalog.mjs';
import {MODELS_URL,endpointsUrl} from '../src/catalog/metadata.mjs';

const route={modelId:'test/model',upstream:'test',maxOutputTokens:100,maxRequestMicros:10000,effort:'low'};
const now=Date.parse('2026-10-08T10:00:00Z');
const model=()=>({id:'test/model',canonical_slug:'test/model-20261001',context_length:8000,
  architecture:{input_modalities:['text'],output_modalities:['text']},top_provider:{max_completion_tokens:2000},
  reasoning:{mandatory:true,supported_efforts:['none','low','high']}});
const ep=()=>({model_id:'test/model',tag:'test',provider_name:'Test',status:0,context_length:4000,max_completion_tokens:1000,
  supported_parameters:['max_tokens','reasoning'],pricing:{prompt:'0.000001',completion:'0.000002'}});
function fixture(){return {models:{data:[model()]},endpoints:{data:{id:'test/model',endpoints:[ep()]}}};}
function parse(f,options=route){return parseOpenRouterEndpoint(f.models,f.endpoints,options,now);}

test('public observer checks exact catalog identity, supported effort and limits without auth or inference',async()=>{
 const f=fixture(),calls=[];
 const observe=createOpenRouterEndpointObserver({now:()=>now,fetchImpl:async(url,options)=>{
  calls.push({url,options});return new Response(JSON.stringify(url===MODELS_URL?f.models:f.endpoints),{headers:{'content-type':'application/json'}});
 }});
 const result=await observe(route,new AbortController().signal);
 assert.deepEqual(calls.map(c=>c.url).sort(),[MODELS_URL,endpointsUrl(route.modelId)].sort());
 for(const {options} of calls){assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,undefined);assert.equal(options.body,undefined);}
 assert.equal(result.modelId,route.modelId);assert.equal(result.canonicalId,'test/model-20261001');
 assert.deepEqual(result.efforts,['low','high']);assert.equal(result.contextWindow,4000);assert.equal(result.maxOutputTokens,1000);
 assert.equal(result.observedAt,now);
});
test('free catalog remains free and is not silently converted into a paid canonical request',()=>{
 const f=fixture();f.models.data[0].id+=':free';f.endpoints.data.id+=':free';f.endpoints.data.endpoints[0].model_id+=':free';
 f.endpoints.data.endpoints[0].pricing={prompt:'0',completion:'0'};
 const result=parse(f,{...route,modelId:'test/model:free'});
 assert.equal(result.modelId,'test/model:free');assert.equal(priceUpperBound(result.pricing,'date','source').inputMicrosPerMillion,0);
});
test('base-provider group reserves worst reachable prices/capacity and intersects output and parameters',()=>{
 const f=fixture();f.endpoints.data.endpoints.push({...ep(),tag:'test/region',context_length:12000,max_completion_tokens:500,
  supported_parameters:['max_tokens'],pricing:{prompt:'0.000003',completion:'0.000001',overrides:[{completion:'0.000005'}]}});
 const result=parse(f),price=priceUpperBound(result.pricing,'date','source');
 assert.equal(result.contextWindow,8000);assert.equal(result.maxOutputTokens,500);assert.deepEqual(result.supportedParameters,['max_tokens']);
 assert.equal(price.inputMicrosPerMillion,3000000);assert.equal(price.outputMicrosPerMillion,5000000);
 const specific=parse(f,{...route,upstream:'test/region'});assert.equal(specific.maxOutputTokens,500);
});
test('different providers and disabled endpoints cannot qualify a selected route',()=>{
 const f=fixture();f.endpoints.data.endpoints[0].status=1;
 f.endpoints.data.endpoints.push({...ep(),tag:'other'});assert.throws(()=>parse(f),/endpoint-unavailable/);
});
test('ambiguous identities, redirects and incomplete billing metadata are rejected',()=>{
 const mutations=[
  f=>f.models.data.push(model()),f=>{f.models.data[0].alias_target='other/model';},
  f=>{f.endpoints.data.id='other/model';},f=>{f.endpoints.data.endpoints[0].model_id='other/model';},
  f=>f.endpoints.data.endpoints.push(ep()),f=>f.endpoints.data.endpoints.push({...ep(),tag:'test/region',provider_name:'Other'}),
  f=>{f.endpoints.data.endpoints[0].pricing={prompt:'0'};},
  f=>{f.endpoints.data.endpoints[0].pricing.new_charge='1';},
  f=>{f.endpoints.data.endpoints[0].context_length=null;},
  f=>{f.models.data[0].architecture.input_modalities=['audio'];}
 ];
 for(const mutate of mutations){const f=fixture();mutate(f);assert.throws(()=>parse(f));}
});
test('reasoning parameter alone never invents effort choices',()=>{
 const f=fixture();delete f.models.data[0].reasoning.supported_efforts;
 assert.deepEqual(parse(f).efforts,[]);
});
test('observer cancellation and unsupported model routes cause no HTTP request',async()=>{
 let calls=0;const observe=createOpenRouterEndpointObserver({fetchImpl:async()=>{calls++;throw Error('must not send');}});
 const controller=new AbortController();controller.abort();
 await assert.rejects(observe(route,controller.signal));assert.equal(calls,0);
 for(const id of ['openrouter/auto','test/model:online','test/../model'])await assert.rejects(observe({...route,modelId:id},new AbortController().signal));
 assert.equal(calls,0);
});
test('free discovery qualifies exact active zero-price endpoints and never grants a paid or incomplete route',()=>{
 const f=fixture();f.models.data[0].id+=':free';f.models.data[0].pricing={prompt:'0',completion:'0'};
 f.endpoints.data.id+=':free';f.endpoints.data.endpoints[0].model_id+=':free';f.endpoints.data.endpoints[0].pricing={prompt:'0',completion:'0'};
 const good=f.endpoints.data.endpoints[0];f.endpoints.data.endpoints.push(
  {...good,tag:'paid',pricing:{prompt:'0.000001',completion:'0'}},
  {...good,tag:'disabled',status:1},{...good,tag:'short',max_completion_tokens:99},
  {...good,tag:'missing',supported_parameters:[]});
 assert.deepEqual(listOpenRouterFreeModelCandidates(f.models,now),['test/model:free']);
 const found=discoverOpenRouterFreeRoutes(f.models,f.endpoints,now,100);
 assert.equal(found.length,1);assert.deepEqual(found[0].route,{modelId:'test/model:free',upstream:'test',maxOutputTokens:100,maxRequestMicros:0});
 f.models.data[0].pricing={prompt:'0',completion:'0',unknown_charge:'1'};
 assert.deepEqual(listOpenRouterFreeModelCandidates(f.models,now),[]);
 assert.deepEqual(discoverOpenRouterFreeRoutes(f.models,f.endpoints,now,100),[]);
});

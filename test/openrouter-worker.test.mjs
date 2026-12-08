import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {OpenRouterWorker} from '../src/runtime/delegation/openrouter-worker.ts';
import {OpenRouterBudget} from '../src/runtime/usage/openrouter-budget.ts';
import {FreeQuota} from '../src/runtime/usage/free-quota.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
const json=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
const raw=(model,cost=.001)=>({id:'gen_one',model,provider:'Test',usage:{cost,is_byok:false,prompt_tokens:10,completion_tokens:20},
 choices:[{finish_reason:'stop',message:{role:'assistant',content:'candidate'}}]});
function fixture(t,o={}){
 const root=mkdtempSync(join(tmpdir(),'mira-or-worker-'));const authority=new WorkAuthority(join(root,'work.sqlite'));authority.create('work');
 let now=Date.parse('2026-10-08T10:00:00Z');const budget=new OpenRouterBudget(join(root,'budget.sqlite'),50_000_000,()=>now);
 if(!o.noOpening)budget.confirmOpening({period:'2026-10',scope:'account',openingSpentMicros:o.opening??0,evidence:'test-opening'});
 const quota=new FreeQuota(join(root,'free.sqlite')),free=o.free??false;
 const route={modelId:free?'test/model:free':'test/model',upstream:'test',maxOutputTokens:1000,maxRequestMicros:o.maxRequest??10000,...(o.effort?{effort:o.effort}:{})};
 const endpoint={modelId:route.modelId,canonicalId:'test/model',upstream:'test',upstreamName:'Test',contextWindow:4000,maxOutputTokens:2000,
  observedAt:now,pricing:free?{prompt:'0',completion:'0'}:{prompt:'0.000001',completion:'0.000002'},supportedParameters:['max_tokens','reasoning'],efforts:['low']};
 const grant={id:'or-test',expiresAt:now+60000,maxCalls:8,maxConcurrent:2,timeoutMs:2000,routes:{chosen:route}};
 const calls=[];let credentials=0,metadata=0,posts=0;let postStarted;const started=new Promise(r=>{postStarted=r;});
 const options={budget,quota,now:()=>now,availability:o.availability,approvePacket:o.approve??(()=>true),observeEndpoint:async()=>{metadata++;return {...endpoint,...o.endpoint};},
  authorize:async()=>{credentials++;return {apiKey:'fake-secret',creditsOnly:o.creditsOnly??true};},fetchImpl:async(url,init)=>{
   calls.push({url,body:init.body?JSON.parse(init.body):undefined});assert.equal(init.redirect,'error');
   if(url.includes('/models')){
    assert.equal(init.headers.Authorization,undefined);metadata++;
    if(url.endsWith('/endpoints'))return json({data:{id:route.modelId,endpoints:[{model_id:route.modelId,
     tag:route.upstream,provider_name:'Test',status:0,context_length:4000,max_completion_tokens:2000,
     pricing:endpoint.pricing,supported_parameters:endpoint.supportedParameters}]}});
    return json({data:[{id:route.modelId,canonical_slug:'test/model',context_length:4000,
     architecture:{input_modalities:['text'],output_modalities:['text']},reasoning:{supported_efforts:['low']}}]});
   }
   if(url.endsWith('/key')){o.onKey?.({setTime:n=>{now=n;},authority});return json({data:{limit_remaining:o.remaining??50,
    free_model_daily_requests:{used:0,limit:1000,remaining:o.freeRemaining??1000}}});}
   if(url.endsWith('/credits'))return json({data:o.credits??{total_credits:100,total_usage:1}});
   if(url.includes('/generation?')){if(o.receiptFails)throw Error('secret transport error');return json({data:{id:'gen_one',is_byok:false,total_cost:o.cost??(free?0:.001)}});}
   assert.ok(url.endsWith('/chat/completions'));posts++;postStarted();
   if(o.holdPost)return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));
   if(o.throwPost)throw Error('secret transport error');
   if(o.httpStatus)return new Response('SECRET-provider-rejection-body',{status:o.httpStatus,headers:{'content-type':'text/plain'}});
   return json(o.raw??raw(route.modelId,o.cost??(free?0:.001)));
  }};
 if(o.publicEndpoint)delete options.observeEndpoint;
 let worker=new OpenRouterWorker(join(root,'workers.sqlite'),authority,grant,options,3);
 t.after(async()=>{await worker.shutdown();quota.close();budget.close();authority.close();
  assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-or-worker-'));rmSync(root,{recursive:true,force:true});});
 return {root,authority,budget,quota,grant,options,calls,started,get worker(){return worker;},get posts(){return posts;},
  get credentials(){return credentials;},get metadata(){return metadata;},attempt:(id='or-one')=>({id,binding:{workId:'work',revision:1},model:'chosen',prompt:'public task'}),
  async reopen(){await worker.shutdown();worker=new OpenRouterWorker(join(root,'workers.sqlite'),authority,grant,options,3);}};
}
test('default public endpoint observer feeds real worker admission before credential and inference transport',async t=>{
 const f=fixture(t,{publicEndpoint:true,effort:'low'});
 assert.equal((await f.worker.dispatch(f.attempt())).state,'completed');assert.equal(f.metadata,2);assert.equal(f.credentials,1);
 assert.equal(f.posts,1);assert.equal(f.budget.resources().spentUsd,.001);
 assert.ok(f.calls.slice(0,2).every(c=>c.url.includes('/models')));assert.ok(f.calls[2].url.endsWith('/key'));
});
test('paid worker pins endpoint and effort, reserves before POST, settles receipt and replays without another request',async t=>{
 const f=fixture(t,{effort:'low'});const result=await f.worker.dispatch(f.attempt());
 assert.equal(result.state,'completed');assert.equal(result.response,'candidate');assert.equal(f.budget.resources().spentUsd,.001);
 assert.equal(result.actualCostUsd,.001);assert.equal(f.worker.usageRecords('work','openrouter')[0].actualCostUsd,.001);
 assert.equal(f.budget.resources().pendingRequests,0);const body=f.calls.find(c=>c.body).body;
 assert.deepEqual(body.provider.only,['test']);assert.equal(body.provider.allow_fallbacks,false);assert.equal(body.reasoning.effort,'low');
 assert.equal(body.provider.data_collection,'deny');
 assert.equal(body.max_tokens,1000);assert.equal(body.tools,undefined);assert.ok(!JSON.stringify(body).includes('fake-secret'));
 await f.reopen();await f.worker.dispatch(f.attempt());assert.equal(f.posts,1);assert.equal(f.worker.resources().counted,1);
});
test('egress denial precedes metadata, credentials, dollar reservation and POST',async t=>{
 const f=fixture(t,{approve:()=>false});const result=await f.worker.dispatch(f.attempt());
 assert.equal(result.state,'not-started');assert.equal(f.metadata,0);assert.equal(f.credentials,0);assert.equal(f.posts,0);
 assert.equal(f.budget.resources().pendingRequests,0);assert.equal(f.worker.resources().counted,1);
});
test('unknown POST remains counted and held after reopen; same ID is never resent',async t=>{
 const f=fixture(t,{throwPost:true});const r=await f.worker.dispatch(f.attempt());assert.equal(r.state,'unconfirmed');
 assert.ok(!JSON.stringify(r).includes('secret'));assert.equal(f.budget.resources().pendingUsd,.006);
 await f.reopen();assert.equal(f.worker.launch(f.attempt()).state,'unconfirmed');assert.equal(f.posts,1);
 assert.throws(()=>f.worker.launch(f.attempt('or-two')),/needs-reconciliation/);
});
for(const status of [404,429])test('HTTP '+status+' keeps sanitized diagnostics and durable rejection, holds money and never retries',async t=>{
 const f=fixture(t,{httpStatus:status});const r=await f.worker.dispatch(f.attempt());
 assert.equal(r.state,'unconfirmed');assert.equal(r.reason,'openrouter-transport-http-'+status+'-unconfirmed');
 assert.deepEqual(r.diagnostic,{route:'openrouter',stage:'transport',code:'http-error',httpStatus:status});
 const evidence=JSON.parse(f.authority.providerResponse('or-one'));
 assert.deepEqual(evidence,{type:'openrouter-http-rejection',...r.diagnostic});
 assert.ok(!JSON.stringify([r,evidence]).includes('SECRET'));assert.equal(f.budget.resources().pendingUsd,.006);
 await f.reopen();assert.deepEqual(f.worker.ticket('or-one',{workId:'work',revision:1}).result.diagnostic,r.diagnostic);
 assert.equal(f.worker.launch(f.attempt()).state,'unconfirmed');assert.equal(f.posts,1);
});
test('unrecognized local transport exceptions never expose arbitrary exception strings',async t=>{
 const f=fixture(t,{throwPost:true});const r=await f.worker.dispatch(f.attempt());
 assert.deepEqual(r.diagnostic,{route:'openrouter',stage:'transport',code:'invalid-response-or-network'});
 assert.ok(!JSON.stringify(r).includes('secret transport error'));
});
test('blocked availability stops before metadata/auth/POST without fallback, only explicit host observation permits next call',async t=>{
 let state='blocked';const f=fixture(t,{free:true,availability:()=>({state,reason:'account-data-policy',evidence:'host-http404-observation',observedAt:0})});
 assert.equal(f.worker.resources().availability.state,'blocked');
 const blocked=await f.worker.dispatch(f.attempt());assert.equal(blocked.state,'not-started');
 assert.equal(blocked.reason,'openrouter-account-data-policy-blocked');assert.equal(f.credentials,0);assert.equal(f.metadata,0);
 assert.equal(f.posts,0);assert.equal(f.budget.resources().pendingRequests,0);
 state='available';assert.equal(f.worker.resources().availability.state,'available');
 assert.equal((await f.worker.dispatch(f.attempt('or-after-host-update'))).state,'completed');assert.equal(f.posts,1);
});
test('availability reader failure is blocked, and observation withdrawal before send preserves an unsent settlement',async t=>{
 const bad=fixture(t,{availability:()=>{throw Error('SECRET observation');}});
 assert.equal((await bad.worker.dispatch(bad.attempt())).reason,'openrouter-availability-unverified-blocked');assert.equal(bad.posts,0);
 let state='available';const changed=fixture(t,{availability:()=>({state,reason:'owner-policy-blocked',evidence:'host',observedAt:0}),onKey:()=>{state='blocked';}});
 assert.equal((await changed.worker.dispatch(changed.attempt())).state,'not-started');assert.equal(changed.posts,0);
 assert.equal(changed.budget.resources().pendingRequests,0);
});
test('successful content with unavailable billing receipt stays unconfirmed and retains provider evidence',async t=>{
 const f=fixture(t,{receiptFails:true});assert.equal((await f.worker.dispatch(f.attempt())).state,'unconfirmed');
 assert.equal(f.budget.resources().pendingRequests,1);assert.match(f.authority.providerResponse('or-one'),/candidate/);
});
test('known cost is settled even when returned model identity is wrong; output is not accepted',async t=>{
 const f=fixture(t,{raw:raw('wrong/model')});const r=await f.worker.dispatch(f.attempt());
 assert.equal(r.state,'unconfirmed');assert.equal(r.response,undefined);assert.equal(f.budget.resources().spentUsd,.001);
 assert.equal(f.budget.resources().pendingRequests,0);
});
test('missing opening, insufficient budget/key allowance/account balance and malformed credits cause zero POSTs',async t=>{
 for(const settings of [{noOpening:true},{opening:49_999_000},{remaining:.0001},
  {credits:{total_credits:1,total_usage:1}},{credits:{total_credits:1}}]){
  const f=fixture(t,settings);assert.equal((await f.worker.dispatch(f.attempt())).state,'not-started');assert.equal(f.posts,0);
  assert.equal(f.budget.resources().pendingRequests,0);
 }
});
test('free route uses free daily accounting, no fallback and exact zero-price admission',async t=>{
 const f=fixture(t,{free:true});assert.equal((await f.worker.dispatch(f.attempt())).state,'completed');
 assert.equal(Object.hasOwn(f.calls.find(c=>c.body).body.provider,'data_collection'),false,'Free requests inherit account exclusions without explicit allow');
 assert.equal(f.quota.count('2026-10-08'),1);assert.equal(f.budget.resources().spentUsd,0);
 assert.equal(f.calls.some(c=>c.url.endsWith('/credits')),false);
 const blocked=fixture(t,{free:true,freeRemaining:0});assert.equal((await blocked.worker.dispatch(blocked.attempt())).state,'not-started');
 assert.equal(blocked.posts,0);assert.equal(blocked.budget.resources().pendingRequests,0);
 const priced=fixture(t,{free:true,endpoint:{pricing:{prompt:'0.000001',completion:'0'}}});
 assert.equal((await priced.worker.dispatch(priced.attempt())).state,'not-started');assert.equal(priced.posts,0);
});
test('pinned free route can run without credits-only assertion, while paid billing still requires it',async t=>{
 const free=fixture(t,{free:true,creditsOnly:false,maxRequest:0});
 assert.equal((await free.worker.dispatch(free.attempt())).state,'completed');assert.equal(free.posts,1);
 const paid=fixture(t,{creditsOnly:false});
 assert.equal((await paid.worker.dispatch(paid.attempt())).state,'not-started');assert.equal(paid.posts,0);
});
test('stale metadata, unsupported effort, quote cap and unverified billing scope stop before POST',async t=>{
 for(const settings of [{endpoint:{observedAt:0}},{effort:'high'},{maxRequest:100},{creditsOnly:false}]){
  const f=fixture(t,settings);assert.equal((await f.worker.dispatch(f.attempt())).state,'not-started');assert.equal(f.posts,0);
 }
});
test('cancelling an active POST preserves the unknown monetary hold',async t=>{
 const f=fixture(t,{holdPost:true});assert.equal(f.worker.launch(f.attempt()).state,'running');await f.started;
 assert.equal(f.budget.resources().pendingUsd,.006);const result=await f.worker.cancel('or-one',{workId:'work',revision:1});
 assert.equal(result.state,'unconfirmed');assert.equal(f.budget.resources().pendingUsd,.006);assert.equal(f.posts,1);
});
test('work correction during preflight prevents POST and never releases another request hold',async t=>{
 const f=fixture(t,{onKey:({authority})=>authority.amend('work',1)});
 await assert.rejects(f.worker.dispatch(f.attempt()),/current|stale|revision/);assert.equal(f.posts,0);
 assert.equal(f.budget.resources().pendingRequests,0);
});

test('expired grant or withdrawn egress approval during preflight releases only a proven unsent monetary hold',async t=>{
 const expired=fixture(t,{onKey:({setTime})=>setTime(Date.parse('2026-10-08T10:02:00Z'))});
 assert.equal((await expired.worker.dispatch(expired.attempt())).state,'not-started');assert.equal(expired.posts,0);
 assert.equal(expired.budget.resources().pendingRequests,0);
 let allowed=true;const revoked=fixture(t,{approve:()=>allowed,onKey:()=>{allowed=false;}});
 assert.equal((await revoked.worker.dispatch(revoked.attempt())).state,'not-started');assert.equal(revoked.posts,0);
 assert.equal(revoked.budget.resources().pendingRequests,0);
});

test('cancellation bounds noncooperative endpoint preflight without contacting account or creating holds',async t=>{
 const f=fixture(t);f.options.observeEndpoint=async()=>new Promise(()=>{});
 f.worker.launch(f.attempt());const r=await f.worker.cancel('or-one',{workId:'work',revision:1});
 assert.equal(r.state,'not-started');assert.equal(f.credentials,0);assert.equal(f.posts,0);
 assert.equal(f.budget.resources().pendingRequests,0);
});

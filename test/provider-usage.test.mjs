import test from 'node:test';import assert from 'node:assert/strict';
import {readOpenRouterUsage,readPiOpenAIUsage,readAnthropicUsage,readClaudeCliUsage,combineAnthropicUsage,summarizeAgyUsage,readAgyUsage,providerUsageView,agyGeminiWindows,agyThirdPartyWindows,agyThirdPartyObservation} from '../src/usage/provider-usage.mjs';
const now=()=>1792419000000,expiry=new Date(now()+3600000).toISOString(),secret='sk-ant-oat-private-canary';
const response=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
const agy=()=>({status:'SUCCESS',num_turns:0,usage:{input_tokens:0,output_tokens:0,thinking_tokens:0,cache_read_tokens:0,total_tokens:0},
 command:{name:'usage',data:{groups:[{name:'Google models',buckets:[
  {id:'shared-week',name:'Weekly',window:'weekly',remaining_fraction:0.8,reset_time:expiry},
  {id:'shared-5h',name:'Five hour',window:'5h',remaining_fraction:1,disabled:true}]}]}}});

test('native Claude quota uses CLI get_usage, checks zero inference and never substitutes Pi capacity',async()=>{
 let calls=0;const payload={session:{total_cost_usd:0,total_api_duration_ms:0,model_usage:{}},subscription_type:'pro',
  rate_limits_available:true,behaviors:null,rate_limits:{five_hour:{utilization:82,resets_at:expiry},
   model_scoped:[{display_name:'Fable',utilization:null,resets_at:null}]}};
 const native={executable:'C:/native/claude.exe',prefixArgs:[],now,queryUsage:async options=>{
  calls++;assert.equal(options.executable,'C:/native/claude.exe');return {...payload,email:secret};}};
 const r=await readClaudeCliUsage(native);assert.equal(calls,1);assert.equal(r.windows[0].usedPercent,82);
 assert.equal(r.windows[1].remainingPercent,null);assert.equal(r.windows[1].label,'Fable');assert.equal(r.inferenceCalls,0);
 assert.match(r.source,/native-claude-cli/);assert.equal(JSON.stringify(r).includes(secret),false);
 for(const patch of [{rate_limits_available:false},{subscription_type:null},{session:{...payload.session,total_api_duration_ms:1}},
  {session:{...payload.session,model_usage:{unexpected:{}}}},{behaviors:{}},{rate_limits:{}}]){
  const failed=await readClaudeCliUsage({...native,queryUsage:async()=>({...payload,...patch})});assert.equal(failed.state,'unavailable');
 }
 const combined=combineAnthropicUsage([{id:'pi',observation:{...r,windows:[{id:'five_hour',usedPercent:1}]}},{id:'native',observation:r}]);
 assert.deepEqual(combined.windows.slice(0,2).map(w=>[w.id,w.usedPercent]),[['pi:five_hour',1],['native:five_hour',82]]);
 assert.equal(combineAnthropicUsage([{id:'pi',observation:r},{id:'native',observation:{...r,state:'unavailable'}}]).state,'unavailable');
});

test('Anthropic uses one pinned quota GET with the selected OAuth, never follows redirects or exposes raw data',async()=>{
 let reads=0,auth=0;
 const r=await readAnthropicUsage({now,authorize:async()=>{auth++;return {apiKey:secret};},fetchImpl:async(url,options)=>{
  reads++;assert.equal(url,'https://api.anthropic.com/api/oauth/usage');assert.equal(options.method,'GET');
  assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer '+secret);
  return response({email:'PRIVATE-CANARY',extra_usage:{is_enabled:true,used_credits:9},five_hour:{utilization:100,resets_at:expiry},
    seven_day:{utilization:15,resets_at:null},seven_day_sonnet:null});
 }});
 assert.equal(auth,1);assert.equal(reads,1);assert.equal(r.state,'observed');assert.equal(r.inferenceCalls,0);
 assert.equal(r.windows[0].remainingPercent,0);assert.equal(r.windows[0].resetsAt,expiry);
 assert.equal(r.windows[1].usedPercent,15);assert.equal(r.windows[1].resetsAt,null);assert.equal(r.admission,'observation-only');
 for(const value of [secret,'PRIVATE-CANARY','extra_usage','used_credits'])assert.ok(!JSON.stringify(r).includes(value));
});
test('bad auth, cancellation, HTTP errors and malformed/oversize quota responses never retry or turn into free capacity',async()=>{
 let reads=0;
 for(const options of [{authorize:async()=>({apiKey:'sk-ant-api-not-oauth'})},{signal:AbortSignal.abort()},
  {authorize:async()=>{throw Error(secret);}}]){
  const r=await readAnthropicUsage({now,authorize:async()=>({apiKey:secret}),fetchImpl:async()=>{reads++;throw Error();},...options});
  assert.equal(r.state,'unavailable');assert.equal(r.authenticatedGetAttempts,0);assert.ok(!JSON.stringify(r).includes(secret));
 }
 assert.equal(reads,0);
 for(const fetchImpl of [async()=>new Response(secret,{status:429}),async()=>new Response(secret,{status:302,headers:{location:'https://evil.invalid'}}),
  async()=>response({five_hour:{utilization:-1,resets_at:'bad'}}),async()=>response({secret:secret.repeat(5000)}),async()=>response([])]){
  let calls=0;const r=await readAnthropicUsage({now,authorize:async()=>({apiKey:secret}),fetchImpl:async(...args)=>{calls++;return fetchImpl(...args);}});
  assert.equal(calls,1);assert.ok(!JSON.stringify(r).includes(secret));
  if(r.state==='observed'){assert.equal(r.windows[0].remainingPercent,null);assert.equal(r.windows[0].resetsAt,null);}
  else assert.deepEqual(r.windows,[]);
 }
});
test('Pi OpenAI usage binds to its own credential and keeps actual period/reset without assuming five hours',async()=>{
 const token=`fake.${Buffer.from(JSON.stringify({exp:(now()+120000)/1000,'https://api.openai.com/auth':{chatgpt_account_id:'private-account'}})).toString('base64url')}.fake`;
 let cli=0,gets=0;
 const r=await readPiOpenAIUsage({piCli:'C:/test/pi.js',now,execute:async args=>{cli++;
  assert.deepEqual(args,['auth','check','--provider','openai-codex','--json','--credentials','--no-refresh']);
  return {stdout:JSON.stringify({status:'ready',provider:'openai-codex',authType:'oauth',credentials:token})};
 },fetchImpl:async()=>{gets++;return response({account_id:'private-account',plan_type:'prolite',rate_limit:{allowed:true,limit_reached:false,
  primary_window:{used_percent:25,limit_window_seconds:604800,reset_at:(now()+3600000)/1000}},credits:{has_credits:false,balance:'0'}});}});
 assert.equal(cli,1);assert.equal(gets,1);assert.equal(r.accountMatches,true);assert.equal(r.windows[0].durationSeconds,604800);
 assert.equal(r.windows[0].remainingPercent,75);assert.equal(r.windows[0].resetsAt,expiry);
 assert.ok(!JSON.stringify(r).includes(token));assert.ok(!JSON.stringify(r).includes('private-account'));
});
test('OpenAI account mismatch and missing credentials stay unavailable without falling back to another login',async()=>{
 let cli=0;
 const r=await readPiOpenAIUsage({piCli:'C:/test/pi.js',now,execute:async()=>{cli++;throw Error(secret);}});
 assert.equal(cli,1);assert.equal(r.state,'unavailable');assert.equal(r.authenticatedGetAttempts,0);assert.ok(!JSON.stringify(r).includes(secret));
 const token=`fake.${Buffer.from(JSON.stringify({exp:(now()+120000)/1000,'https://api.openai.com/auth':{chatgpt_account_id:'one'}})).toString('base64url')}.fake`;
 let gets=0;
 const mismatch=await readPiOpenAIUsage({piCli:'C:/test/pi.js',now,
  execute:async()=>({stdout:JSON.stringify({status:'ready',provider:'openai-codex',authType:'oauth',credentials:token})}),
  fetchImpl:async()=>{gets++;return response({account_id:'another',rate_limit:{primary_window:{used_percent:1}}});}});
 assert.equal(gets,1);assert.equal(mismatch.state,'unavailable');assert.deepEqual(mismatch.windows,[]);
 assert.ok(!JSON.stringify(mismatch).includes('another'));
});
test('agy uses structured shared bucket identities; disabled buckets cannot look like 100 percent usable quota',()=>{
 const rows=summarizeAgyUsage(agy());assert.equal(rows[0].id,'shared-week');assert.equal(rows[0].group,'Google models');
 assert.equal(rows[0].remainingPercent,80);assert.equal(rows[0].usedPercent,20);
 assert.equal(rows[1].disabled,true);assert.equal(rows[1].remainingPercent,null);assert.equal(rows[1].usedPercent,null);
 for(const fraction of [undefined,null,'1',-1,2]){
  const p=agy();p.command.data.groups[0].buckets[0].remaining_fraction=fraction;
  assert.equal(summarizeAgyUsage(p)[0].remainingPercent,null);
 }
 const duplicate=agy();duplicate.command.data.groups[0].buckets[1].id='shared-week';assert.throws(()=>summarizeAgyUsage(duplicate),/schema/);
});
test('agy invokes only the quota slash command; nonzero/unknown inference output is not accepted as a zero-token observation',async()=>{
 let calls=0;
 const opts={executable:'C:/test/agy.exe',cwd:'C:/test',now};
 const r=await readAgyUsage({...opts,execute:async args=>{calls++;
  assert.deepEqual(args,['-p','/usage','--output-format','json','--print-timeout','30s']);return {stdout:JSON.stringify(agy())};}});
 assert.equal(calls,1);assert.equal(r.state,'observed');assert.equal(r.inferenceCalls,0);
 for(const edit of [p=>p.usage.total_tokens=1,p=>delete p.usage,p=>p.command.name='unknown',p=>p.num_turns=1]){
  const p=agy();edit(p);const bad=await readAgyUsage({...opts,execute:async()=>({stdout:JSON.stringify(p)})});
  assert.equal(bad.state,'unavailable');assert.equal(bad.inferenceCalls,null);assert.deepEqual(bad.windows,[]);
 }
 const aborted=await readAgyUsage({...opts,signal:AbortSignal.abort(),execute:()=>assert.fail('no process')});
 assert.equal(aborted.cliInvocations,0);assert.equal(aborted.inferenceCalls,0);
});
test('agy two-pool split: Gemini models gate on the Gemini Models windows; the 3p pool is its own observation (owner 2026-12-12)',()=>{
 const twoPool={status:'SUCCESS',num_turns:0,usage:{input_tokens:0,output_tokens:0,thinking_tokens:0,cache_read_tokens:0,total_tokens:0},
  command:{name:'usage',data:{groups:[
   {name:'Gemini Models',buckets:[{id:'gemini-weekly',name:'Weekly',window:'weekly',remaining_fraction:0.4,reset_time:expiry},
    {id:'gemini-5h',name:'Five hour',window:'5h',remaining_fraction:0.9,reset_time:expiry}]},
   {name:'Claude and GPT models',buckets:[{id:'3p-weekly',name:'Weekly',window:'weekly',remaining_fraction:0,reset_time:expiry},
    {id:'3p-5h',name:'Five hour',window:'5h',disabled:true,remaining_fraction:1}]}]}}};
 let observed;
 const r=readAgyUsage({executable:'C:/test/agy.exe',cwd:'C:/test',now,execute:async()=>({stdout:JSON.stringify(twoPool)})}).then(x=>{observed=x;});
 return r.then(()=>{
  assert.equal(observed.state,'observed');assert.equal(observed.windows.length,4);
  const gemini=agyGeminiWindows(observed.windows);assert.deepEqual(gemini.map(w=>w.id),['gemini-weekly','gemini-5h']);
  const third=agyThirdPartyWindows(observed.windows);assert.deepEqual(third.map(w=>w.id),['3p-weekly','3p-5h']);
  const split=agyThirdPartyObservation(observed,now);assert.equal(split.route,'agy');assert.equal(split.state,'observed');
  assert.deepEqual(split.windows.map(w=>w.id),['3p-weekly','3p-5h']);
  const unavailable={schema:'mira-provider-usage-v1',route:'agy',state:'unavailable',windows:[],inferenceCalls:null};
  assert.equal(agyThirdPartyObservation(unavailable,now).state,'unavailable');
  assert.equal(agyThirdPartyObservation(undefined,now).state,'unavailable');
 });
});
test('quota observations age and survive resets as observations, never new execution permission',()=>{
 const observation={schema:'mira-provider-usage-v1',state:'observed',observedAt:new Date(now()).toISOString(),windows:[{remainingPercent:0,resetsAt:new Date(now()+1000).toISOString()}]};
 assert.equal(providerUsageView(observation,{now:now()+500,maxAgeMs:1000}).stale,false);
 const later=providerUsageView(observation,{now:now()+2000,maxAgeMs:1000});assert.equal(later.stale,true);
 assert.equal(later.windows[0].remainingPercent,0);assert.equal(later.admission,'observation-only');
 assert.equal(providerUsageView(observation,{now:now()-1}).stale,true);
 assert.equal(providerUsageView({state:'unavailable'},{now:now()}).stale,true);
});


test('OpenRouter observation uses read-only same-key telemetry, preserves null and excludes secrets',async()=>{
 let gets=0;const observed=await readOpenRouterUsage({now,authorize:async()=>secret,fetchImpl:async(url,o)=>{
  gets++;assert.equal(url,'https://openrouter.ai/api/v1/key');assert.equal(o.method,'GET');assert.equal(o.redirect,'error');
  return response({data:{limit_remaining:null,usage:3,usage_daily:0,is_free_tier:true,label:secret}});
 }});
 assert.equal(gets,1);assert.equal(observed.state,'observed');assert.equal(observed.credits.keyLimitRemainingUsd,null);
 assert.equal(observed.credits.usageDailyUsd,0);assert.equal(JSON.stringify(observed).includes(secret),false);
 const failed=await readOpenRouterUsage({authorize:async()=>{throw Error(secret);}});
 assert.equal(failed.state,'unavailable');assert.equal(JSON.stringify(failed).includes(secret),false);
});

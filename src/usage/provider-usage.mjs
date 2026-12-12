import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isAbsolute} from 'node:path';
import {queryClaudeCliUsage} from './claude-cli-usage.mjs';
import {readCodexSubscriptionStatus} from './codex-subscription-status.mjs';
import {readCodexCliUsage} from './codex-cli-usage.mjs';
import {runPiAuthCheck} from '../runtime/providers/pi-auth-check.mjs';

const percent=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=100?x:null;
const date=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?new Date(x).toISOString():null;
const label=x=>typeof x==='string'&&x.length>0&&x.length<=160&&!/[\u0000-\u001f\u007f]/.test(x)?x:null;
const base=(route,now)=>({schema:'mira-provider-usage-v1',route,attemptedAt:new Date(now()).toISOString(),
  state:'unavailable',windows:[],inferenceCalls:0,admission:'observation-only',accountSettingsModified:false});
const failed=(result,reason)=>({...result,reason});
const snapshot=(result,windows,now)=>({...result,state:'observed',observedAt:new Date(now()).toISOString(),windows});
const window=(id,usedPercent,resetsAt,extra={})=>({id,usedPercent,
  remainingPercent:usedPercent===null?null:100-usedPercent,resetsAt,...extra});

async function jsonBody(response){
  if(!response.ok||!response.headers.get('content-type')?.includes('application/json')){
    await response.body?.cancel();throw Error('usage-response-unavailable');
  }
  const reader=response.body?.getReader();if(!reader)throw Error('usage-response-unavailable');
  let size=0;const chunks=[];
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
    if(size>65536)throw Error('usage-response-oversize');chunks.push(Buffer.from(value));}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }finally{await reader.cancel().catch(()=>{});}
}

/** Observe the exact Pi OpenAI credential, not the desktop app's possibly different account.
 * Auth stdout stays in memory. No refresh, inference, credit redemption or retry. */
export async function readPiOpenAIUsage({piCli,codexUsageCli,readCodexUsage=readCodexCliUsage,execute,fetchImpl,now=Date.now,signal}={}){
  const result={...base('pi-openai',now),source:'same-pi-oauth-credential',authenticatedGetAttempts:0};
  try{
    if(!isAbsolute(piCli??'')||signal?.aborted)throw Error();
    const auth=await runPiAuthCheck(piCli,'openai-codex',{signal,execute});
    if(auth.authType!=='oauth')throw Error();
    const claims=JSON.parse(Buffer.from(auth.credentials.split('.')[1]??'','base64url').toString('utf8'));
    // Explicit host-selected observation source, bound to the Pi account. This
    // changes neither inference credentials nor account/permission selection.
    if(codexUsageCli!==undefined)return await readCodexUsage({executable:codexUsageCli,
      expectedAccountId:claims['https://api.openai.com/auth']?.chatgpt_account_id,now,signal});
    const status=await readCodexSubscriptionStatus({agentDir:'quota-memory-only',fetchImpl,now,signal,
      readAuth:async()=>JSON.stringify({'openai-codex':{type:'oauth',access:auth.credentials,expires:claims.exp*1000}})});
    result.authenticatedGetAttempts=status.authenticatedGetAttempts;
    if(!status.available||status.observation.accountMatches===false)throw Error();
    const o=status.observation;
    return {...snapshot(result,['primary','secondary'].flatMap(id=>{
      const w=o[id+'Window'];return w?[window(id,w.usedPercent,w.resetsAt,{durationSeconds:w.durationSeconds})]:[];
    }),now),plan:o.plan,accountMatches:o.accountMatches,ordinaryUsageAllowed:o.ordinaryUsageAllowed,limitReached:o.limitReached};
  }catch{return failed(result,'openai-usage-unavailable');}
}

/** Client endpoint observed in the installed Claude client, not a stable public API.
 * The caller supplies the same Pi OAuth authorization used by the selected route. */
export async function readAnthropicUsage({authorize,fetchImpl=globalThis.fetch,now=Date.now,signal}={}){
  const result={...base('pi-anthropic',now),source:'same-pi-oauth-credential/client-endpoint',authenticatedGetAttempts:0};
  try{
    if(typeof authorize!=='function'||signal?.aborted||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error();
    const {apiKey}=await authorize(signal);signal?.throwIfAborted();
    if(typeof apiKey!=='string'||!apiKey.startsWith('sk-ant-oat')||/[\r\n]/.test(apiKey))throw Error();
    const stop=signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000);
    result.authenticatedGetAttempts=1;
    const response=await fetchImpl('https://api.anthropic.com/api/oauth/usage',{method:'GET',redirect:'error',cache:'no-store',signal:stop,
      headers:{Authorization:'Bearer '+apiKey,'anthropic-beta':'oauth-2025-04-20',Accept:'application/json'}});
    result.httpStatus=response.status;const data=await jsonBody(response);
    if(!data||typeof data!=='object'||Array.isArray(data))throw Error();
    const windows=['five_hour','seven_day','seven_day_opus','seven_day_sonnet'].flatMap(id=>{
      const row=data[id];return row&&typeof row==='object'&&!Array.isArray(row)?[window(id,percent(row.utilization),date(row.resets_at))]:[];
    });
    if(!windows.length)throw Error();
    return snapshot(result,windows,now);
  }catch{return failed(result,'anthropic-usage-unavailable');}
}

/** Observe the effective native CLI login through its own control channel.
 * Never read/refresh credentials ourselves or substitute another account's capacity. */
export async function readClaudeCliUsage({executable,prefixArgs=[],queryUsage=queryClaudeCliUsage,now=Date.now,signal}={}){
  const result={...base('pi-anthropic',now),source:'same-native-claude-cli/get_usage',inferenceCalls:null};
  try{
    const p=await queryUsage({executable,prefixArgs,signal});
    if(p?.session?.total_cost_usd!==0||p.session.total_api_duration_ms!==0||!p.session.model_usage||
      typeof p.session.model_usage!=='object'||Array.isArray(p.session.model_usage)||Object.keys(p.session.model_usage).length||p.behaviors!==null)throw Error();
    result.inferenceCalls=0;
    if(typeof p.subscription_type!=='string'||!p.subscription_type||p.rate_limits_available!==true||!p.rate_limits)throw Error();
    const data=p.rate_limits;
    const windows=['five_hour','seven_day','seven_day_oauth_apps','seven_day_opus','seven_day_sonnet'].flatMap(id=>{
      const row=data[id];return row&&typeof row==='object'&&!Array.isArray(row)?[window(id,percent(row.utilization),date(row.resets_at))]:[];
    });
    if(data.model_scoped!==undefined){
      if(!Array.isArray(data.model_scoped)||data.model_scoped.length>64)throw Error();
      for(const [i,row]of data.model_scoped.entries()){
        const name=label(row?.display_name);if(!name)throw Error();
        windows.push(window('model-scoped-'+i,percent(row.utilization),date(row.resets_at),{label:name}));
      }
    }
    if(!windows.length)throw Error();
    return snapshot(result,windows,now);
  }catch{return failed(result,'native-claude-usage-unavailable');}
}

/** Reserve every configured Anthropic account; never replace a failed account by another's capacity. */
export function combineAnthropicUsage(rows){
  if(rows.length===1)return rows[0].observation;
  const first=rows[0]?.observation??base('pi-anthropic',Date.now);
  if(!rows.length||rows.some(row=>row.observation.state!=='observed'))return {...first,state:'unavailable',windows:[],reason:'configured-anthropic-account-unavailable'};
  return {...first,source:'all-configured-anthropic-accounts',observedAt:rows.map(row=>row.observation.observedAt).sort()[0],
    windows:rows.flatMap(row=>row.observation.windows.map(w=>({...w,id:row.id+':'+w.id})))};
}

/** Parse provider-supplied group/bucket identities. Never guess pools from model brand.
 * Disabled buckets are not spare capacity; missing/invalid percentages remain unknown. */
export function summarizeAgyUsage(payload){
  if(payload?.status!=='SUCCESS'||payload.command?.name!=='usage'||payload.num_turns!==0||
    !payload.usage||!['input_tokens','output_tokens','thinking_tokens','cache_read_tokens','total_tokens'].every(k=>payload.usage[k]===0))
    throw Error('agy-usage-command-unverified');
  const groups=payload.command.data?.groups;
  if(!Array.isArray(groups)||!groups.length||groups.length>64)throw Error('agy-usage-schema');
  const windows=[],ids=new Set();
  for(const group of groups){
    const groupName=label(group?.name);
    if(!groupName||!Array.isArray(group.buckets)||!group.buckets.length||group.buckets.length>64)throw Error('agy-usage-schema');
    for(const bucket of group.buckets){
      const id=label(bucket?.id),name=label(bucket?.name),period=label(bucket?.window);
      if(!id||!name||!period||ids.has(id)||bucket.disabled!==undefined&&typeof bucket.disabled!=='boolean')throw Error('agy-usage-schema');
      ids.add(id);const disabled=bucket.disabled===true;
      const remaining=typeof bucket.remaining_fraction==='number'&&Number.isFinite(bucket.remaining_fraction)&&
        bucket.remaining_fraction>=0&&bucket.remaining_fraction<=1?bucket.remaining_fraction*100:null;
      windows.push(window(id,disabled||remaining===null?null:100-remaining,date(bucket.reset_time),{group:groupName,label:name,period,disabled}));
    }
  }
  return windows;
}

/** The Antigravity CLI reports two independent pools in one observation: the Gemini Models group and the
 * "Claude and GPT models" group. Third-party buckets carry a '3p-' id prefix; everything else belongs to the
 * Gemini pool that gates gemini-* models. Splitting here keeps a spent 3p weekly window from blocking Gemini.
 * Owner 2026-12-12: 「你用到的是他們gpt那格的額度 他有兩個」. */
export const AGY_THIRD_PARTY_WINDOW=/^3p(?:-|$)/;
export function agyThirdPartyWindows(windows){return windows.filter(w=>AGY_THIRD_PARTY_WINDOW.test(w.id));}
export function agyGeminiWindows(windows){return windows.filter(w=>!AGY_THIRD_PARTY_WINDOW.test(w.id));}
/** Second observation for the 'agyThirdParty' route, sharing the 'agy' observation identity (route id 'agy'). */
export function agyThirdPartyObservation(agy,now=Date.now){
  if(!agy||agy.state!=='observed')return {schema:'mira-provider-usage-v1',route:'agy',state:'unavailable',windows:[],
    attemptedAt:new Date(now()).toISOString(),inferenceCalls:0,admission:'observation-only'};
  return {...agy,windows:agyThirdPartyWindows(agy.windows)};
}

/** Fixed local slash command only. No prompts, tools, model selection, recursive delegation or paid fallback. */
export async function readAgyUsage({executable,cwd,execute=async(args,signal)=>promisify(execFile)(executable,args,
  {cwd,windowsHide:true,timeout:35000,maxBuffer:262144,signal}),now=Date.now,signal}={}){
  const result={...base('agy',now),source:'documented-cli-usage/structured-groups',cliInvocations:0};
  try{
    if(!isAbsolute(executable??'')||!isAbsolute(cwd??'')||signal?.aborted)throw Error();
    result.cliInvocations=1;result.inferenceCalls=null;
    const {stdout}=await execute(['-p','/usage','--output-format','json','--print-timeout','30s'],signal);
    signal?.throwIfAborted();const payload=JSON.parse(stdout),windows=summarizeAgyUsage(payload);
    result.inferenceCalls=0;return snapshot(result,windows,now);
  }catch{return failed(result,'agy-usage-unavailable');}
}

/** Missing observations cannot imply capacity. Reset timestamps do not prove a pool recovered. */
export function providerUsageView(observation,{now=Date.now(),maxAgeMs=60000}={}){
  if(!Number.isSafeInteger(maxAgeMs)||maxAgeMs<1)throw Error('invalid-usage-observation-age');
  const at=Date.parse(observation?.observedAt),ageMs=Number.isFinite(at)&&now>=at?now-at:null;
  return {...observation,ageMs,stale:ageMs===null||ageMs>maxAgeMs,admission:'observation-only'};
}

/** Read-only key telemetry, never an account balance or permission to spend.
 * Contract: https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key */
export async function readOpenRouterUsage({authorize,fetchImpl=globalThis.fetch,now=Date.now,signal}={}){
  const result={...base('openrouter',now),source:'same-openrouter-key/api-v1-key'};
  try{
    if(typeof authorize!=='function'||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error();
    const apiKey=await authorize(signal);signal?.throwIfAborted();
    if(typeof apiKey!=='string'||!apiKey.trim()||/[\r\n]/.test(apiKey))throw Error();
    const stop=signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000);
    const response=await fetchImpl('https://openrouter.ai/api/v1/key',{method:'GET',redirect:'error',cache:'no-store',signal:stop,
      headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'}});
    const {data}=await jsonBody(response);if(!data||typeof data!=='object'||Array.isArray(data))throw Error();
    const number=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
    return {...snapshot(result,[],now),credits:{keyLimitRemainingUsd:number(data.limit_remaining),keyLimitUsd:number(data.limit),
      keyLimitReset:typeof data.limit_reset==='string'?data.limit_reset.slice(0,20):null,usageUsd:number(data.usage),usageMonthlyUsd:number(data.usage_monthly),
      usageDailyUsd:number(data.usage_daily),isFreeTier:typeof data.is_free_tier==='boolean'?data.is_free_tier:null}};
  }catch{return failed(result,'openrouter-usage-unavailable');}
}

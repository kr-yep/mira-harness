import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,renameSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,dirname} from 'node:path';
import {createModels,createProvider,type Model,type Api,type Context,type AssistantMessage} from '@earendil-works/pi-ai';
import {openrouterProvider} from '@earendil-works/pi-ai/providers/openrouter';
import {openAICompletionsApi} from '@earendil-works/pi-ai/api/openai-completions.lazy';
import {anthropicMessagesApi} from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import {readPiOpenRouterCredential} from './pi-openrouter-auth.ts';
import {OpenRouterBudget,utcBudgetPeriod} from '../usage/openrouter-budget.ts';
import type {MainAuth} from '../main/main-journal.ts';

/**
 * Main on OpenRouter (owner 2026-12-07: 「現在接」). Paid per call, so every send first reserves its worst-case cost in the
 * monthly ledger (owner cap, default USD 50) and is refused, unsent, when the month has no room; the reservation is then
 * settled with the cost OpenRouter reports. A call whose outcome is unknown keeps its reservation. Never a fallback: only an
 * explicit owner choice puts Main here.
 * Model list: the installed pi-ai catalog plus Pi's own model store (~/.pi/agent/models-store.json, refreshed by Pi), so new
 * OpenRouter models appear when Pi learns them.
 */
const PI_STORE=join(homedir(),'.pi','agent','models-store.json');
const OUTPUT_FALLBACK=65536;
const MARGIN=1.25;

export function openrouterModels(storePath:string|null=PI_STORE):Model<Api>[]{
  const byId=new Map<string,Model<Api>>();
  const chat=(m:Model<Api>)=>(m as {type?:string}).type!=='image'&&(m as {type?:string}).type!=='classifier'&&!m.id.endsWith(':batch');
  const base=createModels();base.setProvider(openrouterProvider());
  for(const m of base.getModels('openrouter'))if(chat(m))byId.set(m.id,m);
  try{
    const store=storePath===null?undefined:JSON.parse(readFileSync(storePath,'utf8'))?.openrouter?.models;
    if(Array.isArray(store))for(const m of store)if(m&&typeof m.id==='string'&&m.provider==='openrouter'&&
      ['openai-completions','anthropic-messages'].includes(m.api)&&m.cost&&chat(m))byId.set(m.id,m as Model<Api>);
  }catch{/* no store: the package list stands */}
  return [...byId.values()];
}

/** Ids whose OpenRouter endpoint accepts tools (Main cannot work without them), from the public model list (no key),
 * cached in the state folder; a cached list is used at once and refreshed in the background after 6 hours. Null when
 * the list was never read. */
export async function openrouterToolModels(cacheFile:string,fetchImpl:typeof fetch=fetch,now=Date.now):Promise<Set<string>|null>{
  let cached:{at:number;ids:string[]}|null=null;
  try{cached=JSON.parse(readFileSync(cacheFile,'utf8'));}catch{/* first read */}
  const load=async()=>{
    const response=await fetchImpl('https://openrouter.ai/api/v1/models',{redirect:'error',signal:AbortSignal.timeout(15000)});
    const data=(await response.json())?.data;if(!response.ok||!Array.isArray(data))throw Error('openrouter-model-list-unavailable');
    const ids=data.filter(e=>typeof e?.id==='string'&&Array.isArray(e.supported_parameters)&&e.supported_parameters.includes('tools')).map(e=>e.id as string);
    const tmp=`${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
    try{mkdirSync(dirname(cacheFile),{recursive:true});writeFileSync(tmp,JSON.stringify({at:now(),ids}));renameSync(tmp,cacheFile);}
    catch{try{unlinkSync(tmp);}catch{/* optional */}}
    return ids;
  };
  if(cached?.ids?.length){
    if(now()-cached.at>6*3600_000)void load().catch(()=>{});
    return new Set(cached.ids);
  }
  try{return new Set(await load());}catch{return null;}
}

/** Output tokens a Main send may produce: the model's own limit (optionally clamped by maxOutputTokens), sent as maxTokens so the reservation is a real bound. */
export function sendMaxTokens(model:Model<Api>,maxOutputTokens?:number):number{
  const base=model.maxTokens>0?model.maxTokens:OUTPUT_FALLBACK;
  return typeof maxOutputTokens==='number'&&Number.isSafeInteger(maxOutputTokens)&&maxOutputTokens>0?Math.min(base,maxOutputTokens):base;
}

/** Worst case for one send: every byte of the request as one input token (a token never covers less than a byte) plus
 * the full output the send allows (sendMaxTokens), at catalogue prices, with a margin for price changes. Tiered prices
 * above a context size are not modelled; the margin is the only cover for them. The real charge is settled afterwards. */
export function worstCaseMicros(model:Model<Api>,context:Context,maxOutputTokens?:number):number{
  const inputTokens=Buffer.byteLength(JSON.stringify(context));
  const usd=(inputTokens*(model.cost?.input??0)+sendMaxTokens(model,maxOutputTokens)*(model.cost?.output??0))/1_000_000;
  return Math.max(1,Math.ceil(usd*MARGIN*1_000_000));
}

/** When a paid child's context is big enough to compact before its next round, priced by the model's own rates.
 * Signal: what one call costs to resend the context (cache-read rate when the model lists one, else input rate),
 * against the turn allowance: once a single call's resend costs a twentieth of the allowance, the context is compacted.
 * Floor 64k tokens (compaction keeps about 20k plus a summary; below that the summary costs more than it saves).
 * Ceiling: Pi's own trigger (window less 16384), which still runs by itself. Undefined when the price never reaches it. */
export function compactionTokens(model:Pick<Model<Api>,'cost'|'contextWindow'>,allowanceUsd:number):number|undefined{
  const perToken=((model.cost?.cacheRead??0)>0?model.cost.cacheRead:model.cost?.input??0)/1_000_000;
  const ceiling=(model.contextWindow??0)-16384;
  if(!(perToken>0)||!(allowanceUsd>0)||ceiling<=COMPACT_FLOOR)return undefined;
  // A price tier above some input size makes every later call dearer: compact before crossing it.
  const tiers=((model.cost as {tiers?:{inputTokensAbove?:number}[]}|undefined)?.tiers??[]).map(t=>t.inputTokensAbove)
    .filter((n):n is number=>typeof n==='number'&&n>COMPACT_FLOOR);
  const tokens=Math.min(Math.max(COMPACT_FLOOR,Math.floor(allowanceUsd/COMPACT_SHARE/perToken)),...tiers);
  return tokens<ceiling?tokens:undefined;
}
const COMPACT_FLOOR=64_000,COMPACT_SHARE=20;

type KeyReader=(apiKey:string,signal?:AbortSignal)=>Promise<{usageMonthlyUsd:number}>;
async function readKeyUsage(apiKey:string,signal?:AbortSignal){
  const response=await fetch('https://openrouter.ai/api/v1/key',{headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'},
    redirect:'error',cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});
  const data=(await response.json())?.data;
  const v=data?.usage_monthly;
  if(!response.ok||typeof v!=='number'||!Number.isFinite(v)||v<0)throw Error('openrouter-key-usage-unavailable');
  return {usageMonthlyUsd:v};
}

/** Paid OpenRouter spending for one task of the monthly ledger ('main' for Main's sends, 'agents' for child agents).
 * admit() reserves a worst case before anything is sent and is refused, unsent, when the month has no room. settle()
 * runs once the send has ended and always errs high: OpenRouter's own billed total when it reported one, otherwise the
 * whole hold, or more when more was already reported. Nothing stays pending except sends still running, so several
 * conversations sharing the ledger never act on each other's holds. */
export function createOpenRouterSpend(o:{piCli:string;budget:OpenRouterBudget|(()=>OpenRouterBudget);task:string;
  credential?:(signal?:AbortSignal)=>Promise<string>;keyUsage?:KeyReader;now?:()=>number}){
  const now=o.now??Date.now,task=o.task;
  const budget=typeof o.budget==='function'?o.budget:(()=>o.budget as OpenRouterBudget);
  const credential=o.credential??(signal=>readPiOpenRouterCredential(o.piCli,signal));
  const keyUsage=o.keyUsage??readKeyUsage;
  const held=new Map<string,number>();
  let opening:Promise<void>|undefined;
  /** A new UTC month opens from this key's own month-to-date spend, as OpenRouter reports it; concurrent callers share one open. */
  const ensureOpen=async(apiKey:string,signal?:AbortSignal)=>{
    if(budget().resources().state!=='opening-required')return;
    if(!opening){
      opening=(async()=>{
        if(budget().resources().state!=='opening-required')return;
        const {usageMonthlyUsd}=await keyUsage(apiKey,signal);
        if(budget().resources().state!=='opening-required')return;
        budget().confirmOpening({period:utcBudgetPeriod(now()),scope:'account',openingSpentMicros:Math.ceil(usageMonthlyUsd*1_000_000),
          evidence:'openrouter-key-usage-monthly@'+new Date(now()).toISOString()});
      })().finally(()=>{opening=undefined;});
    }
    await opening;
  };
  return {
    async admit(id:string,maxCostMicros:number,signal?:AbortSignal):Promise<{apiKey:string}>{
      const apiKey=await credential(signal);
      await ensureOpen(apiKey,signal);
      const r=budget().reserve({id,task,maxCostMicros});
      if(!r.granted)throw Error('quota-openrouter-budget:'+r.reason);
      held.set(id,maxCostMicros);
      return {apiKey};
    },
    /** costUsd: OpenRouter's own billed total of a send that ended normally. atLeastUsd: billed spend already reported
     * by a send whose end is unclear (stopped, cut at its allowance, network error). Never throws: bookkeeping must not
     * lose a paid result. */
    settle(id:string,outcome:{sent:false}|{sent:true;costUsd?:number;atLeastUsd?:number}){
      const hold=held.get(id);held.delete(id);
      const micros=(usd:unknown)=>typeof usd==='number'&&Number.isFinite(usd)&&usd>=0?Math.ceil(usd*1_000_000):undefined;
      try{
        if(!outcome.sent){budget().settle(id,{actualCostMicros:0,evidence:'not-sent'});return;}
        const billed=micros(outcome.costUsd);
        if(billed!==undefined){budget().settle(id,{actualCostMicros:billed,evidence:'openrouter-usage-cost'});return;}
        // Unknown charge: the whole hold, or the spend already reported when that is larger.
        if(hold===undefined)return; // not reserved by this controller: the hold stays as it is
        budget().settle(id,{actualCostMicros:Math.max(hold,micros(outcome.atLeastUsd)??0),evidence:'openrouter-unknown-charged-at-hold'});
      }catch{/* the hold stays charged in the ledger, which errs high */}
    }};
}
export type OpenRouterSpend=ReturnType<typeof createOpenRouterSpend>;

/** OpenRouter's billed figure from a pi-ai message usage, or undefined when it is only a catalogue estimate. */
export function reportedCostUsd(usage:unknown):number|undefined{
  const cost=(usage as {cost?:{total?:unknown;totalFromProvider?:unknown}}|undefined)?.cost;
  return cost?.totalFromProvider===true&&typeof cost.total==='number'&&Number.isFinite(cost.total)&&cost.total>=0?cost.total:undefined;
}

export function openrouterMainConnection(o:{piCli:string;budgetPath:string;limitMicros:number;storePath?:string|null;maxOutputTokens?:number;
  credential?:(signal?:AbortSignal)=>Promise<string>;keyUsage?:KeyReader;now?:()=>number}){
  const now=o.now??Date.now;
  const list=openrouterModels(o.storePath===undefined?PI_STORE:o.storePath);
  const base=openrouterProvider();
  const provider=createProvider({id:'openrouter',name:'OpenRouter',baseUrl:'https://openrouter.ai/api/v1',auth:base.auth,models:list,
    api:{'anthropic-messages':anthropicMessagesApi(),'openai-completions':openAICompletionsApi()}} as Parameters<typeof createProvider>[0]);
  const models=createModels();models.setProvider(provider);
  // Opened at the first paid send, so loading or checking a profile never creates or holds the live ledger file.
  let ledger:OpenRouterBudget|undefined;
  const budget=()=>ledger??=new OpenRouterBudget(o.budgetPath,o.limitMicros,now);
  const spend=createOpenRouterSpend({piCli:o.piCli,budget,task:'main',credential:o.credential,keyUsage:o.keyUsage,now});
  const authorize=(async(signal?:AbortSignal,request?:{id:string;model:Model<Api>;context:Context})=>{
    if(!request)throw Error('openrouter-main-needs-request');
    const maxTokens=sendMaxTokens(request.model,o.maxOutputTokens);
    const {apiKey}=await spend.admit(request.id,worstCaseMicros(request.model,request.context,o.maxOutputTokens),signal);
    // The output limit the reservation assumed is sent with the request, so the provider enforces it.
    return {apiKey,maxTokens};
  }) as MainAuth;
  authorize.settle=(id:string,state:string,message?:AssistantMessage)=>{
    // Only a completed send's own billed figure settles it at that figure; anything else is charged at its hold.
    spend.settle(id,state==='not-started'?{sent:false}:{sent:true,costUsd:state==='completed'?reportedCostUsd(message?.usage):undefined});
  };
  return {models,authorize,get budget(){return budget();},close(){ledger?.close();}};
}

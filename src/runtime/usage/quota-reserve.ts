import type {ProviderUsageMonitor,ProviderUsageSnapshot,ProviderUsageAdmissionSnapshot,QuotaRoute} from './provider-usage-monitor.ts';

/** Owner rule (2026-11-07): Mira keeps 20% of every subscription quota window for the owner. A send is refused when
 * any window of its provider is at or above maxUsedPercent, or when that provider's usage cannot be observed freshly.
 * This is a spending boundary: the owner sets the reserve in the host config (quotaReservePercent, owner 2026-12-02);
 * it is never adapted automatically. */
export const DEFAULT_MAX_USED_PERCENT=80;
export const DEFAULT_CONSERVE_BAND_PERCENT=20;
export type QuotaEcoTier='abundant'|'conserve'|'reserved';
export type ReserveDecision={ok:true;route:QuotaRoute;windows:{id:string;usedPercent:number}[]}|{ok:false;route:QuotaRoute;reason:string};

/** Three-tier quota posture:
 * - 'reserved': at or above maxUsedPercent (or unobservable) — hard stop.
 * - 'conserve': within conserveBandPercent of the reserve wall — prefer abundant/local routes for routine work.
 * - 'abundant': ample quota headroom. */
export function quotaEcoTier(decision:ReserveDecision,maxUsedPercent=DEFAULT_MAX_USED_PERCENT,conserveBandPercent=DEFAULT_CONSERVE_BAND_PERCENT):QuotaEcoTier{
  if(!decision.ok||!decision.windows.length)return 'reserved';
  const worstUsed=Math.max(...decision.windows.map(w=>w.usedPercent));
  const conserveAt=Math.max(0,maxUsedPercent-conserveBandPercent);
  return worstUsed>=conserveAt?'conserve':'abundant';
}

export function reserveDecision(snapshot:ProviderUsageAdmissionSnapshot,route:QuotaRoute,maxUsedPercent=DEFAULT_MAX_USED_PERCENT):ReserveDecision{
  if(!Number.isFinite(maxUsedPercent)||maxUsedPercent<=0||maxUsedPercent>100)throw Error('invalid-quota-reserve');
  if(snapshot.clockRegressed)return {ok:false,route,reason:'quota-clock-regressed'};
  const row=snapshot.routes[route];
  if(!row||row.state!=='observed')return {ok:false,route,reason:'quota-'+(row?.state??'unconfigured')};
  if(row.stale)return {ok:false,route,reason:'quota-observation-stale'};
  const windows=row.windows.filter(w=>!w.disabled);
  if(!windows.length)return {ok:false,route,reason:'quota-no-windows'};
  for(const w of windows){
    if(w.usedPercent===null)return {ok:false,route,reason:`quota-window-unknown:${w.id}`};
    if(w.usedPercent>=maxUsedPercent)return {ok:false,route,reason:`quota-reserve-reached:${w.id}:${w.usedPercent}%>=${maxUsedPercent}%`};
  }
  return {ok:true,route,windows:windows.map(w=>({id:w.id,usedPercent:w.usedPercent as number}))};
}

/** Percentage points still usable before the owner's reserve, across all active windows. */
export function quotaHeadroom(snapshot:ProviderUsageAdmissionSnapshot,route:QuotaRoute,maxUsedPercent=DEFAULT_MAX_USED_PERCENT){
  const decision=reserveDecision(snapshot,route,maxUsedPercent);
  return decision.ok?maxUsedPercent-Math.max(...decision.windows.map(w=>w.usedPercent)):
    decision.reason.startsWith('quota-reserve-reached:')?0:undefined;
}

/** Ends a worker pool hold (limits audit 2026-11-23, item 2): true only on a fresh observation that clears the reserve
 * and, when observedAfter is given, was taken after it. A reset timestamp or cache expiry alone is not recovery. */
export function reserveClearSince(snapshot:ProviderUsageAdmissionSnapshot,route:QuotaRoute,observedAfter:number|null,
  maxUsedPercent=DEFAULT_MAX_USED_PERCENT):boolean{
  const row=snapshot.routes[route];
  if(observedAfter!==null){
    const at=row?.state==='observed'&&typeof row.observedAt==='string'?Date.parse(row.observedAt):NaN;
    if(!(at>observedAfter))return false;
  }
  return reserveDecision(snapshot,route,maxUsedPercent).ok;
}

/** What Main sees in read_resources (owner 2026-11-07: run-03 looped on an unread quota shown as unavailable).
 * ok:null only when the dispatch gate will really read usage again before deciding: the row is unread, failed or stale
 * and the monitor may refresh now (or is refreshing). Everything else that is not ok stays ok:false, including a
 * fresh observation without usable windows and a refresh that is rate-limited (with retryInMs). */
export function agentReserveView(decision:ReserveDecision,snapshot:ProviderUsageSnapshot,route:QuotaRoute){
  if(decision.ok)return {ok:true as const,windows:decision.windows};
  const row=snapshot.routes[route];
  const seen=row?.state==='observed'?row:row?.lastKnown;
  const lastSeen=seen?.windows.length?{lastSeen:{ageMs:seen.ageMs,windows:seen.windows.filter(w=>!w.disabled).map(w=>({id:w.id,usedPercent:w.usedPercent}))}}:{};
  const final=/^quota-(reserve-reached|clock-regressed|unconfigured)/.test(decision.reason)||snapshot.state==='storage-unavailable'||
    row?.state==='observed'&&!row.stale;
  if(final)return {ok:false as const,reason:decision.reason,...lastSeen};
  if(snapshot.state!=='refreshing'&&snapshot.refreshAllowedInMs!==0)
    return {ok:false as const,reason:decision.reason,retryInMs:snapshot.refreshAllowedInMs,...lastSeen};
  return {ok:null,reason:decision.reason,atDispatch:'each start reads usage before sending and refuses only if the reserve is then reached',...lastSeen};
}

/** Subscription provider of a model route; undefined means no subscription window applies (local, OpenRouter free). */
export function quotaRouteFor(provider:string):QuotaRoute|undefined{
  if(provider==='openai-codex')return 'openai';
  if(provider==='anthropic'||provider==='claude')return 'claude';
  if(provider==='claude-cli')return 'claudeCli';
  if(provider==='agy-cli')return 'agy';
  if(provider==='agy'||provider==='google-agy')return 'agy';
  return undefined;
}

/** What the owner reads when Main's own send was refused by the reserve (owner 2026-12-02: say it plainly, not "login or connection"). */
export function quotaRefusalText(reason:string,provider:string):string{
  if(reason.startsWith('quota-openrouter-budget:'))return reason.endsWith('billing-discrepancy')
    ?'這輪沒有送出去：OpenRouter 的花費紀錄和帳單對不起來，先停用付費呼叫。你的要求有存好，核對後說「繼續」就好。'
    :'這輪沒有送出去：OpenRouter 這個月的花費上限剩下的額度，不夠這次呼叫最壞情況的費用。你的要求有存好，可以換主模型，或等下個月（或調高上限）再說「繼續」。';
  const route=quotaRouteFor(provider);
  const name=route==='openai'?'OpenAI':route==='agy'||route==='googleAIStudio'?'Gemini':route==='agyThirdParty'?'Antigravity 的 Claude/GPT':route==='claude'||route==='claudeCli'?'Claude':'雲端模型';
  const hit=/^quota-reserve-reached:(.*):([\d.]+)%>=([\d.]+)%$/.exec(reason);
  if(!hit)return `這輪沒有送出去：現在沒辦法確認 ${name} 的額度用量還在保留線內，所以先不送。你的要求有存好，等用量讀得到後說「繼續」就好。`;
  const id=hit[1]??'',window=/five_hour|primary|5h/.test(id)?'5 小時':/seven_day|weekly|secondary|7d/.test(id)?'每週':'';
  const reserve=Number((100-Number(hit[3])).toFixed(1));
  return `這輪沒有送出去：${name} 的${window}訂閱額度已經用了 ${hit[2]}%，碰到保留給你的 ${reserve}%，所以先停下。你的要求有存好，等額度恢復後說「繼續」就好。可在網頁「設定」滑桿或主機設定的 quotaReservePercent 調整。`;
}

export class QuotaReserveGate {
  private _maxUsedPercent:number;private monitor:ProviderUsageMonitor;
  constructor(monitor:ProviderUsageMonitor,maxUsedPercent=DEFAULT_MAX_USED_PERCENT){
    this.monitor=monitor;this._maxUsedPercent=DEFAULT_MAX_USED_PERCENT;
    this.setMaxUsedPercent(maxUsedPercent);
  }
  get maxUsedPercent():number{return this._maxUsedPercent;}
  setMaxUsedPercent(maxUsedPercent:number):void{
    reserveDecision({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:0,clockRegressed:false,maxAgeMs:1,
      refreshAllowedInMs:0,routes:{} as ProviderUsageSnapshot['routes']},'openai',maxUsedPercent);
    this._maxUsedPercent=maxUsedPercent;
  }
  /** Synchronous backstop at reservation time: needs an already fresh observation. */
  assertCached(route:QuotaRoute|undefined){
    if(!route)return;const d=reserveDecision(this.monitor.viewForAdmission(route),route,this.maxUsedPercent);
    if(!d.ok)throw Error(d.reason);
  }
  /** Before a send: refresh once when the observation is missing or stale, then decide. Reading usage is not inference. */
  async assert(route:QuotaRoute|undefined):Promise<ReserveDecision|undefined>{
    if(!route)return undefined;
    let d=reserveDecision(this.monitor.viewForAdmission(route),route,this.maxUsedPercent);
    if(!d.ok&&!d.reason.startsWith('quota-reserve-reached'))d=reserveDecision(await this.monitor.refresh(),route,this.maxUsedPercent);
    if(!d.ok)throw Error(d.reason);
    return d;
  }
}

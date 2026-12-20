import {readFileSync,writeFileSync,renameSync,unlinkSync,lstatSync,realpathSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';

export type QuotaRoute='openai'|'claude'|'agy'|'agyThirdParty'|'googleAIStudio'|'claudeCli'|'openrouter';
const routes:QuotaRoute[]=['openai','claude','agy','agyThirdParty','googleAIStudio','claudeCli','openrouter'];
// The Antigravity CLI reports one observation carrying two independent pools (Gemini Models and Claude/GPT);
// 'agyThirdParty' shares the 'agy' observation but gates the third-party pool's windows.
const routeIds:Record<QuotaRoute,string>={openai:'pi-openai',claude:'pi-anthropic',agy:'agy',agyThirdParty:'agy',googleAIStudio:'google-ai-studio',claudeCli:'pi-anthropic',openrouter:'openrouter'};
type QuotaWindow={id:string;usedPercent:number|null;remainingPercent:number|null;resetsAt:string|null;
  durationSeconds?:number|null;group?:string;label?:string;period?:string;disabled?:boolean};
type CreditUsage={keyLimitRemainingUsd:number|null;usageUsd:number|null;usageDailyUsd:number|null;isFreeTier:boolean|null};
type Observation={schema:'mira-provider-usage-v1';route:string;state:'observed'|'unavailable'|'unconfigured';windows:QuotaWindow[];
  credits?:CreditUsage;observedAt?:string;attemptedAt?:string;source?:string;accountMatches?:boolean|null;inferenceCalls:number|null;admission:'observation-only'};
type Saved={schema:'mira-provider-usage-cache-v1';lastAttempt?:number;interrupted:boolean;
  latest:Partial<Record<QuotaRoute,Observation>>;lastKnown:Partial<Record<QuotaRoute,Observation>>};
export type ProviderUsagePolicy={maxAgeMs:number;minRefreshMs:number};
type ObservationView=Observation&{ageMs:number|null;stale:boolean};
export type ProviderUsageSnapshot={kind:'provider-quota-observations';admission:'observation-only';
  state:'storage-unavailable'|'refreshing'|'interrupted'|'not-queried'|'settled';readAt:number;clockRegressed:boolean;
  displayRoutes?:Array<{key:QuotaRoute;label:string}>;maxAgeMs:number;refreshAllowedInMs:number|null;routes:Record<QuotaRoute,ObservationView&{lastKnown?:ObservationView}>};
export type ProviderUsageAdmissionSnapshot=Omit<ProviderUsageSnapshot,'displayRoutes'|'routes'>&{routes:Partial<ProviderUsageSnapshot['routes']>};
export function providerUsagePolicy(value:unknown):ProviderUsagePolicy{
  if(value===undefined)return {maxAgeMs:60000,minRefreshMs:30000};
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid-provider-usage-policy');
  const p=value as Record<string,unknown>;
  if(Object.keys(p).some(k=>!['maxAgeMs','minRefreshMs'].includes(k))||
    !Number.isSafeInteger(p.maxAgeMs)||(p.maxAgeMs as number)<1||
    !Number.isSafeInteger(p.minRefreshMs)||(p.minRefreshMs as number)<0)throw Error('invalid-provider-usage-policy');
  return {maxAgeMs:p.maxAgeMs as number,minRefreshMs:p.minRefreshMs as number};
}
const text=(v:unknown)=>typeof v==='string'&&v.length>0&&v.length<=160&&!/[\u0000-\u001f\u007f]/.test(v)?v:undefined;
const date=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT/.test(v)&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():undefined;
const pct=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=100?v:null;
const unknown=(route:QuotaRoute):Observation=>({schema:'mira-provider-usage-v1',route:routeIds[route],state:'unavailable',windows:[],inferenceCalls:null,admission:'observation-only'});
function observation(value:unknown,route:QuotaRoute):Observation{
  const p=value as Record<string,unknown>;
  if(!p||p.schema!=='mira-provider-usage-v1'||p.route!==routeIds[route]||!['observed','unavailable','unconfigured'].includes(String(p.state))||
    !Array.isArray(p.windows)||p.windows.length>128)throw Error('invalid-provider-usage-observation');
  const state=p.state as Observation['state'],windows:QuotaWindow[]=[],ids=new Set<string>();
  for(const value of p.windows){
    if(!value||typeof value!=='object')throw Error('invalid-provider-usage-window');
    const row=value as Record<string,unknown>,id=text(row.id);if(!id||ids.has(id))throw Error('invalid-provider-usage-window');ids.add(id);
    const disabled=row.disabled===true,used=disabled?null:pct(row.usedPercent);
    windows.push({id,usedPercent:used,remainingPercent:used===null?null:100-used,resetsAt:date(row.resetsAt)??null,
      ...(Number.isSafeInteger(row.durationSeconds)&&(row.durationSeconds as number)>0?{durationSeconds:row.durationSeconds as number}:{}),
      ...(text(row.group)?{group:text(row.group)!}:{}),...(text(row.label)?{label:text(row.label)!}:{}),
      ...(text(row.period)?{period:text(row.period)!}:{}),...(typeof row.disabled==='boolean'?{disabled}:{} )});
  }
  const at=date(p.observedAt);
  const dollars=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
  const c=route==='openrouter'&&p.credits&&typeof p.credits==='object'?p.credits as Record<string,unknown>:undefined;
  if(state==='observed'&&!at)throw Error('invalid-provider-usage-observation-time');
  return {schema:'mira-provider-usage-v1',route:routeIds[route],state,windows:state==='observed'?windows:[],
    ...(state==='observed'&&at?{observedAt:at}:{}),...(date(p.attemptedAt)?{attemptedAt:date(p.attemptedAt)!}:{}),
    ...(route==='openai'?{accountMatches:typeof p.accountMatches==='boolean'?p.accountMatches:null}:{}),
    ...(c?{credits:{keyLimitRemainingUsd:dollars(c.keyLimitRemainingUsd),usageUsd:dollars(c.usageUsd),usageDailyUsd:dollars(c.usageDailyUsd),isFreeTier:typeof c.isFreeTier==='boolean'?c.isFreeTier:null}}:{}),
    ...(text(p.source)?{source:text(p.source)!}:{}),inferenceCalls:p.inferenceCalls===0?0:null,admission:'observation-only'};
}

/** Shared host telemetry, never a grant or a retry scheduler. Construction/view perform no provider requests.
 * Persist only allowlisted quota fields; bad cache files stay intact and disable refresh, not Main. */
export class ProviderUsageMonitor {
  private saved:Saved={schema:'mira-provider-usage-cache-v1',interrupted:false,latest:{},lastKnown:{}};
  private storageError=false;
  private pending:Promise<ProviderUsageSnapshot>|undefined;
  private pendingOpenAI:Promise<void>|undefined;
  private controller:AbortController|undefined;
  private closed=false;
  private readonly path:string;
  get cachePath():string{return this.path;}
  private readonly collect:(signal:AbortSignal,reportOpenAI:(value:unknown)=>void)=>Promise<unknown>;
  private readonly now:()=>number;
  readonly policy:ProviderUsagePolicy;
  private readonly displayRoutes?:Array<{key:QuotaRoute;label:string}>;
  constructor(path:string,collect:(signal:AbortSignal,reportOpenAI:(value:unknown)=>void)=>Promise<unknown>,policy:unknown=undefined,now:()=>number=Date.now,displayRoutes?:Array<{key:QuotaRoute;label:string}>){
    this.path=path;this.collect=collect;this.now=now;this.displayRoutes=displayRoutes?structuredClone(displayRoutes):undefined;
    this.policy=providerUsagePolicy(policy);
    try{
      this.checkFile();const bytes=readFileSync(path);if(bytes.length>262144)throw Error();
      const p=JSON.parse(bytes.toString('utf8'));
      if(p.schema!==this.saved.schema||typeof p.interrupted!=='boolean'||
        (p.lastAttempt!==undefined&&(!Number.isSafeInteger(p.lastAttempt)||p.lastAttempt<0)))throw Error();
      const decode=(rows:Record<string,unknown>)=>{if(!rows||typeof rows!=='object'||Array.isArray(rows))throw Error();
        return Object.fromEntries(routes.filter(r=>rows[r]!==undefined).map(r=>[r,observation(rows[r],r)]));};
      this.saved={schema:this.saved.schema,interrupted:p.interrupted,...(p.lastAttempt!==undefined?{lastAttempt:p.lastAttempt}:{}),
        latest:decode(p.latest),lastKnown:decode(p.lastKnown)};
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')this.storageError=true;}
  }
  private checkFile(){
    const parent=dirname(resolve(this.path)),normal=(s:string)=>process.platform==='win32'?s.toLowerCase():s;
    if(normal(realpathSync(parent))!==normal(parent))throw Error('unsafe-provider-usage-directory');
    const stat=lstatSync(this.path);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>262144)throw Error('unsafe-provider-usage-cache');
  }
  private save(){
    const temp=this.path+'.pending-'+randomUUID();
    try{
      try{this.checkFile();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
        const parent=dirname(resolve(this.path));if(realpathSync(parent).toLowerCase()!==parent.toLowerCase())throw Error('unsafe-provider-usage-directory');}
      const bytes=JSON.stringify(this.saved);if(Buffer.byteLength(bytes)>262144)throw Error('provider-usage-cache-size');
      writeFileSync(temp,bytes,{flag:'wx',mode:0o600});renameSync(temp,this.path);
    }catch{this.storageError=true;}
    finally{try{unlinkSync(temp);}catch{/* Only the unique temporary file owned by this write. */}}
  }
  view():ProviderUsageSnapshot{return this.snapshot(routes,true) as ProviderUsageSnapshot;}
  /** Fresh, detached observation for one admission decision; no cross-call cache. */
  viewForAdmission(route:QuotaRoute):ProviderUsageAdmissionSnapshot{return this.snapshot(routes.includes(route)?[route]:[],false);}
  private snapshot(selected:readonly QuotaRoute[],presentation:boolean):ProviderUsageAdmissionSnapshot&Pick<ProviderUsageSnapshot,'displayRoutes'>{
    const now=this.now(),stamp=this.saved.lastAttempt,clockRegressed=stamp!==undefined&&now<stamp;
    const show=(row:Observation)=>{const at=row.observedAt?Date.parse(row.observedAt):NaN,ageMs=Number.isFinite(at)&&now>=at?now-at:null;
      return {...structuredClone(row),ageMs,stale:ageMs===null||ageMs>this.policy.maxAgeMs};};
    return {...(presentation&&this.displayRoutes?{displayRoutes:structuredClone(this.displayRoutes)}:{}),kind:'provider-quota-observations' as const,admission:'observation-only' as const,
      state:this.storageError?'storage-unavailable':this.pending?'refreshing':this.saved.interrupted?'interrupted':stamp===undefined?'not-queried':'settled',
      readAt:now,clockRegressed,maxAgeMs:this.policy.maxAgeMs,
      refreshAllowedInMs:stamp===undefined?0:clockRegressed?null:Math.max(0,this.policy.minRefreshMs-(now-stamp)),
      routes:Object.fromEntries(selected.map(r=>[r,{...show(this.saved.latest[r]??unknown(r)),
        ...(this.saved.latest[r]?.state!=='observed'&&this.saved.lastKnown[r]?{lastKnown:show(this.saved.lastKnown[r]!)}:{})}])) as Partial<ProviderUsageSnapshot['routes']>};
  }
  refresh(early?:'openai'):Promise<ProviderUsageSnapshot>{
    if(this.closed)return Promise.reject(Error('provider-usage-monitor-closed'));
    if(this.pending)return early?this.pendingOpenAI!.then(()=>this.view()):this.pending;
    const view=this.view();if(this.storageError||view.clockRegressed||(view.refreshAllowedInMs!==null&&view.refreshAllowedInMs>0))return Promise.resolve(view);
    this.saved.lastAttempt=this.now();this.saved.interrupted=true;this.save();
    if(this.storageError)return Promise.resolve(this.view());
    this.controller=new AbortController();const signal=this.controller.signal;
    let openaiReady!:()=>void;
    const openai=new Promise<void>(resolve=>{openaiReady=resolve;});
    const record=(r:QuotaRoute,value:unknown)=>{
      let row:Observation;try{row=observation(value,r);}catch{row=unknown(r);}
      this.saved.latest[r]=row;if(row.state==='observed')this.saved.lastKnown[r]=row;
    };
    this.pending=(async()=>{
      let input:Record<string,unknown>={};try{const p=await this.collect(signal,value=>{
        if(signal.aborted||this.closed)return;
        record('openai',value);
        openaiReady();
      });if(p&&typeof p==='object'&&!Array.isArray(p))input=p as Record<string,unknown>;}catch{/* Quota reads do not imply model execution. */}
      if(signal.aborted||this.closed)return;
      for(const r of routes)record(r,input[r]);
      this.saved.interrupted=false;this.save();
    })().catch(()=>{this.storageError=true;}).then(()=>{
      this.pending=undefined;this.pendingOpenAI=undefined;this.controller=undefined;return this.view();
    });
    this.pendingOpenAI=Promise.race([openai,this.pending.then(()=>{})]);
    return early?this.pendingOpenAI.then(()=>this.view()):this.pending;
  }
  async close(){this.closed=true;this.controller?.abort();await this.pending;}
}

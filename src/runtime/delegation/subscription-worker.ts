import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { WorkAuthority, type Binding } from '../main/work-authority.ts';
import { RecoveryLedger, type RecoveryDecision } from '../main/main-recovery.ts';
import {initializeCallWindows,validateCallWindow,callUsage,recordCallWindow,type CallWindow} from '../usage/call-window.ts';

import type {Message,ModelThinkingLevel} from '@earendil-works/pi-ai';
import type {WorkUsageRecord} from '../usage/work-usage.ts';
import type {LocalExecution} from './agy-local-process.ts';
import {isLocalMainModel} from '../providers/local-main-connection.ts';
export type WorkerGrant = {id:string;expiresAt:number;maxCalls:number;models:Record<string,string>;timeoutMs:number;
 deadlineProfile?:'agy-long-v1'|'claude-advisor-long-v1';
 maxConcurrent?:number;maxPerPool?:Record<string,number>;window?:CallWindow};
export type WorkerAttempt = {id:string;binding:Binding;model:string;prompt:string;previousRequestId?:string;role?:string;thinking?:ModelThinkingLevel;
 timeoutMs?:number;timeoutReason?:string};
export type WorkerResult = {state:'completed'|'unconfirmed'|'not-started'|'failed';reason?:string;reportedModel?:string;conversationId?:string;
 localExecution?:LocalExecution;
 nativeExecution?:{route:'claude-cli';cause:string;[key:string]:unknown};
 diagnostic?:{route:'openrouter';stage:string;code:string;httpStatus?:number};
 requestContext?:{schema:'local-packet-context-1';packetHash:string;messageCount:number;roles:Record<string,number>;
   historyMessageCount:number;thinkingMessageCount:number;preserveThinking:boolean;inputTokens?:number};
 /** Privacy mode: placeholders sent, and any the response used that this conversation never issued. */
 privacy?:{masked:number;unknownPlaceholders:string[]};
 loop?:{repairs:number;stoppedBy:string;review?:string};
 response?:string;usage?:Record<string,number>;actualCostUsd?:number;numTurns?:number;wallMs:number;stdout:string;stderr:string;exitCode:number|null;history?:Message[]};
export type EffortRecord={tries:number;firstTry?:number;afterRepair?:number;notPassed?:number;unchecked?:number;failed?:number;medianSeconds?:number};
const EFFORT_SUFFIX=/(?::|-)(off|minimal|low|medium|high|xhigh|max)$/;
/** "openai-codex/gpt-6.2-sol:high" -> "sol high"; "claude-opus-5-5:low" -> "opus low"; "gemini-4-neon-xhigh" -> "neon xhigh".
 * A model with no effort in its id gets "default". */
export function familyEffort(id:string):string{
  const effort=EFFORT_SUFFIX.exec(id)?.[1];
  // Through OpenRouter (openrouter/vendor/model) the same model learns under its own name: the vendor is dropped too.
  const bare=(effort?id.slice(0,id.length-effort.length-1):id).replace(/^.*\//,'');
  const family=/^gpt-[\d.]+-(.+)$/.exec(bare)?.[1]??/^claude-([a-z]+)-/.exec(bare)?.[1]??/^gemini-[\d.]+-(.+)$/.exec(bare)?.[1]
    ??bare.replace(/^gemini-/,'');
  return family+' '+(effort??'default');
}
/** One attempt's outcome for effort learning. firstTry: checks and review passed with no repair; afterRepair: passed
 * only after repairs; notPassed: the loop gave up (repair cap, no progress, review still asking for changes); unchecked:
 * completed but nothing judged it (no checks or review ran, or an older record); failed: the run itself did not finish.
 * Attempts never sent, or stopped by quota, say nothing about effort and are skipped. */
export function effortOutcome(state:string,resultJson?:string):keyof Omit<EffortRecord,'tries'|'medianSeconds'>|undefined{
  if(state==='failed'||state==='unconfirmed')return 'failed';
  if(state!=='completed')return undefined;
  let loop:WorkerResult['loop'];try{loop=resultJson?(JSON.parse(resultJson) as WorkerResult).loop:undefined;}catch{loop=undefined;}
  if(!loop)return 'unchecked';
  const judged=loop.stoppedBy==='passed'||(loop.stoppedBy==='no-checks'&&loop.review==='approved');
  if(judged)return loop.repairs>0?'afterRepair':'firstTry';
  // A slow or missing reviewer says nothing about the worker's effort.
  if(['no-checks','review-unavailable','review-deadline'].includes(loop.stoppedBy))return 'unchecked';
  return 'notPassed';
}
export type WorkerInput = {model:string;prompt:string;conversationId?:string;timeoutMs:number;signal?:AbortSignal;
  thinking?:ModelThinkingLevel;previous?:WorkerResult;requestId?:string;binding?:Binding};
export type WorkerSettings = {totalMaxConcurrent?:number;prepare?:(attempt:WorkerAttempt)=>{prompt:string;applied:unknown[]};
  /** Explicit local-only admission. Never widens subscription grant validation. */
  localProfile?:{connectionProfile:string;reasoning:'none'|'low'|'medium'|'high'|'xhigh'};
  /** Child-agent routes name models as provider/id or claude-id, with an optional :thinking suffix. Policy is checked by the route. */
  agentModelIds?:true;
  /** Host usage check for ending pool holds: true only when a fresh account observation (newer than observedAfter when
   * given) shows the model's subscription below the owner reserve. Absent: quota holds stay manual, rate-limit holds
   * end on time alone. */
  quotaCleared?:(model:string,observedAfter:number|null)=>boolean;
  /** Privacy mode (owner 2026-11-26): rewrites the final prompt before it is fingerprinted, approved and sent, and restores
   * the response before it is stored. Undefined: the prompt goes out unchanged. Must be deterministic per attempt id. */
  egress?:(attempt:WorkerAttempt,prompt:string)=>PromptEgress|undefined};
export type PromptEgress={prompt:string;masked:number;restore:(text:string)=>{text:string;unknown:string[];structured?:boolean}};
/** Rate-limit pool hold: 1 min after the first limit, doubling per consecutive limit in the pool, ceiling 1 h. */
export const RATE_LIMIT_HOLD={firstMs:60_000,ceilingMs:3_600_000};
type Stored = { id: string; grantId: string; fingerprint: string; workId: string; revision: number; model: string;
  pool: string; parent: string | null; state: string; result: string | null };

/** Shared durable worker lifecycle. Subscription routes meter attempts here; paid routes also require their monetary ledger.
 * Legacy class/table names preserve existing journals; route grants and IDs remain distinct. */
export class SubscriptionWorker {
  private readonly db: DatabaseSync;
  private readonly recovery: RecoveryLedger;
  private readonly grant: WorkerGrant;
  private readonly authority: WorkAuthority;
  private readonly approve: (attempt: WorkerAttempt) => boolean;
  private readonly run: (input: WorkerInput) => Promise<WorkerResult>;
  private readonly now: () => number;
  private readonly settings:WorkerSettings;
  private readonly jobs=new Map<string,{controller:AbortController;promise:Promise<WorkerResult>}>();
  private stopping=false;
  private closed=false;
  /** Only the agy adapter admits the explicit immutable long-deadline profile. */
  protected admitsAgyLongDeadline():boolean{return false;}
  /** Only the external native advisor entry may opt into its own finite deadline. */
  protected admitsNativeAdvisorLongDeadline():boolean{return false;}
  constructor(filename: string, authority: WorkAuthority, grant: WorkerGrant,
    approve: (attempt: WorkerAttempt) => boolean,
    run: (input: WorkerInput) => Promise<WorkerResult>,
    now: () => number = Date.now, settings:WorkerSettings={}) {
    this.authority = authority; this.approve = approve; this.run = run; this.now = now;this.settings=settings;
    validateCallWindow(grant.window);
    const local=settings.localProfile;
    const longAgy=grant.deadlineProfile==='agy-long-v1';
    const native=grant as WorkerGrant & {provider?:unknown;transport?:unknown;advisorPolicy?:unknown};
    const longNative=grant.deadlineProfile==='claude-advisor-long-v1';
    const nativeAllowed=longNative&&this.admitsNativeAdvisorLongDeadline()&&!local&&native.provider==='anthropic'&&native.transport==='claude-cli'&&
      grant.maxConcurrent===1&&grant.maxPerPool===undefined&&[['claude-opus-5-5','xhigh'],['claude-fable-5-2','high']].some(([model,thinking])=>
        JSON.stringify(grant.models)===JSON.stringify({[model!]: 'anthropic'})&&
        JSON.stringify(native.advisorPolicy)===JSON.stringify({provider:'anthropic',model,thinking,tools:false,transport:'claude-cli'}));
    if(grant.deadlineProfile!==undefined&&!((longAgy&&this.admitsAgyLongDeadline()&&!local)||nativeAllowed))throw Error('invalid-worker-deadline-profile');
    if(local&&(!/^[a-f0-9]{64}$/.test(local.connectionProfile)||!['none','low','medium','high','xhigh'].includes(local.reasoning)||
      grant.maxConcurrent!==1||grant.maxPerPool!==undefined||Object.keys(grant.models).length!==1||
      !Object.entries(grant.models).some(([m,p])=>isLocalMainModel(m)&&p==='local-openai')||
      (grant as WorkerGrant & {localProfile?:unknown}).localProfile===undefined||
      JSON.stringify((grant as WorkerGrant & {localProfile?:unknown}).localProfile)!==JSON.stringify(local)))throw Error('invalid-local-worker-grant');
    if(grant.maxConcurrent!==undefined&&(!Number.isInteger(grant.maxConcurrent)||grant.maxConcurrent<1||grant.maxConcurrent>8))throw Error('invalid-agy-concurrency');
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(grant.id) || !Number.isSafeInteger(grant.maxCalls) || grant.maxCalls < 1 ||
      !Number.isSafeInteger(grant.expiresAt) ||
      !Number.isInteger(grant.timeoutMs) || grant.timeoutMs < 100 || grant.timeoutMs > (local||longAgy||nativeAllowed?1800000:180000) ||
      Object.keys(grant.models).length === 0 || Object.entries(grant.models).some(([model, pool]) =>
        (!/^[a-z0-9][a-z0-9.-]{0,100}$/.test(model)&&!(local&&isLocalMainModel(model))&&
          // provider/model, or openrouter/vendor/model for paid OpenRouter children
          !(settings.agentModelIds&&/^(?:[a-z0-9-]{1,40}\/){0,2}[a-z0-9][a-z0-9.-]{0,100}(?::[a-z]{1,12})?$/.test(model))) || !/^[a-z0-9-]{1,80}$/.test(pool))) throw new Error('invalid-agy-grant');
    this.grant=structuredClone(grant);
    if(settings.totalMaxConcurrent!==undefined&&(!Number.isInteger(settings.totalMaxConcurrent)||settings.totalMaxConcurrent<1||settings.totalMaxConcurrent>32))throw Error('invalid-total-worker-concurrency');
    if(grant.maxPerPool&&Object.entries(grant.maxPerPool).some(([pool,n])=>!Object.values(grant.models).includes(pool)||!Number.isInteger(n)||n<1||n>(grant.maxConcurrent??1)))throw Error('invalid-pool-concurrency');
    this.db = new DatabaseSync(filename);
    try {
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1) throw new Error('unsupported-agy-schema');
      this.db.exec(`
        PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS agy_grants (id TEXT PRIMARY KEY, policy TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_limits (id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_metadata (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS agy_attempts (
          id TEXT PRIMARY KEY, grantId TEXT NOT NULL, fingerprint TEXT NOT NULL,
          workId TEXT NOT NULL, revision INTEGER NOT NULL, model TEXT NOT NULL, pool TEXT NOT NULL,
          parent TEXT UNIQUE, state TEXT NOT NULL, result TEXT);
        PRAGMA user_version=1;`);
      initializeCallWindows(this.db);
      this.recovery = new RecoveryLedger(this.db, 'agy_attempts');
      // The current settings apply from now on; a changed grant or concurrency limit never locks out stored attempts.
      if(settings.totalMaxConcurrent!==undefined)
        this.db.prepare('INSERT INTO worker_limits VALUES (1,?) ON CONFLICT(id) DO UPDATE SET total=excluded.total').run(settings.totalMaxConcurrent);
      this.db.prepare('INSERT INTO agy_grants VALUES (?,?) ON CONFLICT(id) DO UPDATE SET policy=excluded.policy').run(grant.id, JSON.stringify(this.grant));
    } catch (error) { this.db.close(); throw error; }
  }
  close(): void {
    if(this.closed)return;
    if(this.jobs.size)throw Error('agy-workers-active-use-shutdown');
    this.stopping=true;this.db.close();this.closed=true;
  }
  async shutdown():Promise<void>{
    if(this.closed)return;this.stopping=true;
    for(const job of this.jobs.values())job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map(job=>job.promise));this.close();
  }
  async cancelAll():Promise<void>{
    for(const job of this.jobs.values())job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map(job=>job.promise));
  }
  protected row(id: string): Stored | undefined {
    return this.db.prepare('SELECT * FROM agy_attempts WHERE id=? AND grantId=?').get(id,this.grant.id) as Stored | undefined;
  }
  /** Calls running in this process now. A row a crash left as 'running' is not counted. */
  get liveJobs():number{return this.jobs.size;}
  attempts(): { id: string; state: string; pool: string; workId: string; revision:number }[] {
    return this.db.prepare('SELECT id,state,pool,workId,revision FROM agy_attempts WHERE grantId=? ORDER BY rowid').all(this.grant.id) as
      { id: string; state: string; pool: string; workId: string; revision:number }[];
  }
  /** Outcomes by model across every grant in this database, for routing from past results. Read-only. */
  modelOutcomes(idPrefix:string):Record<string,{completed:number;failed:number;unconfirmed:number;total:number}> {
    const out:Record<string,{completed:number;failed:number;unconfirmed:number;total:number}>={};
    for(const row of this.db.prepare(`SELECT model,state,COUNT(*) AS n FROM agy_attempts WHERE substr(id,1,?)=? GROUP BY model,state`).all(idPrefix.length,idPrefix)){
      const m=out[String(row.model)]??={completed:0,failed:0,unconfirmed:0,total:0},n=Number(row.n),state=String(row.state);
      if(state==='completed'||state==='failed'||state==='unconfirmed')m[state]+=n;m.total+=n;
    }
    return out;
  }
  /** How each model family did at each effort over its recent attempts, so Main can learn the lowest effort that is
   * enough (owner 2026-12-07: 「他呼叫子代理時要自己學會決定推理強度」). Keyed "family effort" ("sol high"), so a new
   * version keeps the family's history. Read-only; see effortOutcome for what each count means. */
  effortHistory(idPrefix:string,recent=30):Record<string,EffortRecord> {
    const out:Record<string,EffortRecord>={},seen:Record<string,number>={};
    const rows=this.db.prepare(`SELECT a.model,a.state,a.result,m.value AS metadata FROM agy_attempts a LEFT JOIN worker_metadata m ON a.id=m.id
      WHERE substr(a.id,1,?)=? ORDER BY a.rowid DESC`).all(idPrefix.length,idPrefix);
    const walls:Record<string,number[]>={};
    for(const row of rows){
      const outcome=effortOutcome(String(row.state),row.result==null?undefined:String(row.result));
      if(!outcome)continue;
      const key=familyEffort(String(row.model));
      if((seen[key]=(seen[key]??0)+1)>recent)continue;
      const r=out[key]??={tries:0};r.tries++;r[outcome]=(r[outcome]??0)+1;
      if(outcome!=='failed'){try{const meta=JSON.parse(String(row.metadata));
        if(Number.isSafeInteger(meta.startedAt)&&Number.isSafeInteger(meta.finishedAt))(walls[key]??=[]).push(meta.finishedAt-meta.startedAt);}catch{/* no timing */}}
    }
    for(const [key,all] of Object.entries(walls)){const s=all.sort((a,b)=>a-b);out[key]!.medianSeconds=Math.round(s[Math.floor((s.length-1)/2)]!/1000);}
    return out;
  }
  /** Wall times of the last 50 completed attempts per model (host start to finish), so Main can size an optional
   * shorter timeoutMs from data instead of guessing (limits audit 2026-11-23). Read-only; absent when none completed. */
  modelDurations(idPrefix:string):Record<string,{samples:number;p50Ms:number;p95Ms:number}> {
    const walls:Record<string,number[]>={};
    for(const row of this.db.prepare(`SELECT a.model,m.value AS metadata FROM agy_attempts a JOIN worker_metadata m ON a.id=m.id
      WHERE substr(a.id,1,?)=? AND a.state='completed' ORDER BY a.rowid`).all(idPrefix.length,idPrefix)){
      let meta:{startedAt?:unknown;finishedAt?:unknown};try{meta=JSON.parse(String(row.metadata));}catch{continue;}
      if(!Number.isSafeInteger(meta.startedAt)||!Number.isSafeInteger(meta.finishedAt))continue;
      const ms=(meta.finishedAt as number)-(meta.startedAt as number);if(ms>=0)(walls[String(row.model)]??=[]).push(ms);
    }
    const pick=(sorted:number[],q:number)=>sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*q)-1)]!;
    return Object.fromEntries(Object.entries(walls).map(([model,all])=>{const s=all.slice(-50).sort((a,b)=>a-b);
      return [model,{samples:s.length,p50Ms:pick(s,0.5),p95Ms:pick(s,0.95)}];}));
  }
  usageRecords(workId:string,route:string):WorkUsageRecord[] {
    return this.db.prepare(`SELECT a.*,m.value AS metadata FROM agy_attempts a LEFT JOIN worker_metadata m ON a.id=m.id
      WHERE a.grantId=? AND a.workId=? ORDER BY a.rowid`).all(this.grant.id,workId).map(row=>{
      const meta=row.metadata?JSON.parse(String(row.metadata)):{},result:WorkerResult|undefined=row.result?JSON.parse(String(row.result)):undefined;
      return {id:String(row.id),route,model:String(row.model),thinking:meta.thinking,role:meta.role,revision:Number(row.revision),state:String(row.state),
        parent:row.parent===null?null:String(row.parent),conversationId:result?.conversationId,
        usageMode:route==='openrouter'?'incremental':'cumulative',usage:result?.usage,
        startedAt:meta.startedAt,finishedAt:meta.finishedAt,wallMs:result?.wallMs,actualCostUsd:result?.actualCostUsd};
    });
  }
  /** Aggregate only: includes shared-pool holds from other grants, never their prompts or IDs. */
  resources(now=this.now()) {
    const rateLimitedUntil=this.releasePoolHolds(now);
    const count=(sql:string,...args:string[])=>Number(this.db.prepare(sql).get(...args)?.n);
    const usage=callUsage(this.db,'agy_attempts',this.grant,now);
    const running=count("SELECT count(*) AS n FROM agy_attempts WHERE grantId=? AND state='running'",this.grant.id);
    const totalLimit=Number(this.db.prepare('SELECT total FROM worker_limits WHERE id=1').get()?.total??32);
    const totalHeld=count("SELECT count(*) AS n FROM agy_attempts WHERE state IN ('running','unconfirmed')");
    const pools=Object.fromEntries([...new Set(Object.values(this.grant.models))].sort().map(pool=>{
      const rows=this.db.prepare('SELECT id,state FROM agy_attempts WHERE pool=?').all(pool);
      const held=rows.filter(r=>r.state==='running'||r.state==='unconfirmed');
      return [pool,{maxConcurrent:this.grant.maxPerPool?.[pool]??this.grant.maxConcurrent??1,held:held.length,
        needsReconciliation:held.some(r=>r.state==='unconfirmed'||!this.jobs.has(String(r.id))),
        quotaExhausted:rows.some(r=>r.state==='quota-exhausted'),rateLimited:rows.some(r=>r.state==='rate-limited'),
        ...(rateLimitedUntil[pool]!==undefined?{rateLimitedUntil:new Date(rateLimitedUntil[pool]!).toISOString()}:{})}];
    }));
    return {maxCalls:this.grant.maxCalls,...usage,maximumTimeoutMs:this.grant.timeoutMs,
      expiresAt:this.grant.expiresAt,expired:now>=this.grant.expiresAt,running,maxConcurrent:this.grant.maxConcurrent??1,
      totalLimit,totalHeld,pools,accountQuota:'not-observed' as const};
  }
  /** Host-only view of attempts holding the pools in this grant. */
  unconfirmedPoolHolds(): {id:string;pool:string;workId:string;state:string;reason?:string}[] {
    const query=this.db.prepare("SELECT id,pool,workId,state,result FROM agy_attempts WHERE pool=? AND state IN ('running','unconfirmed') ORDER BY rowid");
    return [...new Set(Object.values(this.grant.models))].flatMap(pool=>query.all(pool).flatMap(row=>{
      const id=String(row.id),state=String(row.state);
      if(state!=='unconfirmed'&&this.jobs.has(id))return [];
      let reason:unknown;
      try{if(row.result)reason=JSON.parse(String(row.result))?.reason;}catch{/* legacy result is unreadable */}
      return [{id,pool,workId:String(row.workId),state,...(typeof reason==='string'&&reason.trim()?{reason}:{})}];
    }));
  }
  reconcile(id: string, decision: RecoveryDecision): void {
    if(!this.row(id)){
      const row=this.db.prepare('SELECT pool FROM agy_attempts WHERE id=?').get(id);
      if(!row||!Object.values(this.grant.models).includes(String(row.pool)))throw Error('unknown-worker-attempt');
    }
    if(this.jobs.has(id))throw Error('recovery-executor-still-live');
    this.recovery.reconcile(id,decision);
  }
  /** Owner 2026-11-23 (「照順序做」, limits audit item 2): a rate-limited or quota-exhausted attempt used to block its
   * pool until someone recorded pool-restored by hand. The hold now ends by itself and is recorded as that same
   * recovery decision, so the attempt, its result and its counted call stay as they were. A rate limit ends after
   * RATE_LIMIT_HOLD (doubling per consecutive limit since the pool's last completed attempt, in finish order) and,
   * when the host observes usage, only while a fresh observation shows the reserve clear (some providers answer 429
   * when the quota is spent). Quota exhaustion ends only when an observation newer than the failure shows the reserve
   * clear, and only once: a second quota failure with no completed attempt in between stays for the owner, so a
   * monitor that misses the exhausted window cannot spend calls in a loop. Each worker releases only rows in its own
   * pools, checked against its own provider route (review 2026-11-23: scanning every pool let an agy reading release a
   * Claude row); a row whose model has since left the grant is still released, so a model swap cannot strand the pool.
   * Legacy rows without finishedAt stay manual. Returns pending rate-limit release times by pool. */
  private releasePoolHolds(now:number):Record<string,number>{
    if(this.closed)return {};
    const pending:Record<string,number>={};
    for(const pool of new Set(Object.values(this.grant.models))){
      // Usual case: nothing held, so skip the scan.
      if(!this.db.prepare("SELECT 1 FROM agy_attempts WHERE pool=? AND state IN ('rate-limited','quota-exhausted') LIMIT 1").get(pool))continue;
      const rows=this.db.prepare(`SELECT a.rowid AS seq,a.id,a.model,a.state,m.value AS metadata,d.originalState AS prior FROM agy_attempts a
        LEFT JOIN worker_metadata m ON a.id=m.id LEFT JOIN recovery_decisions d ON d.id=a.id WHERE a.pool=?`).all(pool).flatMap(row=>{
        let at:unknown;try{at=row.metadata?JSON.parse(String(row.metadata)).finishedAt:undefined;}catch{at=undefined;}
        return Number.isSafeInteger(at)?[{id:String(row.id),model:String(row.model),state:String(row.state),prior:row.prior==null?null:String(row.prior),seq:Number(row.seq),at:at as number}]:[];
      }).sort((a,b)=>a.at-b.at||Number(a.seq)-Number(b.seq));
      let rate=0,quota=0;const held:{id:string;model:string;state:string;at:number;streak:number}[]=[];
      for(const row of rows){
        const state=String(row.state),kind=['completed','reconciled-completed'].includes(state)?'ok':
          state==='rate-limited'||row.prior==='rate-limited'?'rate':state==='quota-exhausted'||row.prior==='quota-exhausted'?'quota':'';
        if(kind==='ok'){rate=0;quota=0;}else if(kind==='rate')rate++;else if(kind==='quota')quota++;
        if(state==='rate-limited'||state==='quota-exhausted')
          held.push({id:String(row.id),model:String(row.model),state,at:row.at,streak:state==='rate-limited'?rate:quota});
      }
      for(const h of held){
        let evidence:string;
        if(h.state==='rate-limited'){
          const holdMs=Math.min(RATE_LIMIT_HOLD.ceilingMs,RATE_LIMIT_HOLD.firstMs*2**Math.max(0,h.streak-1));
          if(now<h.at+holdMs){pending[pool]=Math.max(pending[pool]??0,h.at+holdMs);continue;}
          if(this.settings.quotaCleared&&!this.settings.quotaCleared(h.model,null))continue;
          evidence=`automatic: rate-limit hold of ${holdMs} ms (limit ${h.streak} in a row) ended; failed at ${new Date(h.at).toISOString()}`;
        }else{
          if(h.streak>1||!this.settings.quotaCleared?.(h.model,h.at))continue;
          evidence=`automatic: fresh quota observation after ${new Date(h.at).toISOString()} shows the reserve clear`;
        }
        // Another worker on this journal may release the same row first; its decision then stands.
        try{this.recovery.reconcile(h.id,{outcome:'pool-restored',executionStopped:true,evidence});}catch{/* already released */}
      }
    }
    return pending;
  }
  recoveryDecisions() { return this.recovery.decisions().filter(item=>!!this.row(item.id)); }
  inspect(id: string): { state: string; binding: Binding; result?: WorkerResult } {
    const row = this.row(id);
    if (!row) throw new Error('unknown-agy-attempt');
    return { state: row.state, binding: { workId: row.workId, revision: row.revision },
      ...(row.result ? { result: JSON.parse(row.result) as WorkerResult } : {}) };
  }
  /** Host transport fault after an acknowledged turn; preserve evidence and reopen its shared hold. */
  protected markTransportUnconfirmed(id:string,reason:string):void {
    if(this.closed)return;
    const row=this.row(id);if(!row||row.state!=='completed'||!row.result)return;
    const result=JSON.parse(row.result) as WorkerResult;
    this.db.prepare("UPDATE agy_attempts SET state='unconfirmed',result=? WHERE id=? AND grantId=? AND state='completed'")
      .run(JSON.stringify({...result,state:'unconfirmed',reason:result.reason??reason,
        stderr:result.stderr+'\nLate transport fault: '+reason}),id,this.grant.id);
  }
  /** Exact host-recorded dispatch identity; legacy attempts without it cannot seed learned rules. */
  describe(id:string):{model:string;role?:string;thinking?:ModelThinkingLevel;binding:Binding;appliedRules:unknown[]} {
    if(!this.row(id))throw Error('unknown-worker-attempt');
    const row=this.db.prepare('SELECT value FROM worker_metadata WHERE id=?').get(id);
    if(!row)throw Error('worker-metadata-unavailable');
    return JSON.parse(String(row.value));
  }
  /** Recorded local deadline; inactivity is not remote termination or hidden thinking. */
  timing(id:string){
    const attempt=this.row(id);if(!attempt)throw Error('unknown-worker-attempt');
    const row=this.db.prepare('SELECT value FROM worker_metadata WHERE id=?').get(id);
    const metadata=row?JSON.parse(String(row.value)):{};
    const startedAt=Number.isSafeInteger(metadata.startedAt)?metadata.startedAt:null;
    const timeoutMs=metadata.timeoutMs??this.grant.timeoutMs;
    const deadlineAt=startedAt===null?null:startedAt+timeoutMs;
    return {state:attempt.state,startedAt,finishedAt:metadata.finishedAt??null,timeoutMs,
      timeoutReason:metadata.timeoutReason??null,maximumTimeoutMs:this.grant.timeoutMs,deadlineAt,
      remainingMs:attempt.state==='running'&&deadlineAt!==null?Math.max(0,deadlineAt-this.now()):null,
      };
  }
  /** Read-only dispatch identity; absent provider reports remain unknown. */
  statusIdentity(id:string,route?:'agy'|'pi'|'local-openai'|'openrouter'){
    const row=this.db.prepare(`SELECT a.model, a.revision, a.result, m.value AS metadata FROM agy_attempts a LEFT JOIN worker_metadata m ON a.id=m.id WHERE a.id=? AND a.grantId=?`).get(id,this.grant.id);
    return this.recordedIdentity(row,route);
  }
  /** Host-scoped historical lookup, including prior immutable grants. Never admits or resends work. */
  recorded(id:string,workId:string,route?:'agy'|'pi'|'local-openai'|'openrouter'){
    const row=this.db.prepare(`SELECT a.*,m.value AS metadata FROM agy_attempts a LEFT JOIN worker_metadata m ON a.id=m.id WHERE a.id=? AND a.workId=?`).get(id,workId);
    if(!row)return undefined;
    const metadata=row.metadata?JSON.parse(String(row.metadata)):{};
    return {requestId:id,grantId:String(row.grantId),state:String(row.state),binding:{workId:String(row.workId),revision:Number(row.revision)},
      ...(row.result?{result:JSON.parse(String(row.result)) as WorkerResult}:{}),metadata,identity:this.recordedIdentity(row,route)};
  }
  private recordedIdentity(row:Record<string,unknown>|undefined,route?:'agy'|'pi'|'local-openai'|'openrouter'){
    const object=(v:unknown):Record<string,unknown>=>{if(typeof v!=='string')return {};try{const p=JSON.parse(v);return p&&typeof p==='object'&&!Array.isArray(p)?p:{};}catch{return {};}};
    const meta=object(row?.metadata),result=object(row?.result);
    const text=(v:unknown):string|null=>typeof v==='string'&&v.trim()?v:null;
    let reportedModel=text(result.reportedModel);
    if(route==='pi'){
      // Pi's durable top-level fallback may be SDK-selected identity, not a provider report.
      reportedModel=null;
      if(Array.isArray(result.history))for(let i=result.history.length-1;i>=0;i--){
        const message:unknown=result.history[i];
        if(message&&typeof message==='object'&&!Array.isArray(message)&&'role' in message&&message.role==='assistant'){
          reportedModel='responseModel' in message?text(message.responseModel):null;break;
        }
      }
    }
    return {requestedModel:text(meta.model)??text(row?.model),reportedModel,role:text(meta.role),thinking:text(meta.thinking),revision:typeof row?.revision==='number'&&Number.isSafeInteger(row.revision)&&row.revision>0?row.revision:null};
  }
  private reserve(attempt: WorkerAttempt, signal?: AbortSignal, replayPending=false) {
    if(this.stopping||this.closed)throw Error('agy-worker-stopping');
    attempt = structuredClone(attempt);
    const { id, binding, model, prompt, previousRequestId } = attempt;
    const timeoutMs=attempt.timeoutMs??this.grant.timeoutMs;
    if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>this.grant.timeoutMs||
      (attempt.timeoutMs!==undefined&&(typeof attempt.timeoutReason!=='string'||!attempt.timeoutReason.trim()||attempt.timeoutReason.length>500))||
      (attempt.timeoutMs===undefined&&attempt.timeoutReason!==undefined))throw Error('invalid-worker-deadline');
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id) || typeof prompt !== 'string' ||
      !prompt.trim() || Buffer.byteLength(prompt) > 256 * 1024 || !Object.hasOwn(this.grant.models, model))
      throw new Error('invalid-agy-attempt');
    const pool = this.grant.models[model]!;
    const rateLimitedUntil=this.releasePoolHolds(this.now());
    let prepared=this.settings.prepare?.(attempt)??{prompt,applied:[]};
    const egress=this.settings.egress?.(attempt,prepared.prompt);
    if(egress)prepared={...prepared,prompt:egress.prompt};
    if (Buffer.byteLength(prepared.prompt) > 256 * 1024) throw new Error('agy-prompt-too-large');
    const fingerprint = createHash('sha256').update(JSON.stringify({
      grant: this.grant.id, binding: { workId: binding.workId, revision: binding.revision },
      model, prompt: prepared.prompt,
      previousRequestId: previousRequestId ?? null,
      ...(prepared.applied.length ? { rules: prepared.applied } : {}),
      ...(attempt.role !== undefined ? { role: attempt.role } : {}),
      ...(attempt.thinking!==undefined?{thinking:attempt.thinking}:{}),
      ...(this.grant.deadlineProfile?{deadlineProfile:this.grant.deadlineProfile,timeoutMs}:{}),
      ...(attempt.timeoutMs!==undefined?{timeoutMs,timeoutReason:attempt.timeoutReason}:{}),
    })).digest('hex');
    this.authority.assertCurrent(binding);
    signal?.throwIfAborted();
    let conversationId: string | undefined;
    let previousTurns = 0;let previous:WorkerResult|undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.row(id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('agy-request-conflict');
        if(replayPending){this.db.exec('COMMIT');return {existing};}
        if (!existing.result || (existing.state !== 'completed'&&!(existing.state==='failed'&&
          (this.settings.localProfile||(JSON.parse(existing.result) as WorkerResult).reason==='cost-limit')))) throw new Error('agy-attempt-unconfirmed');
        this.db.exec('COMMIT');
        return {existing};
      }
      const now=this.now();
      if (now >= this.grant.expiresAt) throw new Error('agy-grant-expired');
      const usage=callUsage(this.db,'agy_attempts',this.grant,now);
      if('clockRegressed' in usage&&usage.clockRegressed)throw Error('call-window-clock-regressed');
      if (!usage.remainingCalls) throw new Error('agy-call-limit');
      const unresolved=this.db.prepare("SELECT id,state FROM agy_attempts WHERE pool=? AND state IN ('running','unconfirmed')").all(pool);
      if(unresolved.some(r=>r.state==='unconfirmed'||!this.jobs.has(String(r.id))))
        throw Error(`worker-pool-needs-reconciliation: pool "${pool}" is locked by an unconfirmed previous attempt and will not auto-release; do not retry this pool — switch to another vendor/route or ask the owner to reconcile/unlock it in the web UI`);
      if(unresolved.length>=(this.grant.maxPerPool?.[pool]??this.grant.maxConcurrent??1))
        throw Error(`agy-pool-busy-collect-existing-worker: pool "${pool}" is already at max concurrency; call collect_agent on the running worker before starting another call on this pool`);
      if(Number(this.db.prepare("SELECT count(*) AS n FROM agy_attempts WHERE state='running' AND grantId=?").get(this.grant.id)?.n)>=(this.grant.maxConcurrent??1))throw Error('agy-concurrency-limit');
      const totalLimit=Number(this.db.prepare('SELECT total FROM worker_limits WHERE id=1').get()?.total??32);
      if(Number(this.db.prepare("SELECT count(*) AS n FROM agy_attempts WHERE state IN ('running','unconfirmed')").get()?.n)>=totalLimit)throw Error('total-worker-concurrency-limit');
      if (this.db.prepare("SELECT id FROM agy_attempts WHERE pool=? AND state='quota-exhausted' LIMIT 1")
        .get(pool)) throw Error(`agy-pool-exhausted: pool "${pool}" is paused due to exhausted quota; do not retry this pool — switch to another vendor/route or wait for quota refresh`);
      if (this.db.prepare("SELECT id FROM agy_attempts WHERE pool=? AND state='rate-limited' LIMIT 1")
        .get(pool)) {
        const until=rateLimitedUntil[pool]!==undefined?` until ${new Date(rateLimitedUntil[pool]!).toISOString()}`:'';
        throw Error(`agy-pool-rate-limited: pool "${pool}" is temporarily rate-limited${until}; do not retry this pool now — switch to another vendor/route or wait for cooldown`);
      }
      if (previousRequestId) {
        const parent = this.row(previousRequestId);
        if (!parent || parent.grantId !== this.grant.id || parent.state !== 'completed' || !parent.result ||
          parent.workId !== binding.workId || parent.revision !== binding.revision || parent.model !== model)
          throw new Error('invalid-agy-continuation');
        if (this.db.prepare('SELECT id FROM agy_attempts WHERE parent=?').get(previousRequestId))
          throw new Error('agy-continuation-already-used');
        const metadata=this.db.prepare('SELECT value FROM worker_metadata WHERE id=?').get(previousRequestId);
        const priorRules=metadata?JSON.parse(String(metadata.value)).appliedRules:[];
        if(JSON.stringify(priorRules)!==JSON.stringify(prepared.applied))throw Error('worker-rules-changed-new-session-required');
        previous = JSON.parse(parent.result) as WorkerResult;
        conversationId = previous.conversationId;
        previousTurns = previous.numTurns ?? 0;
        if (!conversationId) throw new Error('missing-agy-conversation');
      }
      if (!this.approve(structuredClone({ ...attempt, prompt: prepared.prompt }))) throw new Error('agy-packet-not-approved');
      this.authority.assertCurrent(binding);
      signal?.throwIfAborted();
      this.db.prepare("INSERT INTO agy_attempts VALUES (?,?,?,?,?,?,?,?,'running',NULL)")
        .run(id, this.grant.id, fingerprint, binding.workId, binding.revision, model, pool, previousRequestId ?? null);
      this.db.prepare('INSERT INTO worker_metadata VALUES (?,?)').run(id,JSON.stringify({model,role:attempt.role,
        thinking:attempt.thinking,binding,appliedRules:prepared.applied,startedAt:now,timeoutMs,
        ...(attempt.timeoutReason!==undefined?{timeoutReason:attempt.timeoutReason}:{})}));
      recordCallWindow(this.db,id,this.grant,now);
      this.recovery.started(id);
      this.db.exec('COMMIT');
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
    return {id,binding,model,prompt:prepared.prompt,conversationId,previousTurns,previous,thinking:attempt.thinking,timeoutMs,egress};
  }
  private execute(reserved:ReturnType<SubscriptionWorker['reserve']>,signal?:AbortSignal):Promise<WorkerResult>{
    if(reserved.existing)return Promise.resolve(JSON.parse(reserved.existing.result!) as WorkerResult);
    const {id,binding,model,prompt,conversationId,previousTurns,previous,thinking,timeoutMs,egress}=reserved;
    const controller=new AbortController(),abort=()=>controller.abort();
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    const promise=(async()=>{
    let result: WorkerResult;
    try {
      result = await this.run({ model,previous,thinking,requestId:id,binding,
        prompt, conversationId, timeoutMs, signal:controller.signal });
    } catch {
      result = { state: 'unconfirmed', reason: 'transport-failed', wallMs: 0, stdout: '', stderr: '', exitCode: null };
    }
    // Restore before storing: the local journal keeps original values, only the provider saw placeholders.
    if(egress){const restored=typeof result.response==='string'?egress.restore(result.response):{text:undefined,unknown:[],structured:false};
      // Main reads the response, not this field: say so in the text when a placeholder could not be restored.
      const note=!restored.structured&&restored.unknown.length?'\n\n[host privacy note: the reply used placeholders this conversation never issued, left as written: '+[...new Set(restored.unknown)].slice(0,10).join(', ')+']':'';
      result={...result,...(restored.text!==undefined?{response:restored.text+note}:{}),privacy:{masked:egress.masked,unknownPlaceholders:restored.unknown}};}
    // Known closed local truncation is terminal and replayable, never a new subscription success/failure policy.
    if(result.state==='failed'&&!this.settings.localProfile)result={...result,state:'unconfirmed',reason:'unsupported-worker-failure-state'};
    // The host itself stopped a paid child at its allowance and saw the process end: the outcome is known (stopped,
    // spend charged, files only in the agent's copy), so the pool is not held for reconciliation.
    const stoppedHere=(result as {localExecution?:{state?:string}}).localExecution?.state==='stopped';
    if(result.state==='unconfirmed'&&result.reason==='cost-limit'&&stoppedHere)result={...result,state:'failed'};
    if (result.state === 'completed' && conversationId &&
      (result.conversationId !== conversationId || !result.numTurns || result.numTurns <= previousTurns))
      result = { ...result, state: 'unconfirmed', reason: 'continuation-not-advanced' };
    const state = ['quota-exhausted','rate-limited'].includes(result.reason ?? '') ? result.reason! : result.state;
    this.db.prepare('UPDATE agy_attempts SET state=?,result=? WHERE id=? AND state=?')
      .run(state, JSON.stringify(result), id, 'running');
    const metadata=this.db.prepare('SELECT value FROM worker_metadata WHERE id=?').get(id);
    if(metadata)this.db.prepare('UPDATE worker_metadata SET value=? WHERE id=?')
      .run(JSON.stringify({...JSON.parse(String(metadata.value)),finishedAt:this.now()}),id);
    this.recovery.settled(id);
    this.authority.assertCurrent(binding);
    return result;
    })().finally(()=>{signal?.removeEventListener('abort',abort);this.jobs.delete(id);});
    this.jobs.set(id,{controller,promise});
    // A background rejection is retained by the journal and observed by wait/shutdown.
    void promise.catch(()=>{});return promise;
  }
  async dispatch(attempt:WorkerAttempt,signal?:AbortSignal):Promise<WorkerResult>{return this.execute(this.reserve(attempt,signal),signal);}
  launch(attempt:WorkerAttempt){
    const reserved=this.reserve(attempt,undefined,true);
    if(!reserved.existing)this.execute(reserved);
    return this.ticket(attempt.id,attempt.binding);
  }
  ticket(id:string,binding:Binding){
    this.authority.assertCurrent(binding);const item=this.inspect(id);
    if(item.binding.workId!==binding.workId||item.binding.revision!==binding.revision)throw Error('worker-outside-current-work');
    return {requestId:id,...item,ownedHere:this.jobs.has(id),needsHostInspection:item.state==='running'&&!this.jobs.has(id)};
  }
  async collect(id:string,binding:Binding,waitMs=0,signal?:AbortSignal){
    if(!Number.isInteger(waitMs)||waitMs<0||waitMs>30000)throw Error('invalid-worker-wait');
    this.ticket(id,binding);signal?.throwIfAborted();
    const job=this.jobs.get(id);
    if(job&&waitMs>0){
      let timer:ReturnType<typeof setTimeout>|undefined;let abort:()=>void=()=>{};
      try{await Promise.race([job.promise.catch(()=>{}),new Promise<void>(resolve=>{
        abort=resolve;timer=setTimeout(resolve,waitMs);signal?.addEventListener('abort',abort,{once:true});
      })]);}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
    }
    signal?.throwIfAborted();return this.ticket(id,binding);
  }
  async cancel(id:string,binding:Binding){
    this.ticket(id,binding);const job=this.jobs.get(id);
    if(job){job.controller.abort();await job.promise.catch(()=>{});}
    return this.ticket(id,binding);
  }
}

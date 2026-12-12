import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createAssistantMessageEventStream, type Models, type Model, type Api, type Context,
  type SimpleStreamOptions, type AssistantMessage } from '@earendil-works/pi-ai';
import { WorkAuthority, type Binding } from './work-authority.ts';
import { RecoveryLedger, type RecoveryDecision } from './main-recovery.ts';
import {initializeCallWindows,validateCallWindow,callUsage,recordCallWindow,type CallWindow} from '../usage/call-window.ts';
import type {WorkUsageRecord} from '../usage/work-usage.ts';
import {withLiveWorkContext} from '../host/live-stream.ts';

export type MainGrant = { id: string; provider: string; model: string; expiresAt: number; maxCalls: number; window?:CallWindow };
/** Runs just before each Main send; a throw means nothing was sent. A paid route also gets the request (to reserve its
 * worst-case cost) and settle() once the call has ended, with the final call state and the response when there is one. */
export type MainAuth = ((signal?: AbortSignal, request?: {id:string;model:Model<Api>;context:Context}) => Promise<{ apiKey: string; headers?: Record<string, string>; maxTokens?: number }>)
  & {settle?:(id:string,state:string,message?:AssistantMessage)=>void};
/** errorMessage prefix of a provider error that proves the request never left the machine (the connection never opened). */
export const REQUEST_NOT_SENT='request-not-sent: ';
/** A pre-send cut of a Durable transcript; the transcript itself is never rewritten. */
export type AutomaticContextHandoff=Readonly<{schema:1;taskId:string;turn:number;drop:number;messageCount:number;transcriptHash:string}>;
export type MainRequestObserver={requested:(id:string,binding:Binding,context:Context)=>void;
  settled:(id:string,binding:Binding,state:string,message?:AssistantMessage)=>void};
export const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]])) : item)).digest('hex');

function prefixRange(prefix:string):[string,string]|undefined {
  if(!/[^\uFFFF]/.test(prefix))return undefined;
  // SQLite's UTF-8 BINARY index orders by code point, including across the surrogate gap.
  for(let end=prefix.length;end>0;){
    const pair=prefix.codePointAt(end-2);
    const unit=pair!==undefined&&pair>0xFFFF?pair:prefix.charCodeAt(end-1);
    const code=unit>=0xD800&&unit<=0xDFFF?0xFFFD:unit; // Node binds an unpaired surrogate as U+FFFD.
    end-=code>0xFFFF?2:1;
    if(code<0x10FFFF)return [prefix,prefix.slice(0,end)+String.fromCodePoint(code===0xD7FF?0xE000:code+1)];
  }
}

/** Subscription attempts are not API-dollar charges. Unknown sends stay blocked across reopen. */
export class MainJournal {
  private readonly db: DatabaseSync;
  private readonly recovery: RecoveryLedger;
  readonly grant: MainGrant;
  /** Owner-selected host model; the immutable grant remains the accounting pool. */
  readonly model: string;
  private readonly now:()=>number;
  constructor(path: string, grant: MainGrant, now:()=>number=Date.now, model=grant.model) {
    validateCallWindow(grant.window);this.now=now;
    if (!/^[\w-]{1,80}$/.test(grant.id) || !grant.provider || !grant.model ||
      !Number.isSafeInteger(grant.expiresAt) || !Number.isSafeInteger(grant.maxCalls) || grant.maxCalls < 1)
      throw new Error('invalid-main-grant');
    if(typeof model!=='string'||!model.trim()||model.length>160)throw Error('invalid-main-model');
    this.model=model;this.grant = structuredClone(grant);
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, grantId TEXT NOT NULL, hash TEXT NOT NULL,
        state TEXT NOT NULL, response TEXT);
      CREATE INDEX IF NOT EXISTS calls_unresolved ON calls(state) WHERE state IN ('pending','unconfirmed');
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    initializeCallWindows(this.db);
    this.recovery = new RecoveryLedger(this.db, 'calls');
    const policy = JSON.stringify(grant);
    this.db.prepare('INSERT OR IGNORE INTO grants VALUES (?,?)').run(grant.id, policy);
    if (this.db.prepare('SELECT policy FROM grants WHERE id=?').get(grant.id)?.policy !== policy) {
      this.db.close(); throw new Error('main-grant-conflict');
    }
  }
  close(): void { this.db.close(); }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM state WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) as T : undefined;
  }
  put(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value));
  }
  /** Atomically publish a version pointer only if its previously observed value still owns the key. */
  compareAndSwap(key:string,expected:unknown|undefined,value:unknown):boolean {
    const encoded=JSON.stringify(value);
    if(expected===undefined)return this.db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run(key,encoded).changes===1;
    return this.db.prepare('UPDATE state SET value=? WHERE key=? AND value=?').run(encoded,key,JSON.stringify(expected)).changes===1;
  }
  /** Atomic first-writer claim for local tool executions. A crash leaves a pending receipt. */
  claim(key: string, value: unknown): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run(key, JSON.stringify(value)).changes === 1;
  }
  entries<T>(prefix: string): T[] {
    const range=prefixRange(prefix);
    const rows=!prefix?this.db.prepare('SELECT value FROM state ORDER BY rowid').all():range?
      this.db.prepare('SELECT value FROM state WHERE key>=? AND key<? ORDER BY rowid').all(...range):
      this.db.prepare('SELECT value FROM state WHERE substr(key,1,?)=? ORDER BY rowid').all([...prefix].length,prefix);
    return rows.map(row => JSON.parse(String(row.value)) as T);
  }
  /** Latest insertion, independent of key ordering or the query planner. Updates do not reorder entries. */
  latestEntry<T>(prefix: string): T | undefined {
    const range=prefixRange(prefix);
    const row=!prefix?this.db.prepare('SELECT value FROM state ORDER BY rowid DESC LIMIT 1').get():range?
      this.db.prepare('SELECT value FROM state WHERE key>=? AND key<? ORDER BY rowid DESC LIMIT 1').get(...range):
      this.db.prepare('SELECT value FROM state WHERE substr(key,1,?)=? ORDER BY rowid DESC LIMIT 1').get([...prefix].length,prefix);
    return row?JSON.parse(String(row.value)) as T:undefined;
  }
  /** Accepted user turns only, in admission order. Legacy journals have no admission marker;
   * recover only inputs proven by the active pointer or a formal outcome, never all fixed inputs.
   */
  workInputs<T>(workId: string, beforeRevision: number): {revision:number;requestId:string;message:string;origin:'user'|'host-continuation';outcome?:T}[] {
    if(!/^[\w-]{1,80}$/.test(workId)||!Number.isSafeInteger(beforeRevision)||beforeRevision<1)throw Error('invalid-history-scope');
    const prefix='input:conversation:'+workId+':';
    const rows=this.db.prepare(`SELECT i.key,i.value FROM state i LEFT JOIN state a
      ON a.key='accepted:'||substr(i.key,7)
      WHERE i.key>=? AND i.key<? ORDER BY COALESCE(a.rowid,i.rowid)`)
      .all(...prefixRange(prefix)!);
    return rows.flatMap(row=>{
      const [revisionText,requestId,...extra]=String(row.key).slice(prefix.length).split(':');
      const revision=Number(revisionText);
      if(extra.length||!Number.isSafeInteger(revision)||revision<1||revision>=beforeRevision||!requestId)return [];
      const conversation='conversation:'+workId+':'+revision;
      const outcome=this.get<T>('outcome:'+conversation+':'+requestId);
      if(!this.get('accepted:'+conversation+':'+requestId)&&outcome===undefined&&this.get('active:'+conversation)!==requestId)return [];
      return [{revision,requestId,message:(JSON.parse(String(row.value)) as {message:string}).message,
        origin:this.get('continuation-input:'+workId+':'+requestId)?'host-continuation' as const:'user' as const,
        ...(outcome===undefined?{}:{outcome})}];
    });
  }
  fixed(key: string, value: unknown): void {
    const encoded = JSON.stringify(value);
    this.db.prepare('INSERT OR IGNORE INTO state VALUES (?,?)').run(key, encoded);
    if (this.db.prepare('SELECT value FROM state WHERE key=?').get(key)?.value !== encoded) throw new Error('main-state-conflict');
  }
  automaticContextHandoffs(conversation:string):AutomaticContextHandoff[] {
    return this.entries<AutomaticContextHandoff>('automatic-context-handoff:'+conversation+':');
  }
  recordAutomaticContextHandoff(conversation:string,event:AutomaticContextHandoff):void {
    this.fixed('automatic-context-handoff:'+conversation+':'+event.turn,event);
  }
  /** Commit immutable related records together; never take ownership of an outer transaction. */
  fixedBatch(entries:readonly (readonly [string,unknown])[]):void {
    if(this.db.isTransaction)throw Error('main-state-nested-transaction');
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const [key,value] of entries)this.fixed(key,value);
      this.db.exec('COMMIT');
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  calls(): { id: string; state: string }[] {
    return this.db.prepare('SELECT id,state FROM calls ORDER BY rowid').all() as {id: string; state: string}[];
  }
  hasCallWithPrefix(prefix:string):boolean {
    const range=prefixRange(prefix);
    return !!(!prefix?this.db.prepare('SELECT 1 FROM calls LIMIT 1').get():range?
      this.db.prepare('SELECT 1 FROM calls WHERE id>=? AND id<? LIMIT 1').get(...range):
      this.db.prepare('SELECT 1 FROM calls WHERE substr(id,1,?)=? LIMIT 1').get([...prefix].length,prefix));
  }
  /** Work-local unknowns across revisions; shared in-flight pending reservations and unattributed legacy calls still fail closed. */
  unresolvedCalls(workId:string): {id:string;state:string}[] {
    const calls=this.db.prepare("SELECT id,state FROM calls WHERE state IN ('pending','unconfirmed') ORDER BY rowid")
      .all() as {id:string;state:string}[];
    return calls.filter(call=>{
      if(call.state==='pending')return true;
      const owner=this.get<Binding>('call-binding:'+call.id);
      return !owner?.workId||owner.workId===workId;
    });
  }
  /** Work-scoped observations from original receipts, including prior revisions; never billing authority. */
  usageRecords(workId:string):WorkUsageRecord[] {
    return this.db.prepare(`SELECT c.id,c.state,c.response,g.policy,b.value AS binding FROM calls c
      JOIN state b ON b.key='call-binding:'||c.id JOIN grants g ON g.id=c.grantId
      WHERE json_extract(b.value,'$.workId')=? ORDER BY c.rowid`).all(workId).map(row=>{
      const binding=JSON.parse(String(row.binding)),grant=JSON.parse(String(row.policy));
      const message=row.response?JSON.parse(String(row.response)):this.get<{message:AssistantMessage}>('transport:'+row.id)?.message;
      // An SDK transport error can carry initialized zeros without a provider usage receipt.
      const unknownZero=message&&['error','aborted'].includes(message.stopReason)&&
        ['input','output','cacheRead','cacheWrite','totalTokens'].every(key=>message.usage?.[key]===0);
      const timing=this.get<{startedAt:number}>('call-start:'+row.id),end=this.get<{finishedAt:number}>('call-end:'+row.id);
      const identity=this.get<{model?:string;thinking?:string}>('call-identity:'+row.id);
      return {id:String(row.id),route:'main',model:identity?.model??grant.model,thinking:identity?.thinking,role:'main',revision:binding.revision,state:String(row.state),
        usageMode:'incremental',usage:unknownZero?undefined:message?.usage,startedAt:timing?.startedAt,finishedAt:end?.finishedAt};
    });
  }
  /** Local ledger observation, not a provider quota check or permission to send. */
  resources(now=this.now()) {
    const usage=callUsage(this.db,'calls',this.grant,now);
    const unresolved=Number(this.db.prepare("SELECT count(*) AS n FROM calls WHERE state IN ('pending','unconfirmed')").get()?.n);
    return {provider:this.grant.provider,model:this.model,maxCalls:this.grant.maxCalls,...usage,
      expiresAt:this.grant.expiresAt,expired:now>=this.grant.expiresAt,
      unresolved,accountQuota:'not-observed' as const};
  }
  /** Host-only: permits NEW work, never retries this attempt or executes recovered content. */
  reconcile(id: string, decision: RecoveryDecision): void { this.recovery.reconcile(id, decision); }
  recoveryDecisions() { return this.recovery.decisions(); }
  /** Compatibility for verified pre-send evidence. Original attempt remains counted. */
  reconcileNotSent(id: string, evidence: string): void {
    if (!evidence.trim()) throw new Error('reconciliation-evidence-required');
    this.reconcile(id, { outcome: 'not-sent', evidence, executionStopped: true });
  }
  beginInput(conversationKey: string, requestId: string, message: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.fixed('input:' + conversationKey + ':' + requestId, {message});
      const activeKey = 'active:' + conversationKey;
      const active = this.get<string>(activeKey);
      if (active && active !== requestId && !this.get('outcome:' + conversationKey + ':' + active))
        throw new Error('main-prior-request-needs-resume');
      this.fixed('accepted:'+conversationKey+':'+requestId,{accepted:true});
      this.put(activeKey,requestId);this.db.exec('COMMIT');
    } catch (e) { if (this.db.isTransaction) this.db.exec('ROLLBACK');throw e; }
  }
  private reserve(id: string, hash: string, binding: Binding,identity:{model:string;thinking?:string}): AssistantMessage | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM calls WHERE id=?').get(id);
      if (row) {
        if (row.hash !== hash) throw new Error('main-request-conflict');
        if (row.state !== 'completed') throw new Error('main-request-unconfirmed');
        this.db.exec('COMMIT'); return JSON.parse(String(row.response)) as AssistantMessage;
      }
      const now=this.now();
      if (now >= this.grant.expiresAt) throw new Error('main-grant-expired');
      if (this.unresolvedCalls(binding.workId).length)
        throw new Error('main-request-unconfirmed');
      const usage=callUsage(this.db,'calls',this.grant,now);
      if('clockRegressed' in usage&&usage.clockRegressed)throw Error('call-window-clock-regressed');
      if (!usage.remainingCalls) throw new Error('main-call-limit');
      this.db.prepare("INSERT INTO calls VALUES (?,?,?,'pending',NULL)").run(id, this.grant.id, hash);
      recordCallWindow(this.db,id,this.grant,now);
      this.fixed('call-binding:'+id,binding);
      this.fixed('call-identity:'+id,identity);
      this.fixed('call-start:'+id,{startedAt:now});
      this.recovery.started(id);
      this.db.exec('COMMIT'); return undefined;
    } catch (e) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw e; }
  }
  guard(models: Models, authority: WorkAuthority, conversation: string, nextId: () => string, authorize: MainAuth,observer?:MainRequestObserver,
    prepare?:(id:string,binding:Binding,context:Context,supplied?:SimpleStreamOptions)=>{context:Context;supplied?:SimpleStreamOptions}): Models {
    const stream = (model: Model<Api>, context: Context, supplied?: SimpleStreamOptions) => {
      const binding = authority.current(conversation);
      supplied?.signal?.throwIfAborted();
      if (model.provider !== this.grant.provider || model.id !== this.model || supplied?.deferred)
        throw new Error('main-model-not-granted');
      const id = nextId();
      if(prepare){const effective=prepare(id,binding,context,supplied);context=effective.context;supplied=effective.supplied;}
      const { signal: _signal, apiKey: _key, headers: _headers, ...settings } = supplied ?? {};
      const hash = digest({ model, context, settings, binding, grant: this.grant.id });
      const old = this.reserve(id, hash, binding,{model:model.id,thinking:supplied?.reasoning});
      const outgoing = createAssistantMessageEventStream();
      const finish = (m: AssistantMessage) => {
        if (m.stopReason === 'pending') throw new Error('pending-result');
        if (m.stopReason === 'error' || m.stopReason === 'aborted') outgoing.push({ type: 'error', reason: m.stopReason, error: m });
        else outgoing.push({ type: 'done', reason: m.stopReason, message: m });
        outgoing.end(m);
      };
      if (old) { finish(old); return outgoing; }
      void (async () => {
        let sent = false,provenNotSent=false;
        try {
          observer?.requested(id,binding,context);
          const auth = await authorize(supplied?.signal,{id,model,context});
          authority.assertCurrent(binding); supplied?.signal?.throwIfAborted();
          if(this.now()>=this.grant.expiresAt)throw Error('main-grant-expired');
          sent = true;
          const incoming = withLiveWorkContext(binding.workId, () =>
            models.streamSimple(model, context, { ...supplied, ...auth, maxRetries: 0, deferred: false }));
          for await (const event of incoming) if (event.type !== 'done' && event.type !== 'error') outgoing.push(event);
          const message = await incoming.result();
          this.fixed('transport:'+id,{message});
          // Only the local connection sets this, after it saw the TCP connection never open (no byte left the machine).
          provenNotSent=message.stopReason==='error'&&message.provider===model.provider&&!!message.errorMessage?.startsWith(REQUEST_NOT_SENT);
          if (!['stop','toolUse','length'].includes(message.stopReason) || message.model !== model.id ||
            message.provider !== model.provider || !Number.isFinite(message.usage.totalTokens) || message.usage.totalTokens < 0)
            throw new Error('main-response-unconfirmed');
          this.db.prepare("UPDATE calls SET state='completed',response=? WHERE id=?").run(JSON.stringify(message), id);
          authority.assertCurrent(binding); finish(message);
        } catch (error) {
          // Why a call never left (for example the quota reserve), so the stopped turn can say so plainly.
          if(!sent)try{this.fixed('call-refusal:'+id,String((error as Error)?.message??error).slice(0,200));}catch{/* first reason kept */}
          this.db.prepare("UPDATE calls SET state=? WHERE id=? AND state='pending'")
            .run(sent&&!provenNotSent ? 'unconfirmed' : 'not-started', id);
          finish({ role: 'assistant', api: model.api, provider: model.provider, model: model.id,
            content: [], stopReason: 'error', errorMessage: provenNotSent ? 'main-request-not-sent' : sent ? 'main-request-unconfirmed' : 'main-admission-denied', timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
        } finally { this.fixed('call-end:'+id,{finishedAt:this.now()});this.recovery.settled(id);
          if(authorize.settle){const row=this.db.prepare('SELECT state FROM calls WHERE id=?').get(id);
            try{authorize.settle(id,String(row?.state),this.get<{message:AssistantMessage}>('transport:'+id)?.message);}catch{/* the ledger keeps the reservation */}}
          if(observer){const row=this.db.prepare('SELECT state FROM calls WHERE id=?').get(id);
            observer.settled(id,binding,String(row?.state),this.get<{message:AssistantMessage}>('transport:'+id)?.message);}
        }
      })();
      return outgoing;
    };
    return new Proxy(models, { get(target, key) {
      if (key === 'getModel') return target.getModel.bind(target);
      if (key === 'streamSimple') return stream;
      if (key === 'completeSimple') return (m: Model<Api>, c: Context, o?: SimpleStreamOptions) => stream(m,c,o).result();
      throw new Error('main-model-operation-denied');
    } });
  }
}

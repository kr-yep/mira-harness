import {DatabaseSync,type StatementSync} from 'node:sqlite';
import {existsSync,lstatSync,realpathSync,mkdirSync} from 'node:fs';
import {resolve,dirname,basename,sep} from 'node:path';
import {digest} from '../main/main-journal.ts';

export type MemoryAccess={scopes:string[];dataClasses:('public'|'private'|'restricted')[]};
/** `personal`: the owner's personal memory book for the local Main (owner 2026-11-29). Mira may record what the user
 * tells her directly (quoting the user's words), a capped brief enters each conversation once, and per-turn keyword
 * recall adds up to three related entries. Any Main the owner selects gets it, cloud ones too (owner 2026-12-02). */
export type MemoryOptions=MemoryAccess&{file:string;personal?:boolean};
export type MemorySource={kind:'user-message'|'source-excerpt';ref:string;hash:string;quote:string};
export type ContextRecord={id:string;version:number;scope:string;kind:'preference'|'policy'|'fact'|'decision'|'hypothesis';
  title:string;statement:string;conditions:string;topics:string[];origin:'user-statement'|'source-observation'|'assistant-inference';
  status:'active'|'candidate'|'retracted';dataClass:'public'|'private'|'restricted';source:MemorySource;
  verification:'reported'|'source-checked';capturedAt:number;assertedAt:null;reason:string};
export type MemoryWrite=Omit<ContextRecord,'version'|'verification'|'capturedAt'|'assertedAt'>&{expectedVersion:number};
/** Host-only dependency manifest. No source text or memory bodies. */
export type MemoryView={hash:string;entries:{id:string;version:number;hash:string}[]};
export type MemoryViewReceipt={hash:string;entries?:MemoryView['entries']};
export function memoryViewExtends(previous:MemoryViewReceipt|undefined,current:MemoryView):boolean{
  if(!previous)return false;
  if(previous.hash===current.hash)return true;
  if(!Array.isArray(previous.entries))return false; // Legacy hashes cannot prove an additive change.
  const entries=new Map(current.entries.map(entry=>[entry.id,entry]));
  const oldIds=new Set(previous.entries.map(entry=>entry.id));
  // A newly visible record already at v2+ may retract a source present in old user text.
  // Without that provenance graph, absence from the old manifest is not proof of independence.
  return current.entries.every(entry=>oldIds.has(entry.id)||entry.version===1)&&
    previous.entries.every(old=>{const next=entries.get(old.id);return next?.version===old.version&&next.hash===old.hash;});
}
// Common function bigrams that would make unrelated entries match.
const RECALL_STOP=new Set(['什麼','怎麼','我們','你們','他們','一下','可以','這個','那個','有沒','沒有','是不','不是','我的','你的','一個','的時','時候','就是','還是','如果','因為','所以','然後','現在','今天','幫我','請問','一些','知道','覺得','是什','麼事','有什','嗎？']);
/** Recall terms: overlapping bigrams inside runs of CJK characters, plus lowercase Latin words and numbers. */
export function recallTerms(text:string):string[]{
  const out:string[]=[];
  for(const run of text.toLocaleLowerCase().match(/[㐀-鿿豈-﫿]+|[a-z0-9][a-z0-9_.-]*/g)??[]){
    if(/^[a-z0-9]/.test(run)){if(run.length>1)out.push(run);continue;}
    for(let i=0;i+1<run.length;i++){const b=run.slice(i,i+2);if(!RECALL_STOP.has(b))out.push(b);}
  }
  return out;
}
const localDate=(ms:number)=>{const d=new Date(ms),p=(n:number)=>String(n).padStart(2,'0');return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;};
// Whose words an entry holds, as the memory page labels it: the model must not present its own inference as the user's.
const byOf=(record:{origin:string})=>record.origin==='user-statement'?'你說的':'Mira 記的';
const id=(value:unknown)=>{if(typeof value!=='string'||!/^[\w:-]{1,120}$/.test(value))throw Error('invalid-memory-id');};
const text=(value:unknown,max:number)=>typeof value==='string'&&value.trim().length>0&&Buffer.byteLength(value)<=max;
const canonical=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
export function personalMemoryKey(memory:MemoryOptions|undefined):string|undefined{
  if(memory?.personal!==true)return undefined;
  return digest({file:canonical(resolve(memory.file)),scopes:[...memory.scopes].sort(),dataClasses:[...memory.dataClasses].sort()});
}
export function assertMemoryLocation(filename:string,workspaceRoot?:string){
  const path=resolve(filename);let parent=dirname(path);const tail:string[]=[];
  while(!existsSync(parent)){tail.unshift(basename(parent));parent=dirname(parent);}
  if(canonical(resolve(realpathSync(parent),...tail))!==canonical(dirname(path)))throw Error('unsafe-memory-location');
  if(existsSync(path)){const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw Error('unsafe-memory-location');}
  if(workspaceRoot){const root=canonical(realpathSync(resolve(workspaceRoot))),file=canonical(path);
    if(file===root||file.startsWith(root+sep))throw Error('memory-must-be-outside-workspace');}
}
function accessCheck(access:MemoryAccess){
  if(!access||!Array.isArray(access.scopes)||!access.scopes.length||access.scopes.length>32||new Set(access.scopes).size!==access.scopes.length||
    !Array.isArray(access.dataClasses)||!access.dataClasses.length||access.dataClasses.some(value=>!['public','private','restricted'].includes(value)))throw Error('invalid-memory-access');
  access.scopes.forEach(id);
}
const visible=(record:Pick<ContextRecord,'scope'|'dataClass'>,access:MemoryAccess)=>access.scopes.includes(record.scope)&&access.dataClasses.includes(record.dataClass);
function validate(input:MemoryWrite){
  id(input?.id);id(input.scope);
  if(!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<0||
    !['preference','policy','fact','decision','hypothesis'].includes(input.kind)||!text(input.title,240)||!text(input.statement,8192)||
    !text(input.conditions,2048)||!text(input.reason,2048)||!Array.isArray(input.topics)||input.topics.length>8||input.topics.some(topic=>!text(topic,120))||
    !['user-statement','source-observation','assistant-inference'].includes(input.origin)||!['active','candidate','retracted'].includes(input.status)||
    !['public','private','restricted'].includes(input.dataClass)||!input.source||!['user-message','source-excerpt'].includes(input.source.kind)||
    !text(input.source.ref,512)||!text(input.source.quote,8192)||!/^[a-f0-9]{64}$/.test(input.source.hash))throw Error('invalid-memory-record');
  if(input.origin==='user-statement'&&input.source.kind!=='user-message')throw Error('memory-origin-mismatch');
  // An inference written from the user's own quoted words may be active (owner 2026-11-29: no confirmation queue).
  if(input.status==='active'&&input.origin!=='user-statement'&&!(input.origin==='assistant-inference'&&input.source.kind==='user-message'))
    throw Error('memory-candidate-requires-review');
  if(input.status==='retracted'&&input.source.kind!=='user-message')throw Error('memory-retraction-needs-user-source');
}

/** Host-owned, source-backed user memory. Never a permission or spending ledger.
 * Work-state reducers and scoped Learn candidates retain their existing owners.
 */
export class ContextMemory {
  private readonly db:DatabaseSync;
  private readonly dataVersion:StatementSync;
  private readonly recordsCache=new Map<string,{version:number;records:ContextRecord[]}>();
  private closed=false;
  constructor(filename:string){
    assertMemoryLocation(filename);mkdirSync(dirname(resolve(filename)),{recursive:true});this.db=new DatabaseSync(filename);
    try{const version=this.db.prepare('PRAGMA user_version').get()?.user_version;if(version!==0&&version!==1)throw Error('unsupported-context-memory-schema');
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS context_records(id TEXT PRIMARY KEY,version INTEGER NOT NULL,scope TEXT NOT NULL,dataClass TEXT NOT NULL,record TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS context_versions(id TEXT NOT NULL,version INTEGER NOT NULL,record TEXT NOT NULL,PRIMARY KEY(id,version));
        CREATE TABLE IF NOT EXISTS context_operations(id TEXT PRIMARY KEY,hash TEXT NOT NULL,receipt TEXT NOT NULL);
        PRAGMA user_version=1;`);
      this.dataVersion=this.db.prepare('PRAGMA data_version');
    }catch(error){this.db.close();throw error;}
  }
  close(){if(!this.closed){this.db.close();this.recordsCache.clear();this.closed=true;}}
  private all(access:MemoryAccess):ContextRecord[]{
    accessCheck(access);
    const scopes=[...access.scopes].sort(),dataClasses=[...new Set(access.dataClasses)].sort();
    const key=JSON.stringify([scopes,dataClasses]),version=Number(this.dataVersion.get()?.data_version);
    const cached=this.recordsCache.get(key);
    if(cached?.version===version)return [...cached.records];
    const records=this.db.prepare(`SELECT record FROM context_records WHERE scope IN (${scopes.map(()=>'?').join(',')})
      AND dataClass IN (${dataClasses.map(()=>'?').join(',')}) ORDER BY id`).all(...scopes,...dataClasses)
      .map(row=>JSON.parse(String(row.record)) as ContextRecord);
    this.recordsCache.set(key,{version,records});return [...records];
  }
  fingerprint(access:MemoryAccess){return digest(this.all(access));}
  /** Active entries as the welcome page's reminder reader needs them (src/runtime/main/reminders.ts). */
  // capturedAt is the time of the latest version, so a title edit or an appended correction would move 「明天」 or a
  // one-off 「週三」 to a later day (review 2026-11-29). The anchor is the earliest version in the unbroken run whose
  // statement the current one starts with: the time the words were first said. A rewritten statement starts again.
  reminderSources(access:MemoryAccess){
    return this.all(access).filter(r=>r.status==='active').map(({id,title,statement,topics,origin,capturedAt,kind,version})=>{
      let said=capturedAt;
      if(version>1){
        const rows=this.db.prepare('SELECT record FROM context_versions WHERE id=? AND version<? ORDER BY version DESC').all(id,version);
        for(const row of rows){const old=JSON.parse(String(row.record)) as ContextRecord;
          if(old.status!=='active'||!statement.startsWith(old.statement))break;said=old.capturedAt;}
      }
      return {id,title,statement,topics:[...topics],origin,capturedAt:said,kind};
    });
  }
  snapshot(access:MemoryAccess):MemoryView{
    const records=this.all(access);
    return {hash:digest(records),entries:records.map(record=>({id:record.id,version:record.version,hash:digest(record)}))};
  }
  /** Host-only: obsolete sources needed to remove quotations from carried work history.
   * Missing/tampered legacy provenance returns undefined, never an empty proof of safety.
   */
  invalidatedSources(access:MemoryAccess,previous:MemoryViewReceipt|undefined):MemorySource[]|undefined{
    if(!previous?.entries)return undefined;
    const current=this.all(access),byId=new Map(current.map(record=>[record.id,record]));
    for(const old of previous.entries){
      if(!byId.has(old.id))return undefined;
      const row=this.db.prepare('SELECT record FROM context_versions WHERE id=? AND version=?').get(old.id,old.version);
      if(!row||digest(JSON.parse(String(row.record)))!==old.hash)return undefined;
    }
    const seen=new Map(previous.entries.map(entry=>[entry.id,entry]));
    const sources:MemorySource[]=[];let changed=false;
    for(const record of current){
      const old=seen.get(record.id);
      if(old?.hash===digest(record)||(!old&&record.version===1))continue;
      if(record.version<=(old?.version??0))return undefined;
      const rows=this.db.prepare('SELECT record FROM context_versions WHERE id=? AND version<? ORDER BY version')
        .all(record.id,record.version);
      if(rows.length!==record.version-1)return undefined;changed=true;
      // A memory-page edit never came from a conversation, so there is nothing of it to remove from history.
      for(const row of rows){const source=(JSON.parse(String(row.record)) as ContextRecord).source;if(source.ref!=='owner-memory-page')sources.push(source);}
    }
    // A change whose earlier versions all came from the memory page has nothing to remove: an empty list, not unknown.
    return changed?sources:undefined;
  }
  get(recordId:string,access:MemoryAccess,includeRetracted=false):ContextRecord{
    id(recordId);accessCheck(access);const row=this.db.prepare('SELECT record FROM context_records WHERE id=?').get(recordId);
    const record=row?JSON.parse(String(row.record)) as ContextRecord:undefined;
    if(!record||!visible(record,access)||(!includeRetracted&&record.status==='retracted'))throw Error('memory-not-in-scope');return record;
  }
  /** Internal/host history lookup for deterministic mutation replay; not exposed as a model read tool. */
  version(recordId:string,version:number,access:MemoryAccess):ContextRecord{
    this.get(recordId,access,true);
    if(!Number.isSafeInteger(version)||version<1)throw Error('stale-memory-version');
    const row=this.db.prepare('SELECT record FROM context_versions WHERE id=? AND version=?').get(recordId,version);
    if(!row)throw Error('stale-memory-version');return JSON.parse(String(row.record)) as ContextRecord;
  }
  search(access:MemoryAccess,query='',offset=0,limit=20,includeCandidates=false,includeRetracted=false,newestFirst=false){
    if(typeof query!=='string'||Buffer.byteLength(query)>400||!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>40)throw Error('invalid-memory-query');
    const terms=query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    const records=this.all(access).filter(record=>{
      if(!(record.status==='active'||(includeCandidates&&record.status==='candidate')||(includeRetracted&&record.status==='retracted')))return false;
      if(!terms.length)return true;
      const text=[record.title,record.statement,record.conditions,...record.topics].join('\n').toLocaleLowerCase();
      return terms.every(term=>text.includes(term));
    });
    // The owner panel lists the newest first, so a note Mira just saved is at the top (2026-12-02).
    if(newestFirst)records.sort((a,b)=>(b.capturedAt??0)-(a.capturedAt??0));
    return {total:records.length,offset,nextOffset:offset+limit<records.length?offset+limit:null,
      items:records.slice(offset,offset+limit).map(({id,version,scope,kind,title,conditions,topics,origin,status})=>({id,version,scope,kind,title,conditions,topics:[...topics],origin,status}))};
  }
  /** Owner inspection, separate from model retrieval. Body only for the selected current record;
   * older bodies require an explicit version read. One SQLite snapshot keeps the detail coherent.
   */
  inspect(recordId:string,access:MemoryAccess,offset=0){
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('invalid-memory-query');
    this.db.exec('BEGIN');
    try{
      const current=this.get(recordId,access,true);
      const total=Number(this.db.prepare('SELECT count(*) AS n FROM context_versions WHERE id=?').get(recordId)?.n);
      const items=this.db.prepare('SELECT record FROM context_versions WHERE id=? ORDER BY version DESC LIMIT 20 OFFSET ?')
        .all(recordId,offset).map(row=>{const {version,status,capturedAt,reason}=JSON.parse(String(row.record)) as ContextRecord;return {version,status,capturedAt,reason};});
      this.db.exec('COMMIT');return {current,history:{total,offset,nextOffset:offset+20<total?offset+20:null,items}};
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  obligations(access:MemoryAccess,maxBytes=16384){
    const records=this.all(access).filter(record=>record.status==='active'&&['policy','preference'].includes(record.kind));
    if(Buffer.byteLength(JSON.stringify(records))>maxBytes)throw Error('memory-obligations-exceed-context-budget');return structuredClone(records);
  }
  write(operationId:string,input:MemoryWrite,access:MemoryAccess,expectedFingerprint?:string){
    if(!text(operationId,240))throw Error('invalid-memory-operation');accessCheck(access);validate(input);
    if(!visible(input,access))throw Error('memory-not-in-scope');
    const content={id:input.id,scope:input.scope,kind:input.kind,title:input.title,statement:input.statement,conditions:input.conditions,
      topics:input.topics,origin:input.origin,status:input.status,dataClass:input.dataClass,reason:input.reason,
      source:{kind:input.source.kind,ref:input.source.ref,hash:input.source.hash,quote:input.source.quote}};
    const hash=digest({...content,expectedVersion:input.expectedVersion});this.db.exec('BEGIN IMMEDIATE');
    try{
      const prior=this.db.prepare('SELECT hash,receipt FROM context_operations WHERE id=?').get(operationId);
      if(prior){if(prior.hash!==hash)throw Error('memory-operation-conflict');this.db.exec('COMMIT');return JSON.parse(String(prior.receipt)) as {id:string;version:number;status:ContextRecord['status'];viewHash:string;view?:MemoryView};}
      if(expectedFingerprint!==undefined&&this.fingerprint(access)!==expectedFingerprint)throw Error('memory-view-changed');
      const row=this.db.prepare('SELECT record FROM context_records WHERE id=?').get(input.id),old=row?JSON.parse(String(row.record)) as ContextRecord:undefined;
      if(old&&(!visible(old,access)||old.scope!==input.scope||old.dataClass!==input.dataClass))throw Error('memory-scope-change-denied');
      if((old?.version??0)!==input.expectedVersion)throw Error('stale-memory-version');
      if(old?.origin==='user-statement'&&input.origin!=='user-statement')throw Error('source-cannot-replace-user-memory');
      if(!old&&input.status==='retracted')throw Error('memory-not-found');
      const record:ContextRecord={...content,version:input.expectedVersion+1,verification:input.origin==='source-observation'?'source-checked':'reported',capturedAt:Date.now(),assertedAt:null};
      const raw=JSON.stringify(record);
      this.db.prepare('INSERT INTO context_versions VALUES (?,?,?)').run(record.id,record.version,raw);
      this.db.prepare('INSERT INTO context_records VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,record=excluded.record')
        .run(record.id,record.version,record.scope,record.dataClass,raw);
      // data_version only changes for commits from other connections.
      this.recordsCache.clear();
      const view=this.snapshot(access);
      const receipt={id:record.id,version:record.version,status:record.status,viewHash:view.hash,view};
      this.db.prepare('INSERT INTO context_operations VALUES (?,?,?)').run(operationId,hash,JSON.stringify(receipt));
      this.db.exec('COMMIT');return receipt;
    }catch(error){this.recordsCache.clear();if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  /** Personal brief: standing preferences and policies first, with space reserved for recent context. */
  brief(access:MemoryAccess,maxBytes=4500){
    const isCore=(r:ContextRecord)=>r.kind==='preference'||r.kind==='policy';
    const core:ContextRecord[]=[],recent:ContextRecord[]=[];
    for(const record of this.all(access).filter(r=>r.status==='active').sort((a,b)=>b.capturedAt-a.capturedAt)){
      (isCore(record)?core:recent).push(record);
    }
    const format=(record:ContextRecord)=>({id:record.id,layer:isCore(record)?'core' as const:'recent' as const,by:byOf(record),title:record.title,
      statement:record.statement.length>400?record.statement.slice(0,400)+'…':record.statement,noted:localDate(record.capturedAt)});
    const corePicked=[],recentPicked=[],coreOverflow=[];
    let bytes=2;
    const coreCap=Math.floor(maxBytes*0.6);
    for(const record of core){
      const item=format(record),size=Buffer.byteLength(JSON.stringify(item))+1;
      if(bytes+size<=coreCap){corePicked.push(item);bytes+=size;}
      else coreOverflow.push({item,size});
    }
    for(const record of recent){
      const item=format(record),size=Buffer.byteLength(JSON.stringify(item))+1;
      if(bytes+size>maxBytes)break;
      recentPicked.push(item);bytes+=size;
    }
    for(const {item,size} of coreOverflow){
      if(bytes+size>maxBytes)break;
      corePicked.push(item);bytes+=size;
    }
    return [...corePicked,...recentPicked];
  }
  /** Keyword recall over active records (BM25 on Chinese bigrams and Latin words), at most `limit` entries scoring at
   * least 85% of the best one. Used for per-turn context only; never evidence by itself. */
  recall(access:MemoryAccess,query:string,limit=3,exclude:ReadonlySet<string>=new Set()){
    if(typeof query!=='string')throw Error('invalid-memory-query');
    const records=this.all(access).filter(r=>r.status==='active'&&!exclude.has(r.id));
    const q=[...new Set(recallTerms(query))];if(!q.length||!records.length)return [];
    const docs=records.map(r=>recallTerms([r.title,r.statement,r.conditions,...r.topics].join('\n')));
    const avg=docs.reduce((n,d)=>n+d.length,0)/docs.length||1;
    const df=new Map(q.map(t=>[t,docs.filter(d=>d.includes(t)).length]));
    const scored=records.map((record,i)=>{const d=docs[i]!;let score=0;
      for(const t of q){const f=d.filter(x=>x===t).length;if(!f)continue;const n=df.get(t)!;
        score+=Math.log(1+(records.length-n+0.5)/(n+0.5))*f*2.2/(f+1.2*(0.25+0.75*d.length/avg));}
      return {record,score};}).filter(s=>s.score>0).sort((a,b)=>b.score-a.score);
    if(!scored.length)return [];const top=scored[0]!.score;
    return scored.filter(s=>s.score>=top*0.85).slice(0,limit).map(({record})=>({id:record.id,by:byOf(record),title:record.title,
      statement:record.statement.length>400?record.statement.slice(0,400)+'…':record.statement,noted:localDate(record.capturedAt)}));
  }
  /** Owner edit or delete from the memory page (a user action, so the record becomes a user statement). Deletion is a
   * retraction: it leaves active retrieval; history stays in the file. */
  /** The owner's own edit from the memory page. seenVersion is the version the page showed: a newer one refuses the
   * edit instead of overwriting a change the owner has not seen. */
  ownerEdit(operationId:string,recordId:string,change:{title?:string;statement?:string;remove?:boolean},access:MemoryAccess,seenVersion?:number){
    const current=this.get(recordId,access);
    if(seenVersion!==undefined&&current.version!==seenVersion)throw Error('memory-edit-stale');
    if(current.status==='retracted')throw Error('memory-edit-stale');
    // The record's own limits, in bytes as validate() counts them, so a long Chinese edit gets this plain refusal and
    // not invalid-memory-record (final review 2026-11-29). The quote of an edit is its statement, so the same bound.
    for(const [value,max] of [[change.title,240],[change.statement,8192]] as const)if(value!==undefined&&(!value.trim()||Buffer.byteLength(value.trim())>max))throw Error('invalid-memory-edit');
    const title=change.title?.trim()||current.title,statement=change.statement?.trim()||current.statement;
    const quote=change.remove?'（使用者在記憶頁刪除這則）':statement;
    return this.write(operationId,{...current,expectedVersion:current.version,title,statement,origin:'user-statement',
      status:change.remove?'retracted':'active',reason:change.remove?'owner removed it on the memory page':'owner edited it on the memory page',
      source:{kind:'user-message',ref:'owner-memory-page',hash:digest(quote),quote}},access);
  }
  /** Local host export includes history; retraction is not complete erasure. Never auto-forward this packet. */
  export(access:MemoryAccess){
    this.db.exec('BEGIN');
    try{
      const packet={schemaVersion:1,records:this.all(access).map(current=>({current:structuredClone(current),versions:this.db.prepare('SELECT record FROM context_versions WHERE id=? ORDER BY version')
        .all(current.id).map(row=>JSON.parse(String(row.record)) as ContextRecord)}))};
      this.db.exec('COMMIT');return packet;
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
}

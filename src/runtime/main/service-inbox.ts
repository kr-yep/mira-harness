import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { hostname } from 'node:os';
import type { Binding } from './work-authority.ts';
import type { MainOutcome } from './main.ts';
import { validateImageRefs, type PastedImageRef } from '../knowledge/pasted-images.ts';
import { isPermissionMode, type PermissionMode } from '../host/permission-policy.ts';

export type InboxInput = { conversationId:string; clientRequestId:string; binding:Binding; message:string;attachments?:readonly InboxAttachmentSelection[];
  images?:readonly PastedImageRef[];
  rerunOf?:string;
  /** Trusted service callback only, never decoded from an HTTP/model payload. Runs under the inbox writer. */
  executionGate?:()=>BranchActivation };
export type BranchSpec={sourceConversationId:string;sourceWorkId:string;cutoffRequestId:string;cutoffSequence:number;cutoffRevision:number;
  carried:Array<{requestId:string;sequence:number;revision:number;messageSha256:string}>;project?:ConversationProject;sourceCursor:number};
export type BranchActionRef={workId:string;kind:'request'|'call'|'worker'|'publication'|'check'|'document';id:string;state:string;receiptHash:string};
export type BranchActivation={sources:Array<{workId:string;revision:number;receiptHash:string}>;actions:BranchActionRef[]};
export type ConversationBranch={conversationId:string;creationId:string;spec:BranchSpec;draftText:string;draftSha256:string;
  activatedRequestId:string|null;activation:BranchActivation|null};
export type BranchInputRef=Pick<InboxRequest,'id'|'sequence'|'conversationId'|'binding'|'state'|'route'|'routedFrom'>;
export type ProjectRoute={conversationId:string;requestId:string;project:ConversationProject;contextId?:string};
export type InboxRequest = InboxInput & { id:string; sequence:number; state:'queued'|'running'|'routed'|MainOutcome['state']; outcome?:MainOutcome;
  route?:ProjectRoute;routedFrom?:string;attachmentManifest?:InboxAttachmentManifest };
export type InboxClaim = { request:InboxRequest; executorId:string; token:string };
export type InboxEvent = { sequence:number; conversationId:string; requestId:string; kind:'submitted'|'started'|'settled'|'paused'|'resumed'|'routed'|'source-invalidated'; data:InboxRequest; at:number };
export type ConversationProject={id:string;profileHash:string};
export type ServiceConversation={sequence:number;id:string;workId:string;title:string;project?:ConversationProject;pinned?:boolean;topic?:string};
/** What the namer needs: the first message, the first reply, and whether the current title is still the automatic one. */
export type UnlabeledConversation={id:string;title:string;first:string;reply:string;replaceTitle:boolean};
export function conversationSearchTerms(query:string){
  if(typeof query!=='string'||query.length>200||/[\x00-\x1f\x7f]/.test(query))throw Error('invalid-conversation-query');
  return [...new Set(query.trim().replace(/[A-Z]/g,c=>c.toLowerCase()).split(/\s+/).filter(Boolean))];
}
/** Host-verified Knowledge reference. Inbox never opens paths or verifies bytes. */
export type InboxKnowledgeBlob=Readonly<{kind?:never;datasetId:string;sourceId:string;version:number;hash:string}>;
export type InboxDocumentBlob=Readonly<{kind:'document';id:string;version:1;hash:string;policyHash:string}>;
export type InboxFileBlob=InboxKnowledgeBlob|InboxDocumentBlob;
export function isDocumentBlob(blob:InboxFileBlob):blob is InboxDocumentBlob{return Object.getOwnPropertyDescriptor(blob,'kind')?.value==='document';}
export type InboxFileDraftInput={conversationId:string;clientUploadId:string;name:string;format:string;
  observedMediaType:string|null;sha256:string;byteLength:number;blob:InboxFileBlob};
export type InboxFileMetadata=Readonly<InboxFileDraftInput & {uploadId:string;workId:string;project?:Readonly<ConversationProject>}>;
export type InboxFileDraft=InboxFileMetadata & {status:'draft'|'accepted'|'discarded'|'withdrawn';revision:number};
export type InboxAttachmentSelection=Readonly<{uploadId:string;sha256:string}>;
export type InboxAttachmentManifest=Readonly<{hash:string;items:readonly InboxFileMetadata[]}>;
export type InboxAttachmentAvailability={uploadId:string;status:InboxFileDraft['status'];revision:number;available:boolean};
export type InboxFileWithdrawalProof=Readonly<{transitionId:string;fromRevision:number;toRevision:number}>;
export type InboxWithdrawalRoot=Readonly<{requestId:string;binding:Binding;messageHash:string;state:'queued'|'running'}>;
export type InboxWithdrawalResolution=Readonly<{requestId:string;disposition:'queued'|'not-resumed';evidenceHash:string}>;
/** Durable host intent and receipt. Proof is not WorkAuthority verification. */
export type InboxFileWithdrawal=Readonly<{operationId:string;conversationId:string;uploadId:string;expectedFileRevision:number;
  sha256:string;workId:string;project?:Readonly<ConversationProject>;wasPaused:boolean;affectedRoots?:readonly InboxWithdrawalRoot[];
  state:'pending'|'completed';proof?:InboxFileWithdrawalProof}>;
type WithdrawalRow={operationId:string;conversationId:string;uploadId:string;workId:string;intent:string;proof:string|null};
const withdrawalResult=(row:WithdrawalRow):InboxFileWithdrawal=>({...JSON.parse(row.intent),state:row.proof===null?'pending':'completed',
  ...(row.proof===null?{}:{proof:JSON.parse(row.proof)})});
const digest=/^[a-f0-9]{64}$/;
const safeFileId=(value:unknown)=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(value)&&
  !['__proto__','prototype','constructor'].includes(value);
// Match KnowledgeBase.identifier; references are values, never object property keys.
const safeBlobId=(value:unknown)=>typeof value==='string'&&value.length<=80&&
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)&&!value.includes('..');
function exactFileObject(value:unknown,keys:string[]):value is Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return false;
  const own=Reflect.ownKeys(value);
  return own.length===keys.length&&own.every(key=>typeof key==='string'&&keys.includes(key)&&
    Object.getOwnPropertyDescriptor(value,key)?.get===undefined&&Object.getOwnPropertyDescriptor(value,key)?.set===undefined);
}
const plainFileText=(value:unknown,max:number)=>typeof value==='string'&&value.length<=max&&!/[\x00-\x1f\x7f-\x9f]/.test(value);
function canonicalFile(input:InboxFileDraftInput):InboxFileDraftInput{
  if(!exactFileObject(input,['conversationId','clientUploadId','name','format','observedMediaType','sha256','byteLength','blob'])||
    !safeFileId(input.conversationId)||!safeFileId(input.clientUploadId)||!plainFileText(input.name,240)||!input.name.trim()||/[\\/]/.test(input.name)||
    input.name==='.'||input.name==='..'||!plainFileText(input.format,13)||!/^\.[a-z0-9]{1,12}$/.test(input.format)||
    !(input.observedMediaType===null||plainFileText(input.observedMediaType,160))||typeof input.sha256!=='string'||!digest.test(input.sha256)||
    !Number.isSafeInteger(input.byteLength)||input.byteLength<0)throw Error('invalid-file-draft');
  const blob=input.blob;
  let canonicalBlob:InboxFileBlob;
  if(blob&&isDocumentBlob(blob)){
    if(!exactFileObject(blob,['kind','id','version','hash','policyHash'])||!safeFileId(blob.id)||blob.version!==1||input.format!=='.pdf'||
      typeof blob.hash!=='string'||!digest.test(blob.hash)||blob.hash!==input.sha256||typeof blob.policyHash!=='string'||!digest.test(blob.policyHash))throw Error('invalid-file-draft');
    canonicalBlob={kind:'document',id:blob.id,version:1,hash:blob.hash,policyHash:blob.policyHash};
  }else{
    if(!exactFileObject(blob,['datasetId','sourceId','version','hash'])||!safeBlobId(blob.datasetId)||!safeBlobId(blob.sourceId)||
      !Number.isSafeInteger(blob.version)||blob.version<1||typeof blob.hash!=='string'||!digest.test(blob.hash)||blob.hash!==input.sha256)throw Error('invalid-file-draft');
    canonicalBlob={datasetId:blob.datasetId,sourceId:blob.sourceId,version:blob.version,hash:blob.hash};
  }
  return {conversationId:input.conversationId,clientUploadId:input.clientUploadId,name:input.name,format:input.format,
    observedMediaType:input.observedMediaType,sha256:input.sha256,byteLength:input.byteLength,
    blob:canonicalBlob};
}
/** Validate without rewriting old property order or manifest bytes. */
export function assertInboxFileMetadata(file:InboxFileMetadata):void{
  const keys=['conversationId','clientUploadId','name','format','observedMediaType','sha256','byteLength','blob','uploadId','workId',
    ...(Object.hasOwn(file??{},'project')?['project']:[])];
  if(!exactFileObject(file,keys)||!safeFileId(file.uploadId)||!safeFileId(file.workId))throw Error('invalid-file-metadata');
  if(file.project!==undefined&&!exactFileObject(file.project,['id','profileHash']))throw Error('invalid-file-metadata');
  const {uploadId:_upload,workId:_work,project:_project,...input}=file;canonicalFile(input);validateProject(file.project);
}
export function assertInboxAttachmentManifest(manifest:InboxAttachmentManifest):void{
  if(!exactFileObject(manifest,['hash','items'])||!Array.isArray(manifest.items)||!manifest.items.length||manifest.items.length>16||
    Object.getPrototypeOf(manifest.items)!==Array.prototype||typeof manifest.hash!=='string')throw Error('corrupt-inbox-attachment-manifest');
  const keys=Reflect.ownKeys(manifest.items);
  if(keys.length!==manifest.items.length+1||!keys.includes('length'))throw Error('corrupt-inbox-attachment-manifest');
  // Validate data descriptors and exact metadata BEFORE JSON hashing. A caller's
  // getter/toJSON must not execute while an invalid manifest is being rejected.
  for(let i=0;i<manifest.items.length;i++){
    const descriptor=Object.getOwnPropertyDescriptor(manifest.items,String(i));
    if(!descriptor||!('value' in descriptor))throw Error('corrupt-inbox-attachment-manifest');
    assertInboxFileMetadata(descriptor.value);
  }
  if(manifest.hash!==createHash('sha256').update(JSON.stringify(manifest.items)).digest('hex')||
    new Set(manifest.items.map(file=>file.uploadId)).size!==manifest.items.length)throw Error('corrupt-inbox-attachment-manifest');
}
function fileSelections(value:InboxInput['attachments']):readonly InboxAttachmentSelection[]{
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>16||Array.from(value).some(item=>!exactFileObject(item,['uploadId','sha256'])||
    !safeFileId(item.uploadId)||typeof item.sha256!=='string'||!digest.test(item.sha256))||
    new Set(value.map(item=>item.uploadId)).size!==value.length)throw Error('invalid-inbox-attachments');
  return value.map(({uploadId,sha256})=>({uploadId,sha256}));
}
type FileRow={id:string;conversationId:string;canonical:string;metadata:string;status:InboxFileDraft['status'];revision:number};
const fileResult=(row:FileRow):InboxFileDraft=>({...JSON.parse(row.metadata),status:row.status,revision:row.revision});
type ConversationRow={sequence:number;id:string;workId:string;title:string;projectId:string|null;profileHash:string|null;pinned:number;topic:string|null};
const conversationQuery=`SELECT c.sequence,c.id,c.workId,c.title,p.projectId,p.profileHash,CASE WHEN pin.conversationId IS NULL THEN 0 ELSE 1 END AS pinned,
  label.topic AS topic
  FROM service_conversations c LEFT JOIN conversation_projects p ON p.conversationId=c.id
  LEFT JOIN conversation_pins pin ON pin.conversationId=c.id LEFT JOIN conversation_labels label ON label.conversationId=c.id`;
const conversationResult=(row:ConversationRow):ServiceConversation=>({sequence:row.sequence,id:row.id,workId:row.workId,title:row.title,
  ...(row.pinned?{pinned:true}:{}),...(row.topic?{topic:row.topic}:{}),
  ...(row.projectId!==null?{project:{id:row.projectId,profileHash:row.profileHash!}}:{})});
function validateProject(project:ConversationProject|undefined):void{
  if(project===undefined)return;
  if(!project||typeof project!=='object'||Array.isArray(project)||Object.keys(project).some(key=>!['id','profileHash'].includes(key))||
    typeof project.id!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(project.id)||
    typeof project.profileHash!=='string'||!/^[a-f0-9]{64}$/.test(project.profileHash))throw Error('invalid-conversation-project');
}
function assertProject(actual:ConversationProject|undefined,expected:ConversationProject|undefined):void{
  if(actual?.id!==expected?.id||actual?.profileHash!==expected?.profileHash)throw Error('conversation-project-conflict');
}
type Row = {sequence:number;id:string;conversationId:string;clientRequestId:string;workId:string;revision:number;
  message:string;state:InboxRequest['state'];outcome:string|null;executorId:string|null;token:string|null;route:string|null;routedFrom:string|null};
/** A short name from the first message (owner 2026-11-28: automatic conversation titles). Greetings and 「請幫我」 are
 * dropped and the first sentence is kept, so the list reads 「整理週三會議紀錄」, not 「嗨 Mira，可以請你幫我整理…」.
 * No model call: the title must exist the moment the message is sent. The owner can still rename it. */
/** Whether a title was made by Mira rather than typed by the owner: a placeholder, today's first-sentence title, or
 * a cut of the first message (titles made before 2026-11-28 were the message's opening, up to 120 characters). */
export function automaticTitle(title:string,first:string):boolean{
  if(['新對話','工作對話'].includes(title)||title===conversationTitle(first))return true;
  const flat=first.replace(/[\x00-\x1f\x7f]/g,' ').trim().replace(/\s+/g,' '),cut=title.replace(/…$/u,'').trim();
  return [...cut].length>=4&&flat.includes(cut);
}
export function conversationTitle(value:string):string{
  const flat=value.replace(/[\x00-\x1f\x7f]/g,' ').trim().replace(/\s+/g,' ');
  // Each prefix must end where a word ends, so 「hiking」, 「history」, 「請假」, 「那斯達克」 and 「你好像」 stay whole
  // (final review 2026-11-29); a request prefix needs its verb (幫我…) or 請問／請你, so 「可以吃的東西」 stays too.
  let s=flat.replace(/^(?:(?:嗨|哈囉|哈啰|你好|您好|早安|午安|晚安|安安|hi|hello|hey|mira)(?![a-z0-9])(?=[\s，,、!！~～。.]|$|mira)[\s，,、!！~～。.]*)+/i,'')
    .replace(/^(?:那個|欸|喂)[\s，,]*|^那[\s，,]+/,'')
    .replace(/^(?:請問|請你|請妳|(?:(?:可以|可不可以|能不能|能否|麻煩)\s*)?請?\s*(?:你|妳)?\s*(?:幫我|幫忙|替我|給我))\s*/,'');
  const end=(t:string)=>t.replace(/[。！？?!；;，,、\s]+$/u,'');
  // The first sentence, unless it is too short to say anything (「好。」); a question's closing 嗎／呢 is dropped.
  const first=s.split(/(?<=[。！？?!；;])\s*/u).find(part=>[...end(part)].length>=4);
  s=end(first??s);
  if([...s].length>4)s=s.replace(/[嗎吗呢]$/u,'');
  if([...s].length<2)s=end(flat)||flat;
  const chars=[...s];
  return (chars.length>24?chars.slice(0,23).join('')+'…':s)||'新對話';
}
const identifier=(value:string)=>{if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(value))throw Error('invalid-inbox-id');};
/** Rows stored before 2026-11-29 may say waiting_user: a question Main asked, shown as an ordinary answer. */
const readState=(state:string):InboxRequest['state']=>(state==='waiting_user'?'answered':state) as InboxRequest['state'];
const legacyOutcome=(value:MainOutcome):MainOutcome=>{
  const {diagnostics:_,...rest}=value as MainOutcome&{diagnostics?:unknown};
  return ((rest.state as string)==='waiting_user'?{...rest,state:'answered'}:rest) as MainOutcome;
};
const readOutcome=(text:string):MainOutcome=>legacyOutcome(JSON.parse(text) as MainOutcome);
const readEventRequest=(value:InboxRequest):InboxRequest=>({...value,state:readState(value.state),...(value.outcome?{outcome:legacyOutcome(value.outcome)}:{})});
const request=(row:Row):InboxRequest=>({id:row.id,sequence:row.sequence,conversationId:row.conversationId,
  clientRequestId:row.clientRequestId,binding:{workId:row.workId,revision:row.revision},message:row.message,state:readState(row.state),
  ...(row.outcome?{outcome:readOutcome(row.outcome)}:{}),
  ...(row.route?{route:JSON.parse(row.route) as ProjectRoute}:{}),...(row.routedFrom?{routedFrom:row.routedFrom}:{})});
/** A stored row equals a new outcome if it does once legacy fields are read as current ones. */
const sameOutcome=(stored:string,encoded:string)=>{
  if(stored===encoded)return true;
  try{return encodeOutcome(readOutcome(stored))===encoded;}catch{return false;}
};
const encodeOutcome=(value:MainOutcome)=>{
  if(!value||!['answered','blocked'].includes(value.state)||typeof value.message!=='string'||!value.message.trim()||
    Buffer.byteLength(value.message)>65536||(value.evidence!==undefined&&(!Array.isArray(value.evidence)||value.evidence.length>30||
    value.evidence.some(id=>typeof id!=='string'||!id||id.length>200))))throw Error('invalid-inbox-outcome');
  return JSON.stringify({state:value.state,message:value.message,...(value.evidence!==undefined?{evidence:value.evidence}:{})});
};

/** Trusted-host text intake and event log, not a model/permission/usage ledger.
 * Claiming does not authorize inference. The service must validate current work and
 * reuse the request ID at openMain.run; WorkAuthority/MainJournal remain authoritative.
 * Reopening never takes over running work. There is deliberately no expiring lease.
 */
export class ServiceInbox {
  private readonly db:DatabaseSync;
  private closed=false;
  constructor(filename:string){
    this.db=new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      const version=this.db.prepare('PRAGMA user_version').get()?.user_version;
      if(version!==0&&version!==1&&version!==2&&version!==3&&version!==4&&version!==5&&version!==6&&version!==7)throw Error('unsupported-inbox-schema');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS inbox_requests (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,conversationId TEXT NOT NULL,
          clientRequestId TEXT NOT NULL,workId TEXT NOT NULL,revision INTEGER NOT NULL,message TEXT NOT NULL,
          state TEXT NOT NULL,outcome TEXT,executorId TEXT,token TEXT,UNIQUE(conversationId,clientRequestId));
        CREATE UNIQUE INDEX IF NOT EXISTS one_running_input_per_work ON inbox_requests(workId) WHERE state='running';
        CREATE TABLE IF NOT EXISTS inbox_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          conversationId TEXT NOT NULL,requestId TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS inbox_event_cursor ON inbox_events(conversationId,sequence);
        CREATE INDEX IF NOT EXISTS inbox_event_kind_cursor ON inbox_events(kind,sequence);
        CREATE TABLE IF NOT EXISTS inbox_executors (id TEXT PRIMARY KEY,host TEXT NOT NULL,pid INTEGER NOT NULL,stopped INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox_paused_works (workId TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS inbox_reconciliations (id TEXT PRIMARY KEY,evidence TEXT NOT NULL,at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS service_conversations(sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,workId TEXT NOT NULL UNIQUE,title TEXT NOT NULL,titled INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS conversation_creations(id TEXT PRIMARY KEY,conversationId TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS conversation_branches(conversationId TEXT PRIMARY KEY,creationId TEXT NOT NULL UNIQUE,
          intent TEXT NOT NULL,spec TEXT NOT NULL,draftText TEXT NOT NULL,draftSha256 TEXT NOT NULL,activatedRequestId TEXT,activation TEXT);
        CREATE TABLE IF NOT EXISTS inbox_rerun_intents(requestId TEXT PRIMARY KEY,ofRequestId TEXT NOT NULL,activation TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS inbox_reruns_of ON inbox_rerun_intents(ofRequestId);
        CREATE TABLE IF NOT EXISTS conversation_trash(conversationId TEXT PRIMARY KEY,at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS conversation_pins(conversationId TEXT PRIMARY KEY,at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS conversation_labels(conversationId TEXT PRIMARY KEY,title TEXT NOT NULL,topic TEXT NOT NULL,at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS conversation_modes(conversationId TEXT PRIMARY KEY,privacy INTEGER NOT NULL,discussion INTEGER NOT NULL,at INTEGER NOT NULL,permissionMode TEXT);
        CREATE INDEX IF NOT EXISTS inbox_conversation_requests ON inbox_requests(conversationId,sequence);
        CREATE TABLE IF NOT EXISTS conversation_projects(conversationId TEXT PRIMARY KEY,projectId TEXT NOT NULL,profileHash TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox_file_drafts(id TEXT PRIMARY KEY,conversationId TEXT NOT NULL,clientUploadId TEXT NOT NULL,
          canonical TEXT NOT NULL,metadata TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,UNIQUE(conversationId,clientUploadId));
        CREATE TABLE IF NOT EXISTS inbox_attachment_manifests(requestId TEXT PRIMARY KEY,manifest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox_pasted_images(requestId TEXT PRIMARY KEY,images TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox_request_uploads(requestId TEXT NOT NULL,position INTEGER NOT NULL,uploadId TEXT NOT NULL,
          PRIMARY KEY(requestId,position),UNIQUE(requestId,uploadId));
        CREATE TABLE IF NOT EXISTS inbox_file_withdrawals(operationId TEXT PRIMARY KEY,conversationId TEXT NOT NULL,
          uploadId TEXT NOT NULL UNIQUE,workId TEXT NOT NULL,intent TEXT NOT NULL,proof TEXT);
        CREATE INDEX IF NOT EXISTS inbox_pending_file_withdrawals ON inbox_file_withdrawals(workId) WHERE proof IS NULL;
        CREATE TABLE IF NOT EXISTS inbox_file_withdrawal_resolutions(operationId TEXT PRIMARY KEY,resolutions TEXT NOT NULL);
        `);
      const columns=this.db.prepare('PRAGMA table_info(inbox_requests)').all().map(row=>row.name);
      if(!columns.includes('route'))this.db.exec('ALTER TABLE inbox_requests ADD COLUMN route TEXT');
      if(!columns.includes('routedFrom'))this.db.exec('ALTER TABLE inbox_requests ADD COLUMN routedFrom TEXT');
      if(!this.db.prepare('PRAGMA table_info(conversation_modes)').all().some(row=>row.name==='permissionMode'))
        this.db.exec('ALTER TABLE conversation_modes ADD COLUMN permissionMode TEXT');
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS one_project_route_child ON inbox_requests(routedFrom) WHERE routedFrom IS NOT NULL;
        PRAGMA user_version=7; COMMIT;`);
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');this.db.close();throw error;}
  }
  close():void{if(!this.closed){this.db.close();this.closed=true;}}
  private transaction<T>(fn:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const value=fn();this.db.exec('COMMIT');return value;}
    catch(error){
      if(this.db.isTransaction)this.db.exec('ROLLBACK');
      if(error instanceof Error&&'code' in error&&error.code==='ERR_SQLITE_ERROR')throw Error('inbox-storage-failure');
      throw error;
    }
  }
  private row(id:string):Row{
    identifier(id);const row=this.db.prepare('SELECT * FROM inbox_requests WHERE id=?').get(id) as Row|undefined;
    if(!row)throw Error('unknown-inbox-request');return row;
  }
  private request(row:Row):InboxRequest{
    // One indexed metadata query per input, including ordinary non-rerun messages.
    const item=request(row),manifest=this.db.prepare(`SELECT
      (SELECT manifest FROM inbox_attachment_manifests WHERE requestId=?) AS manifest,
      (SELECT ofRequestId FROM inbox_rerun_intents WHERE requestId=?) AS rerunOf,
      (SELECT images FROM inbox_pasted_images WHERE requestId=?) AS images`).get(row.id,row.id,row.id)!;
    if(manifest.rerunOf)item.rerunOf=String(manifest.rerunOf);
    if(manifest.images){
      try{const imgs=validateImageRefs(JSON.parse(String(manifest.images)));if(imgs.length)item.images=imgs;}
      catch{throw Error('corrupt-inbox-pasted-images');}
    }
    if(manifest.manifest===null){
      if(this.db.prepare('SELECT 1 FROM inbox_request_uploads WHERE requestId=? LIMIT 1').get(row.id))throw Error('corrupt-inbox-attachment-manifest');
      return item;
    }
    let saved:InboxAttachmentManifest;
    try{
      saved=JSON.parse(String(manifest.manifest)) as InboxAttachmentManifest;
      assertInboxAttachmentManifest(saved);
      const edges=this.db.prepare('SELECT uploadId FROM inbox_request_uploads WHERE requestId=? ORDER BY position').all(row.id);
      if(edges.length!==saved.items.length||saved.items.some((file,index)=>{
        if(!file||file.conversationId!==row.conversationId||file.workId!==row.workId||file.uploadId!==edges[index]?.uploadId)return true;
        const draft=this.db.prepare('SELECT metadata FROM inbox_file_drafts WHERE id=? AND conversationId=?').get(file.uploadId,row.conversationId);
        return !draft||String(draft.metadata)!==JSON.stringify(file);
      }))throw Error();
    }catch{throw Error('corrupt-inbox-attachment-manifest');}
    return {...item,attachmentManifest:saved};
  }
  /** Admission records only; immutable bytes remain in Knowledge storage. */
  registerFileDraft(input:InboxFileDraftInput):InboxFileDraft{
    const canonical=canonicalFile(input);
    return this.transaction(()=>{
      const chat=this.conversation(canonical.conversationId),encoded=JSON.stringify(canonical);
      const old=this.db.prepare('SELECT * FROM inbox_file_drafts WHERE conversationId=? AND clientUploadId=?')
        .get(chat.id,canonical.clientUploadId) as FileRow|undefined;
      if(old){if(old.canonical!==encoded)throw Error('file-draft-conflict');this.assertFileScope(old,chat);return fileResult(old);}
      const uploadId=randomUUID(),metadata:InboxFileMetadata={...canonical,uploadId,workId:chat.workId,
        ...(chat.project?{project:{...chat.project}}:{})};
      this.db.prepare("INSERT INTO inbox_file_drafts VALUES (?,?,?,?,?,'draft',1)")
        .run(uploadId,chat.id,canonical.clientUploadId,encoded,JSON.stringify(metadata));
      return this.fileDraft(chat.id,uploadId);
    });
  }
  private assertFileScope(row:FileRow,chat:ServiceConversation):void{
    const metadata=JSON.parse(row.metadata) as InboxFileMetadata;
    assertInboxFileMetadata(metadata);
    if(metadata.conversationId!==chat.id||metadata.workId!==chat.workId||metadata.project?.id!==chat.project?.id||
      metadata.project?.profileHash!==chat.project?.profileHash)throw Error('file-scope-conflict');
  }
  fileDraft(conversationId:string,id:string):InboxFileDraft{
    if(!safeFileId(conversationId)||!safeFileId(id))throw Error('invalid-file-id');
    const chat=this.conversation(conversationId),row=this.db.prepare('SELECT * FROM inbox_file_drafts WHERE conversationId=? AND id=?')
      .get(conversationId,id) as FileRow|undefined;
    if(!row)throw Error('file-draft-not-found');this.assertFileScope(row,chat);return fileResult(row);
  }
  listFileDrafts(conversationId:string):InboxFileDraft[]{
    const chat=this.conversation(conversationId);
    return (this.db.prepare('SELECT * FROM inbox_file_drafts WHERE conversationId=? ORDER BY rowid').all(conversationId) as FileRow[])
      .map(row=>{this.assertFileScope(row,chat);return fileResult(row);});
  }
  discardFileDraft(conversationId:string,id:string,expectedRevision:number):InboxFileDraft{
    if(!Number.isSafeInteger(expectedRevision)||expectedRevision<1)throw Error('invalid-file-revision');
    return this.transaction(()=>{
      const old=this.fileDraft(conversationId,id);
      if(old.status==='discarded'&&(expectedRevision===old.revision||expectedRevision===old.revision-1))return old;
      if(old.revision!==expectedRevision)throw Error('file-revision-conflict');
      if(old.status!=='draft')throw Error('file-not-draft');
      this.db.prepare("UPDATE inbox_file_drafts SET status='discarded',revision=revision+1 WHERE id=? AND status='draft' AND revision=?")
        .run(id,expectedRevision);
      return this.fileDraft(conversationId,id);
    });
  }
  requestAttachments(id:string):InboxAttachmentManifest|undefined{return this.get(id).attachmentManifest;}
  fileWithdrawal(operationId:string):InboxFileWithdrawal|undefined{
    identifier(operationId);
    const row=this.db.prepare('SELECT * FROM inbox_file_withdrawals WHERE operationId=?').get(operationId) as WithdrawalRow|undefined;
    return row?withdrawalResult(row):undefined;
  }
  /** Absent on legacy/default completion; explicit empty resolutions remain distinguishable. */
  fileWithdrawalResolutions(operationId:string):readonly InboxWithdrawalResolution[]|undefined{
    identifier(operationId);
    const row=this.db.prepare('SELECT resolutions FROM inbox_file_withdrawal_resolutions WHERE operationId=?').get(operationId);
    return row?JSON.parse(String(row.resolutions)) as InboxWithdrawalResolution[]:undefined;
  }
  pendingFileWithdrawals(workId?:string):InboxFileWithdrawal[]{
    if(workId!==undefined)identifier(workId);
    return (this.db.prepare('SELECT * FROM inbox_file_withdrawals WHERE proof IS NULL'+
      (workId===undefined?'':' AND workId=?')+' ORDER BY rowid').all(...(workId===undefined?[]:[workId])) as WithdrawalRow[]).map(withdrawalResult);
  }
  /** Intents and completed tombstones stay active; neither can be abandoned or undone. */
  fileWithdrawalForUpload(conversationId:string,uploadId:string):InboxFileWithdrawal|undefined{
    if(!safeFileId(conversationId)||!safeFileId(uploadId))throw Error('invalid-file-id');
    const row=this.db.prepare('SELECT * FROM inbox_file_withdrawals WHERE conversationId=? AND uploadId=?')
      .get(conversationId,uploadId) as WithdrawalRow|undefined;
    return row?withdrawalResult(row):undefined;
  }
  private hasPendingFileWithdrawal(workId:string):boolean{
    return !!this.db.prepare('SELECT 1 FROM inbox_file_withdrawals WHERE workId=? AND proof IS NULL LIMIT 1').get(workId);
  }
  private assertWithdrawalFile(intent:InboxFileWithdrawal):InboxFileDraft{
    let file:InboxFileDraft;
    try{file=this.fileDraft(intent.conversationId,intent.uploadId);}catch(error){
      // Stronger typed metadata validation must preserve the existing exact
      // withdrawal conflict contract; unrelated scope/storage failures stay distinct.
      if(error instanceof Error&&['invalid-file-draft','invalid-file-metadata'].includes(error.message))
        throw Error('file-withdrawal-conflict',{cause:error});
      throw error;
    }
    if(file.workId!==intent.workId||file.sha256!==intent.sha256||file.project?.id!==intent.project?.id||
      file.project?.profileHash!==intent.project?.profileHash)throw Error('file-withdrawal-conflict');
    return file;
  }
  /** Persist before authority amendment. Never changes a user pause or touches bytes. */
  beginFileWithdrawal(conversationId:string,uploadId:string,expectedRevision:number,operationId:string):InboxFileWithdrawal{
    identifier(operationId);
    if(!safeFileId(conversationId)||!safeFileId(uploadId))throw Error('invalid-file-id');
    if(!Number.isSafeInteger(expectedRevision)||expectedRevision<1||expectedRevision>=Number.MAX_SAFE_INTEGER)throw Error('invalid-file-revision');
    return this.transaction(()=>{
      const old=this.fileWithdrawal(operationId);
      if(old){
        if(old.conversationId!==conversationId||old.uploadId!==uploadId||old.expectedFileRevision!==expectedRevision)throw Error('file-withdrawal-conflict');
        const file=this.assertWithdrawalFile(old);
        if(file.revision!==expectedRevision+(old.state==='completed'?1:0)||file.status!==(old.state==='completed'?'withdrawn':'accepted'))
          throw Error('file-withdrawal-conflict');
        return old;
      }
      if(this.db.prepare('SELECT 1 FROM inbox_file_withdrawals WHERE uploadId=?').get(uploadId))throw Error('file-withdrawal-conflict');
      const file=this.fileDraft(conversationId,uploadId);
      if(file.revision!==expectedRevision)throw Error('file-revision-conflict');
      if(file.status!=='accepted')throw Error('file-not-accepted');
      const affectedRoots=(this.db.prepare("SELECT * FROM inbox_requests WHERE workId=? AND state IN ('queued','running') ORDER BY sequence")
        .all(file.workId) as Row[]).map(row=>({requestId:row.id,binding:{workId:row.workId,revision:row.revision},
          messageHash:createHash('sha256').update(row.message,'utf8').digest('hex'),state:row.state as 'queued'|'running'}));
      const intent={operationId,conversationId,uploadId,expectedFileRevision:expectedRevision,sha256:file.sha256,workId:file.workId,
        ...(file.project?{project:{...file.project}}:{}),wasPaused:this.isPaused(file.workId),affectedRoots};
      this.db.prepare('INSERT INTO inbox_file_withdrawals VALUES (?,?,?,?,?,NULL)')
        .run(operationId,conversationId,uploadId,file.workId,JSON.stringify(intent));
      // Persist a cursor update for previously delivered rows too. Raw rows stay unchanged;
      // the service reader projects their CURRENT source-valid view before browser delivery.
      for(const row of this.db.prepare('SELECT * FROM inbox_requests WHERE workId=? ORDER BY sequence').all(file.workId))
        this.event('source-invalidated',this.request(row as Row));
      return this.fileWithdrawal(operationId)!;
    });
  }
  /** Caller must verify the same-writer WorkAuthority fence. This stores its receipt only. */
  completeFileWithdrawal(operationId:string,proof:InboxFileWithdrawalProof,resolutions?:readonly InboxWithdrawalResolution[]):InboxFileWithdrawal{
    identifier(operationId);
    if(!exactFileObject(proof,['transitionId','fromRevision','toRevision'])||!safeFileId(proof.transitionId)||
      !Number.isSafeInteger(proof.fromRevision)||proof.fromRevision<1||!Number.isSafeInteger(proof.toRevision)||
      proof.toRevision!==proof.fromRevision+1)throw Error('invalid-file-withdrawal-proof');
    const encoded=JSON.stringify({transitionId:proof.transitionId,fromRevision:proof.fromRevision,toRevision:proof.toRevision});
    if(resolutions!==undefined&&(!Array.isArray(resolutions)||Array.from(resolutions).some(item=>
      !exactFileObject(item,['requestId','disposition','evidenceHash'])||!safeFileId(item.requestId)||
      typeof item.disposition!=='string'||!['queued','not-resumed'].includes(item.disposition)||typeof item.evidenceHash!=='string'||!digest.test(item.evidenceHash))||
      new Set(resolutions.map(item=>item.requestId)).size!==resolutions.length))throw Error('invalid-file-withdrawal-resolutions');
    const encodedResolutions=resolutions===undefined?undefined:JSON.stringify(resolutions.map(({requestId,disposition,evidenceHash})=>({requestId,disposition,evidenceHash})));
    return this.transaction(()=>{
      const intent=this.fileWithdrawal(operationId);
      if(!intent)throw Error('file-withdrawal-not-found');
      const file=this.assertWithdrawalFile(intent);
      if(resolutions!==undefined&&(!intent.affectedRoots||resolutions.length!==intent.affectedRoots.length||
        resolutions.some(item=>!intent.affectedRoots!.some(root=>root.requestId===item.requestId))))throw Error('file-withdrawal-root-conflict');
      if(intent.state==='completed'){
        if(JSON.stringify(intent.proof)!==encoded||file.status!=='withdrawn'||file.revision!==intent.expectedFileRevision+1)
          throw Error('file-withdrawal-conflict');
        const saved=this.fileWithdrawalResolutions(operationId);
        if((saved===undefined?undefined:JSON.stringify(saved))!==encodedResolutions)throw Error('file-withdrawal-resolution-conflict');
        return intent;
      }
      if(file.status!=='accepted'||file.revision!==intent.expectedFileRevision)throw Error('file-withdrawal-conflict');
      if(resolutions!==undefined){
        for(const resolution of resolutions){
          const root=intent.affectedRoots!.find(root=>root.requestId===resolution.requestId)!,row=this.row(resolution.requestId);
          if(row.workId!==root.binding.workId||row.revision!==root.binding.revision||
            createHash('sha256').update(row.message,'utf8').digest('hex')!==root.messageHash)throw Error('file-withdrawal-root-conflict');
          // A not-resumed record preserves unfinished/live work for inspection; it never transfers ownership.
          if(resolution.disposition==='not-resumed')continue;
          if(!['queued','running','blocked'].includes(row.state))throw Error('file-withdrawal-root-not-resumable');
          if(row.state==='running')this.assertExecutorStopped(row);
          if(row.state!=='queued'){
            this.db.prepare("UPDATE inbox_requests SET state='queued',outcome=NULL,executorId=NULL,token=NULL WHERE id=? AND state=?")
              .run(row.id,row.state);
            this.event('resumed',this.get(row.id));
          }
        }
        this.db.prepare('INSERT INTO inbox_file_withdrawal_resolutions VALUES (?,?)').run(operationId,encodedResolutions!);
      }
      this.db.prepare("UPDATE inbox_file_drafts SET status='withdrawn',revision=revision+1 WHERE id=? AND status='accepted' AND revision=?")
        .run(intent.uploadId,intent.expectedFileRevision);
      this.db.prepare('UPDATE inbox_file_withdrawals SET proof=? WHERE operationId=? AND proof IS NULL').run(encoded,operationId);
      return this.fileWithdrawal(operationId)!;
    });
  }
  /** Inbox admission state only, not byte accessibility or WorkAuthority permission. */
  attachmentAvailability(id:string):InboxAttachmentAvailability[]{
    const item=this.get(id);
    return (item.attachmentManifest?.items??[]).map(file=>{
      const current=this.fileDraft(item.conversationId,file.uploadId);
      return {uploadId:file.uploadId,status:current.status,revision:current.revision,
        available:current.status==='accepted'&&!this.hasPendingFileWithdrawal(current.workId)};
    });
  }
  private event(kind:InboxEvent['kind'],item:InboxRequest):void{
    this.db.prepare('INSERT INTO inbox_events(conversationId,requestId,kind,data,at) VALUES (?,?,?,?,?)')
      .run(item.conversationId,item.id,kind,JSON.stringify(item),Date.now());
  }
  /** Host registration preserves the existing chat/work binding during upgrade. No inference or grant creation. */
  registerConversation(conversationId:string,workId:string,project?:ConversationProject):ServiceConversation{
    identifier(conversationId);identifier(workId);validateProject(project);
    return this.transaction(()=>{
      const old=this.db.prepare('SELECT * FROM service_conversations WHERE id=? OR workId=?').get(conversationId,workId);
      if(old&&(old.id!==conversationId||old.workId!==workId))throw Error('conversation-binding-conflict');
      if(old)assertProject(this.conversation(conversationId).project,project);
      const conflicting=this.db.prepare('SELECT id FROM inbox_requests WHERE (conversationId=? AND workId<>?) OR (workId=? AND conversationId<>?) LIMIT 1')
        .get(conversationId,workId,workId,conversationId);
      if(conflicting)throw Error('conversation-binding-conflict');
      // Existing input predates catalog registration. Assigning new capabilities would silently change its scope.
      if(!old&&project&&this.db.prepare('SELECT id FROM inbox_requests WHERE conversationId=? LIMIT 1').get(conversationId))
        throw Error('conversation-project-conflict');
      this.db.prepare("INSERT OR IGNORE INTO service_conversations(id,workId,title) VALUES (?,?,'工作對話')").run(conversationId,workId);
      if(!old&&project)this.db.prepare('INSERT INTO conversation_projects VALUES (?,?,?)').run(conversationId,project.id,project.profileHash);
      const first=this.db.prepare('SELECT message FROM inbox_requests WHERE conversationId=? ORDER BY sequence LIMIT 1').get(conversationId);
      if(first)this.db.prepare('UPDATE service_conversations SET title=?,titled=1 WHERE id=? AND titled=0')
        .run(conversationTitle(String(first.message)),conversationId);
      return this.conversation(conversationId);
    });
  }
  /** Trusted host binding only. A supplied hash records identity; it does not grant capabilities. */
  createConversation(requestId:string,project?:ConversationProject):ServiceConversation{
    identifier(requestId);validateProject(project);
    return this.transaction(()=>{
      const old=this.db.prepare('SELECT conversationId FROM conversation_creations WHERE id=?').get(requestId);
      if(old){if(this.branch(String(old.conversationId)))throw Error('conversation-creation-kind-conflict');
        const chat=this.conversation(String(old.conversationId));assertProject(chat.project,project);return chat;}
      const id=randomUUID(),workId='chat-'+id;
      this.db.prepare("INSERT INTO service_conversations(id,workId,title) VALUES (?,?,'新對話')").run(id,workId);
      if(project)this.db.prepare('INSERT INTO conversation_projects VALUES (?,?,?)').run(id,project.id,project.profileHash);
      this.db.prepare('INSERT INTO conversation_creations VALUES (?,?)').run(requestId,id);
      const latest=this.db.prepare('SELECT privacy,discussion FROM conversation_modes ORDER BY at DESC,rowid DESC LIMIT 1').get();
      if(latest)this.db.prepare('INSERT INTO conversation_modes(conversationId,privacy,discussion,at) VALUES (?,?,?,?)').run(id,Number(latest.privacy),Number(latest.discussion),Date.now());
      return this.conversation(id);
    });
  }
  conversation(id:string):ServiceConversation{
    identifier(id);const row=this.db.prepare(conversationQuery+' WHERE c.id=?').get(id) as ConversationRow|undefined;
    if(!row)throw Error('conversation-not-found');return conversationResult(row);
  }
  branch(conversationId:string):ConversationBranch|undefined{
    identifier(conversationId);
    const row=this.db.prepare('SELECT * FROM conversation_branches WHERE conversationId=?').get(conversationId);
    return row?{conversationId,creationId:String(row.creationId),spec:JSON.parse(String(row.spec)),draftText:String(row.draftText),
      draftSha256:String(row.draftSha256),activatedRequestId:row.activatedRequestId===null?null:String(row.activatedRequestId),
      activation:row.activation===null?null:JSON.parse(String(row.activation))}:undefined;
  }
  /** Browser draft projection: do not read, parse or transfer the execution receipt on each poll. */
  branchDraft(conversationId:string):Pick<ConversationBranch,'conversationId'|'draftText'|'draftSha256'|'activatedRequestId'>|undefined{
    identifier(conversationId);
    const row=this.db.prepare('SELECT draftText,draftSha256,activatedRequestId FROM conversation_branches WHERE conversationId=?').get(conversationId);
    return row?{conversationId,draftText:String(row.draftText),draftSha256:String(row.draftSha256),
      activatedRequestId:row.activatedRequestId===null?null:String(row.activatedRequestId)}:undefined;
  }
  /** Creates only a durable draft. User-confirmed text is the only inherited content;
   * attachments, outcomes, jobs and grants are never copied. */
  createBranch(creationId:string,sourceConversationId:string,cutoffRequestId:string,carriedRequestIds:readonly string[]):ConversationBranch{
    identifier(creationId);identifier(sourceConversationId);identifier(cutoffRequestId);
    if(!Array.isArray(carriedRequestIds)||!carriedRequestIds.length||carriedRequestIds.length>256||new Set(carriedRequestIds).size!==carriedRequestIds.length)
      throw Error('invalid-branch-selection');
    carriedRequestIds.forEach(identifier);
    const intent=JSON.stringify({sourceConversationId,cutoffRequestId,carriedRequestIds:[...carriedRequestIds].sort()});
    return this.transaction(()=>{
      const old=this.db.prepare('SELECT conversationId FROM conversation_creations WHERE id=?').get(creationId);
      if(old){const row=this.db.prepare('SELECT intent FROM conversation_branches WHERE conversationId=?').get(String(old.conversationId));
        if(!row)throw Error('conversation-creation-kind-conflict');
        if(row.intent!==intent)throw Error('branch-request-conflict');return this.branch(String(old.conversationId))!;}
      const source=this.conversation(sourceConversationId),cutoff=this.get(cutoffRequestId);
      if(this.conversationTrashed(sourceConversationId))throw Error('conversation-trashed');
      if(cutoff.conversationId!==sourceConversationId||cutoff.binding.workId!==source.workId)throw Error('branch-cutoff-outside-source');
      const selected=carriedRequestIds.map(id=>this.get(id)).sort((a,b)=>a.sequence-b.sequence);
      if(selected.some(item=>item.conversationId!==sourceConversationId||item.binding.workId!==source.workId||item.sequence>cutoff.sequence))
        throw Error('branch-selection-outside-cutoff');
      const draftText='以下是我從原對話選取、待確認的當前要求；附件與歷史回答沒有帶入。請依我送出的最終文字執行。\n\n'+
        selected.map((item,index)=>`[要求 ${index+1}]\n${item.message}`).join('\n\n');
      if(Buffer.byteLength(draftText)>65536)throw Error('branch-draft-too-large-select-fewer-requirements');
      const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
      const spec:BranchSpec={sourceConversationId,sourceWorkId:source.workId,cutoffRequestId,cutoffSequence:cutoff.sequence,
        cutoffRevision:cutoff.binding.revision,carried:selected.map(item=>({requestId:item.id,sequence:item.sequence,
          revision:item.binding.revision,messageSha256:sha(item.message)})),...(source.project?{project:source.project}:{}),sourceCursor:this.sourceCursor()};
      const id=randomUUID(),workId='chat-'+id;
      this.db.prepare("INSERT INTO service_conversations(id,workId,title,titled) VALUES (?,?,?,1)").run(id,workId,[...('分支：'+source.title)].slice(0,120).join(''));
      if(source.project)this.db.prepare('INSERT INTO conversation_projects VALUES (?,?,?)').run(id,source.project.id,source.project.profileHash);
      this.db.prepare('INSERT INTO conversation_creations VALUES (?,?)').run(creationId,id);
      this.db.prepare('INSERT INTO conversation_branches VALUES (?,?,?,?,?,?,NULL,NULL)').run(id,creationId,intent,JSON.stringify(spec),draftText,sha(draftText));
      const modes=this.modes(sourceConversationId);
      // Keep the source row's time: copying an old choice must not make it the latest one new conversations inherit.
      const sourceAt=this.db.prepare('SELECT at FROM conversation_modes WHERE conversationId=?').get(sourceConversationId);
      if(sourceAt)this.db.prepare('INSERT INTO conversation_modes(conversationId,privacy,discussion,at) VALUES (?,?,?,?)').run(id,Number(modes.privacy),Number(modes.discussion),Number(sourceAt.at));
      return this.branch(id)!;
    });
  }
  branchSelection(conversationId:string,cutoffRequestId:string,after=0){
    identifier(conversationId);identifier(cutoffRequestId);
    if(!Number.isSafeInteger(after)||after<0)throw Error('invalid-branch-cursor');
    const chat=this.conversation(conversationId),cutoff=this.get(cutoffRequestId);
    if(this.conversationTrashed(conversationId))throw Error('conversation-trashed');
    if(cutoff.conversationId!==conversationId||cutoff.binding.workId!==chat.workId)throw Error('branch-cutoff-outside-source');
    // User text only, bounded pages; never copy answers or attachment manifests.
    const rows=this.db.prepare(`SELECT id,sequence,revision,message FROM inbox_requests
      WHERE conversationId=? AND workId=? AND sequence<=? AND sequence>? ORDER BY sequence LIMIT 26`)
      .all(conversationId,chat.workId,cutoff.sequence,after);
    const items=rows.slice(0,25).map(row=>({id:String(row.id),sequence:Number(row.sequence),revision:Number(row.revision),message:String(row.message)}));
    return {source:chat,cutoff:{id:cutoff.id,sequence:cutoff.sequence,revision:cutoff.binding.revision},items,
      nextAfter:rows.length>25?items.at(-1)!.sequence:null,sourceCursor:this.sourceCursor()};
  }
  /** Includes completed routed descendants and ancestor branches, not only active routes.
   * The service must additionally inspect each returned work's effect journals. */
  branchSources(conversationId:string):BranchInputRef[]{
    const branch=this.branch(conversationId);if(!branch)return [];
    assertProject(this.conversation(branch.spec.sourceConversationId).project,branch.spec.project);
    const rows=new Map<string,BranchInputRef>(),seen=new Set<string>();
    const reference=(row:Row):BranchInputRef=>({id:row.id,sequence:row.sequence,conversationId:row.conversationId,
      binding:{workId:row.workId,revision:row.revision},state:readState(row.state),
      ...(row.route?{route:JSON.parse(row.route)}:{}),...(row.routedFrom?{routedFrom:row.routedFrom}:{})});
    const visit=(chatId:string,cutoff:number)=>{
      if(seen.has(chatId))return;seen.add(chatId);
      const chat=this.conversation(chatId);
      if(this.conversationTrashed(chatId)||this.hasPendingFileWithdrawal(chat.workId))throw Error('branch-source-unavailable');
      const ancestor=this.branch(chatId);if(ancestor){assertProject(this.conversation(ancestor.spec.sourceConversationId).project,ancestor.spec.project);
        visit(ancestor.spec.sourceConversationId,ancestor.spec.cutoffSequence);}
      const add=(item:BranchInputRef)=>{if(rows.has(item.id))return;rows.set(item.id,item);
        if(item.route){const child=reference(this.row(item.route.requestId));
          if(child.routedFrom!==item.id||child.conversationId!==item.route.conversationId)throw Error('branch-route-conflict');
          if(this.conversationTrashed(child.conversationId)||this.hasPendingFileWithdrawal(child.binding.workId))throw Error('branch-source-unavailable');
          add(child);}
      };
      for(const row of this.db.prepare('SELECT id,sequence,conversationId,workId,revision,state,route,routedFrom FROM inbox_requests WHERE conversationId=? AND workId=? AND sequence<=? ORDER BY sequence')
        .all(chatId,chat.workId,cutoff))add(reference(row as Row));
    };
    visit(branch.spec.sourceConversationId,branch.spec.cutoffSequence);return [...rows.values()];
  }
  rerunReceipt(requestId:string):{ofRequestId:string;activation:BranchActivation}|undefined{
    identifier(requestId);const row=this.db.prepare('SELECT ofRequestId,activation FROM inbox_rerun_intents WHERE requestId=?').get(requestId);
    return row?{ofRequestId:String(row.ofRequestId),activation:JSON.parse(String(row.activation))}:undefined;
  }
  /** Shared cheap preflight, repeated under the inbox writer at commit. No side effects. */
  rerunSource(conversationId:string,workId:string,requestId:string):InboxRequest{
    const original=this.get(requestId);
    if(original.conversationId!==conversationId||original.binding.workId!==workId)throw Error('rerun-outside-conversation');
    if(!['answered','blocked'].includes(original.state))throw Error('rerun-source-unfinished-or-routed');
    if(this.db.prepare("SELECT r.id FROM inbox_requests r JOIN inbox_rerun_intents i ON r.id=i.requestId WHERE i.ofRequestId=? AND r.state IN ('queued','running') LIMIT 1")
      .get(requestId))throw Error('rerun-already-pending');
    return original;
  }
  hasConversationWork(workId:string):boolean{
    identifier(workId);return !!this.db.prepare('SELECT id FROM service_conversations WHERE workId=?').get(workId);
  }
  conversationForWork(workId:string):ServiceConversation{
    identifier(workId);const row=this.db.prepare(conversationQuery+' WHERE c.workId=?').get(workId) as ConversationRow|undefined;
    if(!row)throw Error('conversation-not-found');return conversationResult(row);
  }
  renameConversation(id:string,title:string,expectedTitle:string){
    if(typeof title!=='string'||typeof expectedTitle!=='string')throw Error('invalid-conversation-title');
    const normalized=title.trim().replace(/\s+/g,' ');
    if(!normalized||[...normalized].length>120||/[\x00-\x1f\x7f]/.test(title)||expectedTitle.length>1024)throw Error('invalid-conversation-title');
    return this.transaction(()=>{
      const chat=this.conversation(id);
      // Repeating a saved rename is harmless; a stale tab cannot overwrite a different title.
      if(chat.title!==expectedTitle&&chat.title!==normalized)throw new Error('conversation-title-changed',{cause:{currentTitle:chat.title}});
      this.db.prepare('UPDATE service_conversations SET title=?,titled=1 WHERE id=?').run(normalized,id);
      return this.conversation(id);
    });
  }
  /** Conversations with a reply but no model label yet, newest first (owner 2026-12-02: 用模型生成的一句話精準定位每個對話).
   * A title the owner typed is kept: only an automatic title (a placeholder, or a cut of the first message) is replaced.
   * A label whose title was not applied is asked again while the title is still automatic. */
  unlabeledConversations(limit=20):UnlabeledConversation[]{
    if(!Number.isInteger(limit)||limit<1||limit>200)throw Error('invalid-label-limit');
    const rows=this.db.prepare(`SELECT c.id,c.title,l.title AS labelTitle FROM service_conversations c
      LEFT JOIN conversation_labels l ON l.conversationId=c.id
      WHERE (l.conversationId IS NULL OR l.title=c.title)
      AND NOT EXISTS (SELECT 1 FROM conversation_trash t WHERE t.conversationId=c.id)
      AND EXISTS (SELECT 1 FROM inbox_requests r WHERE r.conversationId=c.id AND r.state='answered')
      ORDER BY c.sequence DESC`).all() as Array<{id:string;title:string;labelTitle:string|null}>;
    const found:UnlabeledConversation[]=[];
    for(const row of rows){
      const first=String(this.db.prepare('SELECT message FROM inbox_requests WHERE conversationId=? ORDER BY sequence LIMIT 1').get(row.id)!.message);
      const replaceTitle=automaticTitle(row.title,first);
      if(row.labelTitle!==null&&!replaceTitle)continue;
      const answered=this.db.prepare("SELECT outcome FROM inbox_requests WHERE conversationId=? AND state='answered' ORDER BY sequence LIMIT 1").get(row.id);
      let reply='';try{reply=readOutcome(String(answered!.outcome)).message;}catch{}
      found.push({id:row.id,title:row.title,first,reply,replaceTitle});
      if(found.length>=limit)break;
    }
    return found;
  }
  /** Stores the model's label. The title changes only if it is still the one the namer saw, so a rename made meanwhile wins. */
  labelConversation(id:string,label:{expectedTitle:string;title:string;topic:string;replace:boolean}):ServiceConversation{
    const clean=(value:string)=>value.replace(/[\x00-\x1f\x7f]/g,' ').trim().replace(/\s+/g,' ');
    const topic=clean(label.topic),title=clean(label.title);
    if(!topic||[...topic].length>16||!title||[...title].length>40)throw Error('invalid-conversation-label');
    return this.transaction(()=>{
      const chat=this.conversation(id);
      this.db.prepare('INSERT OR REPLACE INTO conversation_labels VALUES (?,?,?,?)').run(id,title,topic,Date.now());
      if(label.replace&&chat.title===label.expectedTitle)this.db.prepare('UPDATE service_conversations SET title=?,titled=1 WHERE id=? AND title=?').run(title,id,label.expectedTitle);
      return this.conversation(id);
    });
  }
  setConversationTrashed(id:string,trashed:boolean){
    if(typeof trashed!=='boolean')throw Error('invalid-conversation-trash');
    return this.transaction(()=>{
      const chat=this.conversation(id);
      if(trashed&&this.db.prepare("SELECT id FROM inbox_requests WHERE workId=? AND state IN ('queued','running') LIMIT 1").get(chat.workId))
        throw Error('conversation-work-active');
      if(trashed)this.db.prepare('INSERT OR IGNORE INTO conversation_trash VALUES (?,?)').run(id,Date.now());
      else this.db.prepare('DELETE FROM conversation_trash WHERE conversationId=?').run(id);
      return {id,trashed};
    });
  }
  /** Owner switches (owner 2026-11-26). A conversation without a saved choice has both off. */
  modes(conversationId:string):{privacy:boolean;discussion:boolean;permissionMode?:PermissionMode}{
    identifier(conversationId);const row=this.db.prepare('SELECT privacy,discussion,permissionMode FROM conversation_modes WHERE conversationId=?').get(conversationId);
    return {privacy:Number(row?.privacy)===1,discussion:Number(row?.discussion)===1,
      ...(isPermissionMode(row?.permissionMode)?{permissionMode:row.permissionMode}:{})};
  }
  modesForWork(workId:string){return this.modes(this.conversationForWork(workId).id);}
  setConversationModes(id:string,modes:{privacy?:boolean;discussion?:boolean;permissionMode?:PermissionMode}){
    if(!modes||typeof modes!=='object'||Object.getPrototypeOf(modes)!==Object.prototype||
      Object.keys(modes).some(k=>!['privacy','discussion','permissionMode'].includes(k))||
      (modes.privacy===undefined&&modes.discussion===undefined&&modes.permissionMode===undefined)||
      (modes.privacy!==undefined&&typeof modes.privacy!=='boolean')||(modes.discussion!==undefined&&typeof modes.discussion!=='boolean')||
      (modes.permissionMode!==undefined&&!isPermissionMode(modes.permissionMode)))
      throw Error('invalid-conversation-modes');
    return this.transaction(()=>{this.conversation(id);const current=this.modes(id);
      const next={privacy:modes.privacy??current.privacy,discussion:modes.discussion??current.discussion,
        permissionMode:modes.permissionMode??current.permissionMode};
      // Only privacy and discussion are inherited by new conversations. Keep their ordering on permission-only updates.
      const at=modes.privacy!==undefined||modes.discussion!==undefined
        ?Math.max(Date.now(),Number(this.db.prepare('SELECT max(at) at FROM conversation_modes').get()?.at??0)+1):0;
      this.db.prepare(`INSERT INTO conversation_modes(conversationId,privacy,discussion,at,permissionMode) VALUES (?,?,?,?,?)
        ON CONFLICT(conversationId) DO UPDATE SET privacy=excluded.privacy,discussion=excluded.discussion,
        at=CASE WHEN excluded.at=0 THEN conversation_modes.at ELSE excluded.at END,permissionMode=excluded.permissionMode`)
        .run(id,Number(next.privacy),Number(next.discussion),at,next.permissionMode??null);
      return {conversationId:id,...this.modes(id)};
    });
  }
  setConversationPinned(id:string,pinned:boolean){
    if(typeof pinned!=='boolean')throw Error('invalid-conversation-pin');
    return this.transaction(()=>{this.conversation(id);
      if(pinned)this.db.prepare('INSERT OR IGNORE INTO conversation_pins VALUES (?,?)').run(id,Date.now());
      else this.db.prepare('DELETE FROM conversation_pins WHERE conversationId=?').run(id);
      return this.conversation(id);
    });
  }
  /** Candidate selection only. MainService filters answer text through current source validity before returning matches. */
  searchConversations(query:string,trashed=false,cursor?:string){
    const terms=conversationSearchTerms(query),scope=JSON.stringify([terms,trashed]);
    let before=Number.MAX_SAFE_INTEGER,pin=1;
    if(cursor!==undefined){try{if(cursor.length>2048)throw Error();
      const value=JSON.parse(Buffer.from(cursor,'base64url').toString());
      if(value.scope!==scope||!Number.isSafeInteger(value.before)||value.before<1||![0,1].includes(value.pin))throw Error();
      before=value.before;pin=value.pin;
    }catch{throw Error('invalid-conversation-cursor');}}
    const params:Array<string|number>=[pin,pin,before];
    const search=terms.map(term=>{params.push(term,term,term);return `(instr(lower(c.title),?)>0 OR EXISTS
      (SELECT 1 FROM inbox_requests r WHERE r.conversationId=c.id AND r.workId=c.workId AND
        (instr(lower(r.message),?)>0 OR instr(lower(COALESCE(json_extract(r.outcome,'$.message'),'')),?)>0)))`;}).join(' OR ');
    const rows=this.db.prepare(conversationQuery+` WHERE (pinned<? OR (pinned=? AND c.sequence<?)) AND ${trashed?'':'NOT '}
      EXISTS (SELECT 1 FROM conversation_trash t WHERE t.conversationId=c.id) ${search?'AND ('+search+')':''}
      ORDER BY pinned DESC,c.sequence DESC LIMIT 31`).all(...params) as ConversationRow[];
    return {items:rows.map(conversationResult),cursorFor:(chat:ServiceConversation)=>Buffer.from(JSON.stringify({scope,before:chat.sequence,pin:chat.pinned?1:0})).toString('base64url')};
  }
  *searchInputs(conversationId:string,query:string,field:'message'|'answer'){
    const chat=this.conversation(conversationId),terms=conversationSearchTerms(query),params:Array<string>=[conversationId,chat.workId];
    if(!terms.length)return;
    const column=field==='message'?'message':"COALESCE(json_extract(outcome,'$.message'),'')";
    const where=terms.map(term=>{params.push(term);return 'instr(lower('+column+'),?)>0';}).join(' OR ');
    for(const row of this.db.prepare('SELECT * FROM inbox_requests WHERE conversationId=? AND workId=? AND ('+where+') ORDER BY sequence DESC').iterate(...params))yield request(row as Row);
  }
  sourceCursor(){return Number(this.db.prepare("SELECT COALESCE(MAX(sequence),0) AS cursor FROM inbox_events WHERE kind='source-invalidated'").get()!.cursor);}
  conversationTrashed(id:string){identifier(id);return !!this.db.prepare('SELECT 1 FROM conversation_trash WHERE conversationId=?').get(id);}
  /** When each conversation began: its first recorded event. Read from existing rows, so older data needs no migration. */
  conversationStarts(ids:readonly string[]){
    const first=this.db.prepare('SELECT at FROM inbox_events WHERE conversationId=? ORDER BY sequence LIMIT 1'),starts=new Map<string,number>();
    for(const id of ids){const row=first.get(id) as {at:number}|undefined;if(row)starts.set(id,row.at);}
    return starts;
  }
  /** Conversations nobody has used: no message, no file waiting, never named and not pinned. The page leaves them out
   * of the list (owner 2026-12-05: 「新增對話沒內容就移出」); nothing is deleted. */
  blankConversations(ids:readonly string[]){
    const blank=this.db.prepare(`SELECT 1 FROM service_conversations c WHERE c.id=? AND c.titled=0
      AND NOT EXISTS (SELECT 1 FROM inbox_events e WHERE e.conversationId=c.id)
      AND NOT EXISTS (SELECT 1 FROM inbox_requests r WHERE r.conversationId=c.id)
      AND NOT EXISTS (SELECT 1 FROM inbox_file_drafts f WHERE f.conversationId=c.id)
      AND NOT EXISTS (SELECT 1 FROM conversation_pins p WHERE p.conversationId=c.id)`);
    return new Set(ids.filter(id=>blank.get(id)));
  }
  conversations(before=Number.MAX_SAFE_INTEGER,trashed=false){
    if(!Number.isSafeInteger(before)||before<1)throw Error('invalid-conversation-cursor');
    const rows=(this.db.prepare(conversationQuery+' WHERE c.sequence<? AND '+(trashed?'':'NOT ')+
      'EXISTS (SELECT 1 FROM conversation_trash t WHERE t.conversationId=c.id) ORDER BY c.sequence DESC LIMIT 31').all(before) as ConversationRow[]).map(conversationResult);
    return {items:rows.slice(0,30),nextBefore:rows.length>30?rows[29]!.sequence:null};
  }
  submit(input:InboxInput):InboxRequest{
    identifier(input.conversationId);identifier(input.clientRequestId);identifier(input.binding.workId);
    if(input.rerunOf!==undefined)identifier(input.rerunOf);
    if(!Number.isSafeInteger(input.binding.revision)||input.binding.revision<1||typeof input.message!=='string'||
      !input.message.trim()||Buffer.byteLength(input.message)>65536)throw Error('invalid-inbox-input');
    if(input.message.includes('\0'))throw Error('input-contains-nul');
    const selected=fileSelections(input.attachments);
    const validImages=validateImageRefs(input.images);
    return this.transaction(()=>{
      const chat=this.db.prepare('SELECT workId FROM service_conversations WHERE id=?').get(input.conversationId);
      if(chat&&chat.workId!==input.binding.workId)throw Error('conversation-binding-conflict');
      const old=this.db.prepare('SELECT * FROM inbox_requests WHERE conversationId=? AND clientRequestId=?')
        .get(input.conversationId,input.clientRequestId) as Row|undefined;
      if(old){
        const prior=this.request(old);
        if(old.workId!==input.binding.workId||old.revision!==input.binding.revision||old.message!==input.message||
          prior.rerunOf!==input.rerunOf||
          JSON.stringify(prior.images??[])!==JSON.stringify(validImages)||
          JSON.stringify(prior.attachmentManifest?.items.map(({uploadId,sha256})=>({uploadId,sha256}))??[])!==JSON.stringify(selected))
          throw Error('inbox-request-conflict');
        return prior;
      }
      if(this.conversationTrashed(input.conversationId))throw Error('conversation-trashed');
      const branch=this.branch(input.conversationId),activate=branch&&!branch.activatedRequestId;
      const terminal=(item:{state:string})=>['answered','blocked','routed'].includes(item.state);
      const lineage=activate?this.branchSources(input.conversationId):[];
      if(lineage.some(item=>!terminal(item)))throw Error('branch-source-input-unfinished');
      if(input.rerunOf)this.rerunSource(input.conversationId,input.binding.workId,input.rerunOf);
      let activation:BranchActivation|undefined;
      if(activate||input.rerunOf){
        if(typeof input.executionGate!=='function')throw Error('execution-lineage-gate-required');
        activation=input.executionGate();
        if(!activation||!Array.isArray(activation.sources)||!activation.sources.length||!Array.isArray(activation.actions)||
          Buffer.byteLength(JSON.stringify(activation))>1024*1024)throw Error('invalid-execution-lineage-receipt');
        const workIds=new Set(activation.sources.map(source=>source.workId));
        if(workIds.size!==activation.sources.length||activation.sources.some(source=>
          typeof source.workId!=='string'||!Number.isSafeInteger(source.revision)||source.revision<1||!digest.test(source.receiptHash))||
          lineage.some(item=>!workIds.has(item.binding.workId))||input.rerunOf&&!workIds.has(input.binding.workId)||
          activation.actions.some(action=>!workIds.has(action.workId)||!['request','call','worker','publication','check','document'].includes(action.kind)||
            typeof action.id!=='string'||!action.id||typeof action.state!=='string'||!action.state||!digest.test(action.receiptHash)))
          throw Error('invalid-execution-lineage-receipt');
      }
      if(selected.length&&this.hasPendingFileWithdrawal(input.binding.workId))throw Error('file-unavailable');
      const items=selected.map(selection=>{
        const file=this.fileDraft(input.conversationId,selection.uploadId);
        if(file.workId!==input.binding.workId||file.sha256!==selection.sha256||!['draft','accepted'].includes(file.status))
          throw Error('file-unavailable');
        const {status,revision,...metadata}=file;return metadata;
      });
      const manifest:InboxAttachmentManifest|undefined=items.length?
        {hash:createHash('sha256').update(JSON.stringify(items)).digest('hex'),items}:undefined;
      const id=randomUUID();
      this.db.prepare("INSERT INTO inbox_requests(id,conversationId,clientRequestId,workId,revision,message,state) VALUES (?,?,?,?,?,?,'queued')")
        .run(id,input.conversationId,input.clientRequestId,input.binding.workId,input.binding.revision,input.message);
      if(input.rerunOf)this.db.prepare('INSERT INTO inbox_rerun_intents VALUES (?,?,?)').run(id,input.rerunOf,JSON.stringify(activation));
      if(validImages.length)this.db.prepare('INSERT INTO inbox_pasted_images VALUES (?,?)').run(id,JSON.stringify(validImages));
      if(activate)this.db.prepare('UPDATE conversation_branches SET activatedRequestId=?,activation=? WHERE conversationId=?')
        .run(id,JSON.stringify(activation),input.conversationId);
      if(manifest){
        this.db.prepare('INSERT INTO inbox_attachment_manifests VALUES (?,?)').run(id,JSON.stringify(manifest));
        manifest.items.forEach((file,position)=>{
          this.db.prepare('INSERT INTO inbox_request_uploads VALUES (?,?,?)').run(id,position,file.uploadId);
          this.db.prepare("UPDATE inbox_file_drafts SET status='accepted',revision=revision+1 WHERE id=? AND status='draft'").run(file.uploadId);
        });
      }
      this.db.prepare('UPDATE service_conversations SET title=?,titled=1 WHERE id=? AND titled=0')
        .run(conversationTitle(input.message),input.conversationId);
      const item=this.request(this.row(id));this.event('submitted',item);return item;
    });
  }
  get(id:string):InboxRequest{return this.request(this.row(id));}
  /** Linked destination work still executing the original transferred input. Later
   * human work in a completed destination is independent of its old source chat. */
  activeRouteWorks(workId:string):string[]{
    identifier(workId);
    return this.db.prepare(`SELECT DISTINCT child.workId FROM inbox_requests parent JOIN inbox_requests child ON child.routedFrom=parent.id
      WHERE parent.workId=? AND child.state IN ('queued','running')`).all(workId).map(row=>String(row.workId));
  }
  routes(workId:string){
    identifier(workId);
    return (this.db.prepare("SELECT * FROM inbox_requests WHERE workId=? AND state='routed' ORDER BY sequence DESC LIMIT 100").all(workId) as Row[])
      .map(row=>{const source=this.request(row),route=source.route!;return {source,target:this.get(route.requestId),conversation:this.conversation(route.conversationId)};});
  }
  routeSource(workId:string){
    identifier(workId);
    const child=this.db.prepare('SELECT * FROM inbox_requests WHERE workId=? AND routedFrom IS NOT NULL').get(workId) as Row|undefined;
    if(!child)return undefined;
    const parent=this.get(child.routedFrom!);
    if(parent.route?.requestId!==child.id)throw Error('project-route-receipt-conflict');
    return {sourceWorkId:parent.binding.workId,requestId:child.id,contextId:parent.route.contextId};
  }
  /** Internal host primitive, not a capability grant. Before calling, the service must
   * verify Main's durable routing decision, a current admitted project and no unfinished
   * effects. It must also implement live cancellation/correction propagation before
   * exposing routing to a model or HTTP client. Only the exact input is forwarded.
   */
  settleProjectRoute(claim:InboxClaim,project:ConversationProject,contextId?:string){
    if(!project)throw Error('invalid-conversation-project');validateProject(project);
    return this.transaction(()=>{
      const row=this.row(claim.request.id);
      if(row.executorId!==claim.executorId||row.token!==claim.token)throw Error('inbox-owner-conflict');
      return this.routeProject(row,project,contextId);
    });
  }
  /** Replay a verified routing decision after the old executor stopped, without
   * resending its model call. Destination work still needs its own runtime admission.
   */
  recoverProjectRoute(id:string,message:string,project:ConversationProject,contextId?:string){
    if(!project)throw Error('invalid-conversation-project');validateProject(project);
    return this.transaction(()=>{
      const row=this.row(id);
      if(row.message!==message)throw Error('inbox-recovery-input-conflict');
      if(!row.route)this.assertExecutorStopped(row);
      return this.routeProject(row,project,contextId);
    });
  }
  private routeProject(row:Row,project:ConversationProject,contextId?:string){
    if(contextId!==undefined&&(typeof contextId!=='string'||!/^route-context-[a-f0-9]{64}$/.test(contextId)))throw Error('invalid-project-route-context-id');
    if(row.route){
      const route=JSON.parse(row.route) as ProjectRoute;assertProject(route.project,project);
      if(route.contextId!==contextId)throw Error('project-route-context-conflict');
      const conversation=this.conversation(route.conversationId),target=this.get(route.requestId);
      assertProject(conversation.project,project);
      if(row.state!=='routed'||row.outcome||target.routedFrom!==row.id||target.message!==row.message||
        target.conversationId!==conversation.id||target.binding.workId!==conversation.workId)throw Error('project-route-receipt-conflict');
      return {source:this.request(row),conversation,target};
    }
    if(row.state!=='running'||row.outcome)throw Error('inbox-not-running');
    const req=this.request(row);
    if(req.attachmentManifest)throw Error('attachment-project-route-unsupported');
    if(req.images?.length)throw Error('pasted-image-project-route-unsupported');
    if(row.routedFrom)throw Error('project-route-already-forwarded');
    if(this.isPaused(row.workId))throw Error('work-paused');
    const original=this.conversation(row.conversationId);
    if(original.workId!==row.workId)throw Error('conversation-binding-conflict');
    if(original.project?.id===project.id)throw Error('project-route-same-project');
    const id=randomUUID(),workId='chat-'+id,targetId=randomUUID();
    const title=conversationTitle(row.message);
    this.db.prepare('INSERT INTO service_conversations(id,workId,title,titled) VALUES (?,?,?,1)').run(id,workId,title);
    this.db.prepare('INSERT INTO conversation_projects VALUES (?,?,?)').run(id,project.id,project.profileHash);
    // The routed request is the same owner request: it keeps the source conversation's switches (and their time, so the
    // copy does not become the latest choice new conversations inherit).
    const sourceModes=this.db.prepare('SELECT privacy,discussion,at,permissionMode FROM conversation_modes WHERE conversationId=?').get(row.conversationId);
    if(sourceModes)this.db.prepare('INSERT INTO conversation_modes(conversationId,privacy,discussion,at,permissionMode) VALUES (?,?,?,?,?)')
      .run(id,Number(sourceModes.privacy),Number(sourceModes.discussion),Number(sourceModes.at),sourceModes.permissionMode??null);
    this.db.prepare("INSERT INTO inbox_requests(id,conversationId,clientRequestId,workId,revision,message,state,routedFrom) VALUES (?,?,?,?,1,?,'queued',?)")
      .run(targetId,id,'route-'+row.id,workId,row.message,row.id);
    const route:ProjectRoute={conversationId:id,requestId:targetId,project:{...project},...(contextId?{contextId}:{})};
    this.db.prepare("UPDATE inbox_requests SET state='routed',route=? WHERE id=?").run(JSON.stringify(route),row.id);
    const source=this.get(row.id),target=this.get(targetId);
    this.event('routed',source);this.event('submitted',target);
    return {source,conversation:this.conversation(id),target};
  }
  /** Upgrade migration: import any pre-upgrade sidecar pasted image metadata into inbox_pasted_images atomically. */
  migrateLegacyPastedImages(lookup:(row:{id:string;conversationId:string;clientRequestId:string})=>readonly PastedImageRef[]):number{
    return this.transaction(()=>{
      const rows=this.db.prepare(`SELECT r.id,r.conversationId,r.clientRequestId FROM inbox_requests r
        WHERE r.state IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM inbox_pasted_images p WHERE p.requestId=r.id)`)
        .all() as Array<{id:string;conversationId:string;clientRequestId:string}>;
      let migrated=0;
      const insert=this.db.prepare('INSERT OR IGNORE INTO inbox_pasted_images VALUES (?,?)');
      for(const row of rows){
        const refs=validateImageRefs(lookup(row));
        if(!refs.length)continue;
        insert.run(row.id,JSON.stringify(refs));
        migrated++;
      }
      return migrated;
    });
  }
  find(conversationId:string,clientRequestId:string):InboxRequest|undefined{
    identifier(conversationId);identifier(clientRequestId);
    const row=this.db.prepare('SELECT * FROM inbox_requests WHERE conversationId=? AND clientRequestId=?').get(conversationId,clientRequestId) as Row|undefined;
    return row?this.request(row):undefined;
  }
  /** Atomic FIFO among eligible work items. A running request blocks that work across revisions and clients. */
  claimNext(executorId:string,excludedWorkIds:string[]=[]):InboxClaim|undefined{
    identifier(executorId);
    excludedWorkIds.forEach(identifier);
    return this.transaction(()=>{
      this.db.prepare('INSERT OR IGNORE INTO inbox_executors VALUES (?,?,?,0)').run(executorId,hostname(),process.pid);
      const owner=this.db.prepare('SELECT * FROM inbox_executors WHERE id=?').get(executorId)!;
      if(owner.host!==hostname()||owner.pid!==process.pid||owner.stopped!==0)throw Error('inbox-executor-conflict');
      const next=this.db.prepare(`SELECT * FROM inbox_requests AS q WHERE q.state='queued' AND NOT EXISTS
        (SELECT 1 FROM inbox_requests AS r WHERE r.workId=q.workId AND r.state='running')
        AND NOT EXISTS (SELECT 1 FROM inbox_paused_works AS p WHERE p.workId=q.workId)
        AND NOT EXISTS (SELECT 1 FROM inbox_file_withdrawals AS w WHERE w.workId=q.workId AND w.proof IS NULL)
        AND NOT EXISTS (SELECT 1 FROM inbox_requests AS parent JOIN inbox_paused_works AS p ON p.workId=parent.workId
          WHERE parent.id=q.routedFrom)
        ${excludedWorkIds.length?'AND q.workId NOT IN ('+excludedWorkIds.map(()=>'?').join(',')+')':''}
        ORDER BY q.sequence LIMIT 1`).get(...excludedWorkIds) as Row|undefined;
      if(!next)return undefined;
      const token=randomUUID();
      this.db.prepare("UPDATE inbox_requests SET state='running',executorId=?,token=? WHERE id=? AND state='queued'")
        .run(executorId,token,next.id);
      const item=this.request(this.row(next.id));this.event('started',item);return {request:item,executorId,token};
    });
  }
  /** Durable stop intent prevents another process or restart from draining queued work. */
  pauseWork(workId:string,paused=true):void{
    identifier(workId);
    this.transaction(()=>{
      if(!paused&&this.hasPendingFileWithdrawal(workId))throw Error('file-withdrawal-pending');
      const changed=paused?this.db.prepare('INSERT OR IGNORE INTO inbox_paused_works VALUES (?)').run(workId).changes:
        this.db.prepare('DELETE FROM inbox_paused_works WHERE workId=?').run(workId).changes;
      if(changed)for(const row of this.db.prepare("SELECT * FROM inbox_requests WHERE workId=? AND state IN ('queued','running') ORDER BY sequence").all(workId))
        this.event(paused?'paused':'resumed',this.request(row as Row));
    });
  }
  isPaused(workId:string):boolean{identifier(workId);return !!this.db.prepare('SELECT workId FROM inbox_paused_works WHERE workId=?').get(workId);}
  private assertExecutorStopped(row:Row):void{
    const owner=this.db.prepare('SELECT * FROM inbox_executors WHERE id=?').get(row.executorId);
    if(!owner||owner.host!==hostname())throw Error('inbox-recovery-owner-unverified');
    if(owner.stopped!==1){
      try{process.kill(Number(owner.pid),0);throw Error('inbox-executor-still-live');}
      catch(error){if(!(error instanceof Error&&'code' in error&&error.code==='ESRCH'))throw error;}
    }
  }
  assertRecoverable(id:string):void{
    const row=this.row(id);if(row.state!=='running'||row.outcome)throw Error('inbox-not-running');this.assertExecutorStopped(row);
  }
  /** Trusted withdrawal recovery only; settled blocked roots retain their executor identity. */
  assertWithdrawalExecutorStopped(id:string):void{this.assertExecutorStopped(this.row(id));}
  /** Trusted service only, after validating a durable continuation plan and absence of an unfinished new phase.
   * Requeues the same logical input; the service executes a NEW phase, never retries its old provider call.
   */
  requeueContinuation(id:string):InboxRequest{
    return this.transaction(()=>{
      this.assertRecoverable(id);
      if(this.hasPendingFileWithdrawal(this.row(id).workId))throw Error('file-withdrawal-pending');
      this.db.prepare("UPDATE inbox_requests SET state='queued',executorId=NULL,token=NULL WHERE id=?").run(id);
      const item=this.get(id);this.event('resumed',item);return item;
    });
  }
  /** Trusted host acknowledgement of an interrupted input, never a provider non-send receipt. */
  reconcileInterrupted(id:string,decision:{executionStopped:true;evidence:string}):InboxRequest{
    if(!decision||decision.executionStopped!==true||typeof decision.evidence!=='string'||!decision.evidence.trim()||
      Buffer.byteLength(decision.evidence)>8192)throw Error('inbox-reconciliation-evidence-required');
    return this.transaction(()=>{
      const row=this.row(id),old=this.db.prepare('SELECT evidence FROM inbox_reconciliations WHERE id=?').get(id);
      if(old){if(old.evidence!==decision.evidence)throw Error('inbox-reconciliation-conflict');return this.request(row);}
      if(row.state!=='running'||row.outcome)throw Error('inbox-not-running');
      this.assertExecutorStopped(row);
      const outcome:MainOutcome={state:'blocked',message:'上一輪已經停下來了，你的要求有存好，沒有重複送出。可以說「繼續」，或交代新的事。',evidence:[]};
      this.db.prepare('INSERT INTO inbox_reconciliations VALUES (?,?,?)').run(id,decision.evidence,Date.now());
      this.db.prepare("UPDATE inbox_requests SET state='blocked',outcome=? WHERE id=?").run(encodeOutcome(outcome),id);
      const item=this.request(this.row(id));this.event('settled',item);return item;
    });
  }
  /** Call only after every local Main/worker transport has drained. Does not assert remote non-execution. */
  executorStopped(executorId:string):void{
    identifier(executorId);
    this.db.prepare('UPDATE inbox_executors SET stopped=1 WHERE id=? AND host=? AND pid=?')
      .run(executorId,hostname(),process.pid);
  }
  /** Host recovery: copy a verified Main receipt only after the previous executor stopped.
   * No queue replay, ownership transfer or new external request is performed.
   */
  recoverCompleted(id:string,message:string,outcome:MainOutcome):InboxRequest{
    const encoded=encodeOutcome(outcome);
    return this.transaction(()=>{
      const row=this.row(id);
      if(row.message!==message)throw Error('inbox-recovery-input-conflict');
      if(row.outcome){if(!sameOutcome(row.outcome,encoded))throw Error('inbox-outcome-conflict');return this.request(row);}
      if(row.state!=='running')throw Error('inbox-not-running');
      this.assertExecutorStopped(row);
      this.db.prepare('UPDATE inbox_requests SET state=?,outcome=? WHERE id=?').run(outcome.state,encoded,row.id);
      const item=this.request(this.row(id));this.event('settled',item);return item;
    });
  }
  /** Only the owning executor can settle; the caller must have verified Main's durable outcome. */
  settle(claim:InboxClaim,outcome:MainOutcome):InboxRequest{
    const encoded=encodeOutcome(outcome);
    return this.transaction(()=>{
      const row=this.row(claim.request.id);
      if(row.executorId!==claim.executorId||row.token!==claim.token)throw Error('inbox-owner-conflict');
      if(row.outcome){if(!sameOutcome(row.outcome,encoded))throw Error('inbox-outcome-conflict');return this.request(row);}
      if(row.state!=='running')throw Error('inbox-not-running');
      this.db.prepare('UPDATE inbox_requests SET state=?,outcome=? WHERE id=?').run(outcome.state,encoded,row.id);
      const item=this.request(this.row(row.id));this.event('settled',item);return item;
    });
  }
  /** Private host inventory for recovery inspection, never an automatic resend queue. */
  running():InboxRequest[]{
    return (this.db.prepare("SELECT * FROM inbox_requests WHERE state='running' ORDER BY sequence").all() as Row[]).map(row=>this.request(row));
  }
  list(workId:string,limit=50):InboxRequest[]{
    identifier(workId);if(!Number.isInteger(limit)||limit<1||limit>500)throw Error('invalid-inbox-limit');
    return (this.db.prepare('SELECT * FROM inbox_requests WHERE workId=? ORDER BY sequence DESC LIMIT ?').all(workId,limit) as Row[]).map(row=>this.request(row));
  }
  events(conversationId:string,after=0,limit=100):InboxEvent[]{
    identifier(conversationId);
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>500)throw Error('invalid-event-cursor');
    return this.db.prepare('SELECT * FROM inbox_events WHERE conversationId=? AND sequence>? ORDER BY sequence LIMIT ?')
      .all(conversationId,after,limit).map(row=>({sequence:Number(row.sequence),conversationId:String(row.conversationId),
        requestId:String(row.requestId),kind:row.kind as InboxEvent['kind'],data:readEventRequest(JSON.parse(String(row.data)) as InboxRequest),at:Number(row.at)}));
  }
}

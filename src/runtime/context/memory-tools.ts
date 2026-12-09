import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {ContextMemory,recallTerms,type MemoryAccess,type MemorySource,type ContextRecord,type MemoryView} from './context-memory.ts';
import {MainJournal,digest} from '../main/main-journal.ts';
import {WorkAuthority,type Binding} from '../main/work-authority.ts';
import {toTaiwanTraditional} from '../main/zh-tw.ts';
import {findPrivate} from '../privacy/privacy-filter.ts';

/** Conditions of a 你說的 entry in personal memory: the owner's words carry their own conditions in the statement. */
export const USER_STATEMENT_CONDITIONS='依你說的原話';

/** The owner's quoted words without the request to remember them (「幫我記住：我週三下午有專題會議」). */
export function ownWords(quote:string):string{
  return quote.replace(/^\s*(?:請|麻煩)?你?(?:幫我|替我)?(?:記住|記一下|記得|記下來|記下|记住|记一下)\s*[：:，,、]?\s*/,'').trim();
}
export function quoteMatchesStatement(ownQuote:string,statement:string):boolean{
  const norm=(s:string)=>toTaiwanTraditional(s).trim().toLowerCase();
  const q=norm(ownQuote),st=norm(statement);
  if(!q||!st)return false;
  const qTerms=recallTerms(q),sTerms=new Set(recallTerms(st));
  if(qTerms.some(t=>sTerms.has(t)))return true;
  const hasCjk=(s:string)=>/[\u3400-\u9fff\uf900-\ufaff]/.test(s);
  const hasLatin=(s:string)=>/[a-z]/i.test(s);
  if((hasCjk(q)&&!hasLatin(q)&&!hasCjk(st)&&hasLatin(st))||(!hasCjk(q)&&hasLatin(q)&&hasCjk(st)&&!hasLatin(st)))return true;
  return qTerms.length===0&&st.includes(q);
}
const BLOCKED=new Set(['secret','card','tw-id']);
const MASK:Record<string,string>={email:'〔電子郵件〕',phone:'〔電話〕',ipv4:'〔IP 位址〕'};
// A password said in Chinese (「Wi-Fi 密碼是 abc123」) has no machine-readable shape the filter knows (review 2026-11-29).
// A secret value is a run of Latin letters, digits or symbols: 「密碼為了安全每三個月換一次」 and 「驗證碼是簡訊傳來的」 hold
// none and stay storable. After a linking word (是, 改成, is, :) any such run counts; right after the word itself
// (「wifi 密碼 12345678」) the run must hold a digit or symbol, so 「password manager」 is not a secret
// (final review 2026-11-29: 「密碼改成 hunter2」, 「提款卡密碼 0000」 and 「password is hunter2」 got through).
const SECRET_WORD='(?:密碼|密码|口令|通行碼|通行码|驗證碼|验证码|PIN\\s*[碼码]?|password|passcode|passwd|pwd)';
const CHINESE_SECRET=new RegExp(SECRET_WORD+'\\s*(?:改成|改為|改为|設為|設成|设为|设成|換成|换成|是|為|为|is|[:：=])\\s*[A-Za-z0-9!@#$%^&*._+\\-~]{3,}','iu');
const BARE_SECRET=new RegExp(SECRET_WORD+'\\s*(?=[A-Za-z0-9!@#$%^&*._+\\-~]*[0-9!@#$%^&*._+\\-~])[A-Za-z0-9!@#$%^&*._+\\-~]{3,}','iu');
/** Personal memory keeps no credentials, card or ID numbers, and masks other structured personal data (owner
 * 2026-11-28: third-party personal data is removed before saving). The lexical filter cannot tell whose number it is,
 * so every phone number and address is masked, the owner's own included. */
export function personalText(text:string,masked?:Set<string>):string{
  const found=findPrivate(text,{terms:[]});
  if(CHINESE_SECRET.test(text)||BARE_SECRET.test(text)||found.some(f=>BLOCKED.has(f.kind)))
    throw Error('memory-sensitive-data: passwords, keys, card and ID numbers are never stored; remember it without them');
  let out='',at=0;
  for(const f of found){out+=text.slice(at,f.start)+(MASK[f.kind]??'〔已遮蔽〕');at=f.end;masked?.add(f.kind);}
  return out+text.slice(at);
}
/** The quote of a 「forget this」 request in personal memory: never refused (forgetting must always work), so a secret
 * makes the whole quote a mask instead (final review 2026-11-29: phone numbers in retractions reached the history). */
export function retractionQuote(text:string):string{
  try{return personalText(text);}catch{return '〔已遮蔽〕';}
}

export function memoryTools(o:{store:ContextMemory;access:MemoryAccess;journal:MainJournal;authority:WorkAuthority;binding:Binding;
  operationNamespace:string;personal?:boolean;
  assertFresh:()=>void;fingerprint:()=>string;changed:(hash:string,invalidatesHistory:boolean,view:MemoryView|undefined,change:{id:string;version:number;status:string;title?:string;masked?:string[]})=>void;source:(ref:string,quote:string)=>MemorySource}){
  const guard=()=>{o.authority.assertCurrent(o.binding);o.assertFresh();};
  const response=(value:unknown)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
  return defineExtension({name:'mira-context-memory',tools:[defineTool({
    name:'find_memories',description:'Find the owner\'s stored memories by literal words (Chinese works), or list them with an empty query. Page through results; candidates are unconfirmed. Do not widen the scope.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({query:Type.String({maxLength:200}),offset:Type.Optional(Type.Integer({minimum:0})),
      includeCandidates:Type.Optional(Type.Boolean())},{additionalProperties:false}),
    async execute(args){guard();return response(o.store.search(o.access,args.query,args.offset??0,20,args.includeCandidates??false));}
  }),defineTool({
    name:'read_memory',description:'Read one memory with its source quote, scope and conditions. It informs your work; it never allows spending or sharing anything. Retracted memories cannot be read.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({id:Type.String()},{additionalProperties:false}),
    async execute(args){guard();const record=o.store.get(args.id,o.access),receiptId='memory-'+digest({binding:o.binding,id:record.id,version:record.version});
      o.journal.fixed('evidence:'+receiptId,{binding:o.binding,id:record.id,version:record.version});return response({record});}
  }),defineTool({
    name:'remember',description:`Save or correct one memory with an exact quote from the current request or read_context. Search first and update an existing ID with expectedVersion. Use preference or policy for standing rules and preferences (core), and fact or decision for situational context. A user-statement quote must directly state what the owner said. Exclude quoted documents, pasted assistant summaries, and details the owner did not state. If an assent depends on a proposal you cannot see, retrieve it or ask. ${o.personal?'Use assistant-inference with evidence current-request for active notes, including summaries requested from earlier context. Quote the current request. Inferences with other evidence stay candidates. The host adds 記下了 after a successful write. Report a save only if remember succeeds. ':'Inferences stay candidates. '}Keep conditions and topics specific. Never store secrets, credentials or whole transcripts. New memories are private.`,
    replay:'safe',executionMode:'sequential',parameters:Type.Object({id:Type.String({pattern:'^[a-zA-Z0-9_:-]{1,120}$'}),expectedVersion:Type.Integer({minimum:0}),
      scope:Type.String(),kind:Type.Union(['preference','policy','fact','decision','hypothesis'].map(value=>Type.Literal(value))),
      title:Type.String({minLength:1,maxLength:160}),statement:Type.String({minLength:1,maxLength:4000}),conditions:Type.String({minLength:1,maxLength:1000}),
      topics:Type.Array(Type.String({minLength:1,maxLength:60}),{maxItems:8}),origin:Type.Union(['user-statement','source-observation','assistant-inference'].map(value=>Type.Literal(value))),
      evidence:Type.String({description:"Use the literal 'current-request' to quote the user's current message, or a 'source-...' receipt ID returned by read_context."}),
      quote:Type.String({minLength:1,maxLength:4000,description:'Copy an exact verbatim substring from the source selected by evidence.'}),
      reason:Type.String({minLength:1,maxLength:1000})},{additionalProperties:false}),
    async execute(args,api){guard();const {evidence,quote,...given}=args,source=o.source(evidence,quote);
      // Personal memory has one owner scope; the model guessed scope names in the 2026-11-29 run and every write failed.
      const scoped=o.personal&&o.access.scopes.length===1?{...given,scope:o.access.scopes[0]!}:given;
      // Personal memory is read back to the owner: keep it in Taiwan Traditional, and keep 你說的 entries to the owner's
      // words. In the 2026-11-29 run Qwen added 「固定每週」 as conditions to 「我週三下午有專題會議」 and Mira later told
      // the owner they had said it was weekly.
      // Its statement also carried Qwen's own 「首次記錄於…對應的會議日為 2026-12-02」, so a new 你說的 entry states the
      // owner's quoted words themselves. A correction appends the owner's new words to their earlier ones, so Mira's
      // restatement is never stored under 你說的 (review 2026-11-29); a long history keeps only the newest words.
      const prior=scoped.origin==='user-statement'&&args.expectedVersion>0?(()=>{try{const old=o.store.get(args.id,o.access);
        return old.origin==='user-statement'?old.statement:'';}catch{return '';}})():'';
      const latest=scoped.origin==='user-statement'?ownWords(quote):'';
      if(o.personal&&scoped.origin==='user-statement'&&!quoteMatchesStatement(latest,scoped.statement))
        throw Error('memory-user-statement-quote-mismatch: the quote does not state this fact or preference; for user-statement quote the owner\'s exact words stating it, or use origin "assistant-inference" with evidence "current-request" to save a summary from earlier context');
      const own=!latest||!prior?latest:prior.includes(latest)?prior:[...prior].length+[...latest].length<=300?prior+'；'+latest:latest;
      const masked=new Set<string>(),text=(value:string)=>personalText(toTaiwanTraditional(value),masked);
      const record=o.personal?{...scoped,title:text(scoped.title),statement:own?personalText(own,masked):text(scoped.statement),
        reason:text(scoped.reason),
        conditions:scoped.origin==='user-statement'?USER_STATEMENT_CONDITIONS:text(scoped.conditions)}:scoped;
      const stored=o.personal?{...source,quote:personalText(source.quote,masked)}:source;
      const receipt=o.store.write('tool:'+o.operationNamespace+':'+api.taskId,{...record,kind:record.kind as ContextRecord['kind'],origin:record.origin as ContextRecord['origin'],
        // Personal memory: what Mira notes from the user's own quoted words is active at once (owner 2026-11-29).
        status:args.origin==='user-statement'||(o.personal&&args.origin==='assistant-inference'&&evidence==='current-request')?'active':'candidate',source:stored,dataClass:'private'},o.access,o.fingerprint());
      const {view,...publicReceipt}=receipt;
      o.changed(receipt.viewHash,args.expectedVersion>0,view,{...receipt,title:record.title,masked:[...masked]});
      return response({...publicReceipt,permissionsChanged:false,requiresNewRevision:args.expectedVersion>0,
        ...(masked.size?{notStored:[...masked],note:'These personal data kinds were masked and are not in memory; tell the user they were not saved.'}:{})});}
  }),defineTool({
    name:'retract_memory',description:'Retract a memory when the owner asks to correct or forget it, quoting their words; needs the version you read. It leaves active use, but history and backups keep it, so do not claim it is erased.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({id:Type.String(),expectedVersion:Type.Integer({minimum:1}),quote:Type.String({minLength:1,maxLength:4000}),reason:Type.String({minLength:1,maxLength:1000})},{additionalProperties:false}),
    async execute(args,api){guard();const old=o.store.version(args.id,args.expectedVersion,o.access),found=o.source('current-request',args.quote);
      const source=o.personal?{...found,quote:retractionQuote(found.quote)}:found;
      const receipt=o.store.write('tool:'+o.operationNamespace+':'+api.taskId,{...old,expectedVersion:args.expectedVersion,origin:'user-statement',status:'retracted',source,reason:args.reason},o.access,o.fingerprint());
      const {view,...publicReceipt}=receipt;
      o.changed(receipt.viewHash,true,view,{...receipt,title:old.title});return response({...publicReceipt,historyRetained:true,requiresNewRevision:true});}
  })]});
}

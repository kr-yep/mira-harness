import {GenerationTask,defineExtension,hook} from '@earendil-works/pi-durable';
import type {MainJournal} from './main-journal.ts';
import {digest} from './main-journal.ts';
import type {Binding} from './work-authority.ts';
import {observeProgress,validateProgressState,type ProgressState} from './progress-observations.ts';

export type ProgressFeedbackPolicy=Readonly<{mode:'qwen3.8-progress-v1';warningAfter:number}>;
export function validateProgressFeedback(policy:ProgressFeedbackPolicy):ProgressFeedbackPolicy{
 if(!policy||typeof policy!=='object'||Array.isArray(policy)||Object.keys(policy).length!==2||
  Object.keys(policy).some(k=>!['mode','warningAfter'].includes(k))||policy.mode!=='qwen3.8-progress-v1'||
  !Number.isSafeInteger(policy.warningAfter)||policy.warningAfter<2||policy.warningAfter>1000)throw Error('invalid-main-progress-feedback');
 return Object.freeze({mode:policy.mode,warningAfter:policy.warningAfter});
}
// Exclude receipt identifiers and timing from semantic comparison, retaining content/error/source facts.
export function semanticProgressValue(value:unknown):unknown{
 if(Array.isArray(value))return value.map(semanticProgressValue);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>
  !['at','timestamp','observedAt','durationMs','wallMs','id','publicationId','receiptId','inspectionHash','requestId','toolCallId'].includes(key))
  .sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,semanticProgressValue(v)]));
 return value;
}
function canonicalArguments(value:unknown):unknown{
 if(Array.isArray(value))return value.map(canonicalArguments);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))
  .map(([k,v])=>[k,canonicalArguments(v)]));
 return value;
}
type Record={state:ProgressState;processedIds:string[];warnings:{tool:string;kind:string;repeats:number;fingerprint:string}[]};
/** Feedback only: never stop a tool, force a write, retry a request or promote a model rule. */
export function mainProgressFeedbackExtension(o:{journal:MainJournal;binding:Binding;runtimeId:()=>string;
 policy:ProgressFeedbackPolicy;guard:()=>void;progressHash:()=>string}){
 const policy=validateProgressFeedback(o.policy),prefix='progress-feedback:'+o.binding.workId+':'+o.binding.revision+':';
 return defineExtension({name:'mira-qwen-progress-feedback',hooks:[hook(GenerationTask,{async beforeRequest(request,api,context){
  o.guard();const key=prefix+o.runtimeId()+':'+api.taskId;
  // Never retrofit an observation into an already reserved Durable generation.
  if(o.journal.calls().some(c=>c.id.startsWith(o.runtimeId()+':'+api.taskId+':request:'))&&!o.journal.get(key))return;
  let record=await api.memo<Record>('mira-qwen-progress-feedback',context);
  if(!record){const computed=(()=>{
   const history=o.journal.entries<Record>(prefix),prior=history.at(-1);
   if(prior)validateProgressState(prior.state);
   let state:ProgressState=prior?.state??{seen:{},progressHash:null};
   const seen=new Set(history.flatMap(r=>r.processedIds)),processedIds:string[]=[],warnings:Record['warnings']=[];
   const calls=new Map<string,{name:string;arguments:unknown}>();
   for(const message of request.messages)if(message.role==='assistant')for(const block of message.content)
    if(block.type==='toolCall')calls.set(block.id,{name:block.name,arguments:block.arguments});
   const progressHash=o.progressHash();
   for(const message of request.messages){
    if(message.role!=='toolResult'||seen.has(message.toolCallId))continue;
    const call=calls.get(message.toolCallId);if(!call)continue;
    const text=message.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
    let result:unknown;try{result=JSON.parse(text);}catch{result=text;}
    // Ambiguous effects are not repeated known errors; existing host gates own reconciliation.
    const metadata=result&&typeof result==='object'&&!Array.isArray(result)?result as {state?:unknown;reason?:unknown;result?:{state?:unknown}}:undefined;
    const ambiguous=[metadata?.state,metadata?.result?.state].some(state=>
      ['pending','running','applying','unconfirmed','reconciled-sent-unknown'].includes(String(state)))||
      typeof metadata?.reason==='string'&&/(?:unconfirmed|sent-unknown|reconciliation-required)/.test(metadata.reason)||
      message.isError&&typeof result==='string'&&/(?:unconfirmed|sent-unknown|reconciliation-required)/.test(result);
    const semanticHash=digest(semanticProgressValue(result));
    const next=observeProgress(state,{tool:call.name,argumentsHash:digest(canonicalArguments(call.arguments)),
     sourceHash:semanticHash,resultHash:semanticHash,resultState:ambiguous?'unknown':message.isError?'error':'success',progressHash},policy.warningAfter);
    state=next.state;processedIds.push(message.toolCallId);seen.add(message.toolCallId);
    if(next.warning)warnings.push({tool:call.name,...next.warning});
   }
   return {state,processedIds,warnings};
  })();record=await api.memo<Record>('mira-qwen-progress-feedback',computed,context);}
  o.guard();o.journal.fixed(key,record);if(!record.warnings.length)return;
  const text='<qwen_progress_feedback>\n'+JSON.stringify({binding:o.binding,warnings:record.warnings,
   protocol:'Repeated known observations with the same arguments, source/result and no semantic file or effect progress. This is feedback, not proof you must stop or edit. State the missing fact or choose a useful legal next action. Recover retained worker drafts with read_worker_result rather than re-deriving known content. Changed sources, distinct ranges, batch reading and necessary edit/test repair remain valid. Never resend unknown requests/effects, skip checks, invent success or force edits before understanding.'})+'\n</qwen_progress_feedback>';
  const messages=[...request.messages],index=messages.findLastIndex(m=>m.role==='system'),prior=messages[index];
  if(prior?.role==='system')messages[index]={...prior,sections:{...prior.sections,qwen_progress_feedback:text}};
  else messages.unshift({role:'system',timestamp:0,content:'',sections:{qwen_progress_feedback:text}});
  return {messages};
 }})]});
}

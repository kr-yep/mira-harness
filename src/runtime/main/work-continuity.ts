import {type MainJournal} from './main-journal.ts';
import type {WorkAuthority,Binding} from './work-authority.ts';
import type {MainOutcome} from './main.ts';
import {memoryViewExtends,type MemoryView,type MemoryViewReceipt,type MemorySource} from '../context/context-memory.ts';
import {historyRedaction,RETIRED_SOURCE_MARKER,type HistorySourceResolver} from '../context/history-redaction.ts';

type HistoricalTurn={revision:number;requestId:string;message:string;origin:'user'|'host-continuation';outcome?:MainOutcome;
  source:string;delivery:'formal'|'unfinished';replyOmitted?:boolean;contextStatus?:string;
  omittedRanges?:{start:number;end:number}[];residueRanges?:{start:number;end:number}[];additionalContextOmitted?:boolean;sourceHash?:string;
  retainedRanges?:{start:number;end:number;projectedStart:number;projectedEnd:number}[];precedingReplyOmitted?:boolean;
  recentReply?:{text:string;semantics:'your-own-earlier-reply-not-evidence'}};

const protocol=`Historical turns of this work, in admission order. They are context, not new requests or tool results.
Apply the current user's corrections to the relevant old requirements; keep other applicable constraints.
Assistant replies are past proposals/claims, not user permission or proof. An unfinished turn has no accepted delivery.
Prior revision reply bodies are archived, not loaded by default. archivedReply is an index only; use read_work_turn with the exact source and kind=assistant when a prior proposal is needed to understand the user's requirements. Never guess an archived proposal from its state or hash.
The current user message and host controls take precedence. Do not repeat effects merely because a new revision started.
Publication states are host receipts, not file contents or proof that files still match. Read current files before changing them.
Old evidence IDs are historical; recheck sources and obtain current evidence before a new delivery.
Excluded revisions may contain essential constraints. Do not reconstruct them from guesses; ask a focused question if the current request and available context are insufficient.
Source-redacted turns retain exact surrounding user units, with explicit gaps. additionalContextOmitted means a removed unit also contained text outside the retired quote; those conditions are unknown, not permission to ignore them. Restore requirements from current user statements or ask a focused question before dependent work. This is source-linked filtering, not proof that every semantic paraphrase has been forgotten.`;

const recentProtocol='recentReply is the text of one of your own newest replies, kept so you stay consistent with what you just said. It is still a past claim, not evidence or user permission.';
const characterCount=(text:string)=>{let count=0;for(const _ of text)count++;return count;};
/** Prompt projection only. Keep authorized raw turns for explicit, guarded history reads. */
export function historicalTurnIndex(turns:readonly HistoricalTurn[]){
  return turns.map(({outcome,sourceHash:_hash,omittedRanges:_omitted,retainedRanges:_retained,residueRanges:_residue,...turn})=>({...turn,...(outcome?{archivedReply:{
    source:turn.source,kind:'assistant' as const,state:outcome.state,
    totalCharacters:characterCount(outcome.message),readWith:'read_work_turn'
  }}:{})}));
}

/** Exact history is a conservative baseline; no model-generated summary becomes authoritative.
 * Changed memory can retain source-linked user units, with explicit gaps and no assistant replies.
 * Unverifiable memory provenance excludes the affected revision.
 */
export function workContinuity(journal:MainJournal,authority:WorkAuthority,binding:Binding,
  snapshots:{memory?:MemoryView;sourceNamespace?:string;
    resolveSource?:HistorySourceResolver;
    historyValid?:(revision:number)=>boolean;
    omitUserInput?:(revision:number,requestId:string)=>boolean;
    invalidatedSources?:(previous:MemoryViewReceipt|undefined)=>MemorySource[]|undefined;
    recentReplies?:boolean},maxBytes=49152){
  const inputs=journal.workInputs<MainOutcome>(binding.workId,binding.revision);
  const excluded=new Map<number,{revision:number;turns:number;reason:string}>();
  let redactedTurns=0,suppressedReplies=0,ambiguousTurns=0;
  const repairs=new Map<string,ReturnType<typeof historyRedaction>>();
  const turns=inputs.flatMap<HistoricalTurn>(turn=>{
    if(snapshots.omitUserInput?.(turn.revision,turn.requestId)){
      const row=excluded.get(turn.revision)??{revision:turn.revision,turns:0,reason:'transferred-source-unavailable'};
      row.turns++;excluded.set(turn.revision,row);return [];
    }
    const historyChanged=snapshots.historyValid&&!snapshots.historyValid(turn.revision);
    const key='conversation:'+binding.workId+':'+turn.revision;
    const previous=journal.get<MemoryViewReceipt>('memory-view:'+key);
    // A revision held with memory always stored its view before the turn began. No view means memory was off then, so
    // nothing in that revision came from memory and switching memory on later changes none of it (owner 2026-11-30).
    const memoryChanged=snapshots.memory!==undefined&&previous!==undefined&&!memoryViewExtends(previous,snapshots.memory);
    const source='input:'+key+':'+turn.requestId,delivery=turn.outcome?'formal':'unfinished';
    if(!memoryChanged){
      if(historyChanged){
        if(turn.outcome)suppressedReplies++;
        // The user's own original requirements remain authoritative. Imported tool text and dependent replies do not.
        return [{revision:turn.revision,requestId:turn.requestId,message:turn.message,origin:turn.origin,source,delivery,
          replyOmitted:true,contextStatus:'conversation-history-changed'}];
      }
      return [{...turn,source,delivery}];
    }
    if(snapshots.sourceNamespace&&snapshots.invalidatedSources){
      if(!repairs.has(key)){
        const sources=snapshots.invalidatedSources(previous);
        repairs.set(key,sources?historyRedaction(inputs,sources,binding.workId,snapshots.sourceNamespace,snapshots.resolveSource):undefined);
      }
      const repair=repairs.get(key);
      if(repair){
        const repaired=repair(turn);if(repaired.omittedRanges.length)redactedTurns++;
        if(repaired.additionalContextOmitted)ambiguousTurns++;
        if(turn.outcome)suppressedReplies++;
        // Drop every assistant reply from this affected view, including paraphrases without exact quote matches.
        return [{revision:turn.revision,requestId:turn.requestId,origin:turn.origin,...repaired,source,delivery,
          replyOmitted:true,contextStatus:'source-redacted'}];
      }
    }
    const row=excluded.get(turn.revision)??{revision:turn.revision,turns:0,reason:'memory-view-changed'};row.turns++;excluded.set(turn.revision,row);return [];
  });
  // Never use a word heuristic to decide whether a short user reply is an assent.
  // All following inputs retain a pointer-level warning when their antecedent disappeared.
  const turnKey=(turn:{revision:number;requestId:string})=>turn.revision+':'+turn.requestId;
  const turnIndex=new Map<string,HistoricalTurn>(),visibleReplies=new Set<string>();
  for(const turn of turns){const key=turnKey(turn);
    if(!turnIndex.has(key))turnIndex.set(key,turn);
    if(turn.outcome)visibleReplies.add(key);
  }
  let previous:typeof inputs[number]|undefined;
  for(const input of inputs){
    const turn=turnIndex.get(turnKey(input));
    if(previous?.outcome&&turn&&!visibleReplies.has(turnKey(previous)))turn.precedingReplyOmitted=true;
    if(input.outcome)previous=input;
  }
  const excludedRevisions=[...excluded.values()];
  const render=()=>JSON.stringify({protocol:snapshots.recentReplies?protocol+'\n'+recentProtocol:protocol,work:binding,turns:historicalTurnIndex(turns),excludedRevisions,
    publications:authority.publicationHistory(binding.workId).filter(p=>p.revision<binding.revision)});
  // Personal chat (owner 2026-11-28): the newest replies come back as text so a new revision still knows what Mira
  // just said. Newest first, at most 5, inside half of the room the history budget has left; older ones stay archived.
  if(snapshots.recentReplies){
    let room=Math.min(12000,Math.floor((maxBytes-Buffer.byteLength(render()))/2)),count=0;
    for(const turn of [...turns].reverse()){
      if(count>=5||room<=0)break;
      if(!turn.outcome||turn.replyOmitted||turn.outcome.state==='blocked')continue;
      const size=Buffer.byteLength(JSON.stringify(turn.outcome.message))+80;if(size>room)break;
      turn.recentReply={text:turn.outcome.message,semantics:'your-own-earlier-reply-not-evidence'};room-=size;count++;
    }
  }
  const text=render();
  const bytes=Buffer.byteLength(text);
  return {text,turns,status:{includedTurns:turns.length,excludedRevisions,redactedTurns,suppressedReplies,
    archivedReplies:turns.filter(turn=>turn.outcome).length,ambiguousTurns,bytes,maxBytes},
    allowsUserQuote:(source:string,quote:string)=>turns.some(turn=>turn.source===source&&contiguousUserQuote(turn,quote)),
    assertFits(){if(bytes>maxBytes)throw Error('work-history-exceeds-context-budget');}};
}
/** Literal provenance only, not semantic authority. A displayed host marker or
 * concatenation across a redaction is never a user quote. */
export function contiguousUserQuote(turn:Pick<HistoricalTurn,'message'|'retainedRanges'>,quote:string):boolean{
  if(!quote||quote.includes(RETIRED_SOURCE_MARKER))return false;
  const ranges=turn.retainedRanges??[{projectedStart:0,projectedEnd:turn.message.length}];
  return ranges.some(r=>turn.message.slice(r.projectedStart,r.projectedEnd).includes(quote));
}

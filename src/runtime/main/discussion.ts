/** Discussion mode (owner 2026-11-26; design and sources: docs/history/pre-20261130/plans/routing-and-cost.md#privacy-and-discussion-modes).
 * The top model of each connected vendor answers the same self-contained question. Against being led by peers:
 * - round 1 is independent: no participant sees another answer;
 * - at most one critique round, run only when Main names the specific conflicting claims; each participant sees the
 *   others anonymized and in a random order, must back every criticism with evidence, and may change its answer only for
 *   a named piece of new evidence (agreement, confidence or a majority are not evidence);
 * - Main sees anonymized, shuffled answers and selects one by its evidence (no vote, no blending); the label-to-vendor
 *   mapping is revealed only after the selection is recorded.
 * This module is pure: dispatch, storage and randomness seeds are injected, so the protocol is tested offline. */
import {createHash} from 'node:crypto';
import type {Family} from './review-chain.ts';

export type DiscussionAttempt={vendor:Family;model:string;reason:string};
export type DiscussionReply={state:'answered';receiptId?:string;text:string;route?:string;model?:string;reportedModel?:string|null;tried?:DiscussionAttempt[]}
  |{state:'unavailable';reason:string;tried?:DiscussionAttempt[];stopFallback?:boolean;
    /** The question may have reached the vendor. */
    unknown?:boolean};
export type DiscussionPin={route:string;model:string};
export type Discussant={family:Family;route:string;model:string;
  existing?:(key:string)=>Promise<DiscussionReply|undefined>;
  /** One tool-less call. `key` is unique per participant and round, for an idempotent attempt id. */
  ask:(prompt:string,key:string,signal?:AbortSignal,pin?:DiscussionPin)=>Promise<DiscussionReply>};
export type Seat={family:Family;route:string;model:string};
export type RoundEntry=Seat&({answer:string;changed?:boolean}|{unavailable:string;tried?:DiscussionAttempt[]});
export type DiscussionRecord={schema:'mira-discussion-1';id:string;question:string;reason:string;createdAt:number;
  /** Secret shuffle seed: Main sees the discussion id, so labels must not be derivable from it. */
  seed:string;
  round1:RoundEntry[];labels1:string[];
  critique?:{conflicts:string[];entries:RoundEntry[];labels:string[]};
  selected?:{label:string;round:1|2;reason:string;family:Family;route:string;model:string;at:number}};

export const MAX_QUESTION_CHARS=12000;
const LABELS1=['A','B','C','D'],LABELS2=['P','Q','R','S'];
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');

/** Deterministic Fisher-Yates from a seed, so a replayed discussion shows the same order. */
export function seededOrder(n:number,seed:string):number[]{
  const order=[...Array(n).keys()];let pool=hash(seed),at=0;
  for(let i=n-1;i>0;i--){
    if(at+8>pool.length){pool=hash(pool);at=0;}
    const j=parseInt(pool.slice(at,at+8),16)%(i+1);at+=8;
    [order[i],order[j]]=[order[j]!,order[i]!];
  }
  return order;
}

export function round1Prompt(question:string):string{
  return 'You are one of several independent experts. Answer the question below on your own: the others answer separately '
    +'and you will not see their answers now. Answer in the language of the question. Support each key claim with its '
    +'evidence or reasoning (a quote, a calculation, a verifiable fact or source), say plainly what you are unsure of, and '
    +'do not name yourself, your company or your model (answers are compared anonymously). End '
    +'with one line that starts with "CONCLUSION:" and states your answer in one or two sentences.\n\nQuestion:\n'+question;
}

export function critiquePrompt(question:string,own:string,others:readonly string[],conflicts:readonly string[]):string{
  return 'You answered the question below independently. Other experts answered it too; they are anonymous, listed in a '
    +'random order and not ranked. The disagreements to settle are listed first.\n\n'
    +'1. For each other answer, name its specific errors or omissions on these points, each backed by evidence (a quote, a '
    +'calculation, a verifiable fact or source). Do not criticize style.\n'
    +'2. Then give your final answer in full. Change your position only where a point shows, with evidence, that your answer '
    +'is wrong or incomplete. That others agree with each other, sound confident or form a majority is not evidence. For '
    +'every change, state which piece of evidence caused it.\n'
    +'3. Do not name yourself, your company or your model. End with two lines: "CONCLUSION:" with your final answer in one or two sentences, then "CHANGED: yes" or "CHANGED: no".\n\n'
    +'Question:\n'+question+'\n\nDisagreements:\n'+conflicts.map((c,i)=>`${i+1}. ${c}`).join('\n')
    +'\n\nYour earlier answer:\n'+own+'\n\n'+others.map((o,i)=>`Other answer ${i+1}:\n${o}`).join('\n\n');
}

const changedFlag=(text:string):boolean|undefined=>{
  const m=/^\s*CHANGED:\s*(yes|no)\b/im.exec(text.split('\n').slice(-6).join('\n'));return m?m[1]!.toLowerCase()==='yes':undefined;
};
const seat=(d:Seat):Seat=>({family:d.family,route:d.route,model:d.model});
async function ask(d:Discussant,prompt:string,key:string,signal?:AbortSignal,pin?:DiscussionPin):Promise<DiscussionReply>{
  try{const r=await d.ask(prompt,key,signal,pin);
    return r.state==='unavailable'||r.text.trim()?r:{state:'unavailable',reason:'empty-answer'};}
  catch(error){return {state:'unavailable',reason:String((error as Error)?.message??error).slice(0,300)};}
}
const answered=(e:RoundEntry):e is Seat&{answer:string;changed?:boolean}=>'answer' in e;

/** Round 1: every participant at once, none sees another. Fewer than two answers means no discussion (normal mode). */
export async function startDiscussion(o:{id:string;seed:string;question:string;reason:string;participants:readonly Discussant[];now:number;signal?:AbortSignal}):Promise<DiscussionRecord>{
  if(typeof o.seed!=='string'||o.seed.length<16)throw Error('discussion-seed-required');
  const question=o.question.trim();
  if(!question||question.length>MAX_QUESTION_CHARS)throw Error('discussion-question-invalid');
  const families=o.participants.map(p=>p.family);
  if(new Set(families).size!==families.length)throw Error('discussion-one-seat-per-vendor');
  const replies=await Promise.all(o.participants.map(p=>ask(p,round1Prompt(question),o.id+':1:'+p.family,o.signal)));
  const round1:RoundEntry[]=o.participants.map((p,i)=>{const r=replies[i]!;
    return r.state==='answered'?{family:p.family,route:r.route??p.route,model:r.model??p.model,answer:r.text}
      :{...seat(p),unavailable:r.reason,...(r.tried?.length?{tried:r.tried}:{})};});
  const shown=round1.map((e,i)=>({e,i})).filter(x=>answered(x.e)).map(x=>x.i);
  const order=seededOrder(shown.length,o.seed+':labels1');
  const labels1=round1.map(()=>'');order.forEach((k,pos)=>{labels1[shown[k]!]=LABELS1[pos]!;});
  return {schema:'mira-discussion-1',id:o.id,question,reason:o.reason,createdAt:o.now,seed:o.seed,round1,labels1};
}

/** Main's anonymized view: labels and texts only, in label order; never vendor, model, route or attempt ids. */
export function anonymousView(record:DiscussionRecord){
  const round=record.critique?2:1,entries=record.critique?record.critique.entries:record.round1,labels=record.critique?record.critique.labels:record.labels1;
  const answers=entries.map((e,i)=>({e,label:labels[i]!})).filter(x=>answered(x.e)&&x.label)
    .sort((a,b)=>a.label.localeCompare(b.label))
    .map(x=>({label:x.label,text:(x.e as {answer:string}).answer,...(round===2?{changed:(x.e as {changed?:boolean}).changed??null}:{})}));
  return {discussionId:record.id,round,answers,
    missing:entries.filter(e=>!answered(e)).length,
    selected:record.selected?{label:record.selected.label,round:record.selected.round}:null};
}

/** Round 2 (once): each participant that answered round 1 sees the other answers anonymized and shuffled for it. */
export async function critiqueDiscussion(record:DiscussionRecord,o:{conflicts:readonly string[];participants:readonly Discussant[];signal?:AbortSignal}):Promise<DiscussionRecord>{
  if(record.critique)throw Error('discussion-critique-already-run: one critique round per discussion');
  if(record.selected)throw Error('discussion-already-finished');
  const conflicts=o.conflicts.map(c=>c.trim()).filter(Boolean);
  if(!conflicts.length||conflicts.length>8||conflicts.some(c=>c.length>600))
    throw Error('discussion-conflicts-required: name the specific claims the answers disagree on (1 to 8)');
  const live=record.round1.map((e,i)=>({e,i})).filter(x=>answered(x.e));
  if(live.length<2)throw Error('discussion-needs-two-answers');
  const byFamily=new Map(o.participants.map(p=>[p.family,p]));
  const replies=await Promise.all(live.map(({e,i})=>{
    const participant=byFamily.get(e.family);
    if(!participant)return Promise.resolve<DiscussionReply>({state:'unavailable',reason:'round1-model-unavailable'});
    const others=live.filter(x=>x.i!==i);
    const order=seededOrder(others.length,record.seed+':critique-view:'+e.family);
    const texts=order.map(k=>(others[k]!.e as {answer:string}).answer);
    return ask(participant,critiquePrompt(record.question,(e as {answer:string}).answer,texts,conflicts),record.id+':2:'+e.family,o.signal,{route:e.route,model:e.model});
  }));
  const entries:RoundEntry[]=record.round1.map(e=>answered(e)?{...seat(e),unavailable:'not-asked'}:{...e});
  live.forEach(({i},k)=>{const r=replies[k]!;const s=seat(record.round1[i]!);
    // A participant that fails the critique keeps its round-1 answer, marked unchanged, so Main still sees every position.
    entries[i]=r.state==='answered'?{family:s.family,route:r.route??s.route,model:r.model??s.model,answer:r.text,...(changedFlag(r.text)!==undefined?{changed:changedFlag(r.text)}:{})}
      :{...s,answer:(record.round1[i] as {answer:string}).answer,changed:false};});
  const shown=entries.map((e,i)=>({e,i})).filter(x=>answered(x.e)).map(x=>x.i);
  const order=seededOrder(shown.length,record.seed+':labels2');
  const labels=entries.map(()=>'');order.forEach((k,pos)=>{labels[shown[k]!]=LABELS2[pos]!;});
  return {...record,critique:{conflicts,entries,labels}};
}

/** Record Main's choice of the latest round; returns the record and the now-revealed seating. */
export function finishDiscussion(record:DiscussionRecord,o:{label:string;reason:string;now:number}){
  if(record.selected)throw Error('discussion-already-finished');
  const reason=o.reason.trim();if(!reason||reason.length>4000)throw Error('discussion-selection-reason-required');
  const round:1|2=record.critique?2:1,entries=record.critique?record.critique.entries:record.round1,labels=record.critique?record.critique.labels:record.labels1;
  const index=labels.indexOf(o.label);
  if(index<0||!o.label||!answered(entries[index]!))throw Error('discussion-label-unknown: choose a label of the latest round');
  const chosen=entries[index]!;
  const next:DiscussionRecord={...record,selected:{label:o.label,round,reason,family:chosen.family,route:chosen.route,model:chosen.model,at:o.now}};
  return {record:next,reveal:{selected:{label:o.label,vendor:chosen.family,model:chosen.model},
    seats:entries.map((e,i)=>({label:labels[i]||null,vendor:e.family,model:e.model,...(answered(e)?{}:{missing:e.unavailable})}))}};
}

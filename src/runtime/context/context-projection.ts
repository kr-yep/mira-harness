import {type Message} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import type {Context} from '@earendil-works/chord/context';
import {defineExtension,defineTool,GenerationTask,hook} from '@earendil-works/pi-durable';
import {sourceIndex,projectContext,readMemory,hasRuleSource} from '../../pi/pi-context.mjs';
import {digest,type MainJournal,type AutomaticContextHandoff} from '../main/main-journal.ts';
import type {Binding} from '../main/work-authority.ts';
import {assertLocalContextBudget,checkLocalContextCapacity,LocalContextCapacityError,type LocalContextCounter,type LocalContextCapacity} from '../providers/local-context-budget.ts';
import {isLocalMainModel} from '../providers/local-main-connection.ts';

// Reuse the tested Pi projection algorithm. Durable owns the original transcript;
// these content-derived IDs are retrieval handles, not native entry IDs or copies.
// read_lesson results remain in conversations stored before Learn was removed (2026-11-30); keep them verbatim.
const protectedTools=new Set(['read_context','read_lesson','read_memory','read_conversation_turn','mira_memory']);
function index(scope:string,messages:readonly Message[],ref?:string){
  // Document receipts bind the exact payload and call identity. A generic
  // retrieval marker cannot replace that payload while retaining its receipt.
  // Preserve even malformed receipt-bearing messages; DocumentTools still
  // validates them, and pressure handling must stop rather than clip evidence.
  const branch=messages.filter(m=>m.role==='toolResult'&&!protectedTools.has(m.toolName)&&
    !(m.details&&typeof m.details==='object'&&Object.hasOwn(m.details,'documentReceiptId'))).map(message=>({
    id:'tool-'+digest(message),type:'message',message
  }));
  return sourceIndex(scope,branch,ref?{pinRefs:[ref]}:{});
}
export type ProjectionRecentGroups=1|3;
/** Rolling replacement rewrites the cached suffix on every round it fires; this policy
 * leaves the prefix alone until the request nears capacity, then archives once. */
export type CacheStablePolicy=Readonly<{schema:4;strategy:'cache-stable-high-water-v1';triggerTokens:number;ceilingTokens:number}>;
export type TurnBoundaryPolicy=Readonly<{schema:5;strategy:'turn-boundary-v1';highWater?:CacheStablePolicy}|
  {schema:5;strategy:'turn-boundary-pressure-v1';budget:LocalContextCounter['budget']}>;
const CACHE_STABLE_PROVIDERS=new Set(['anthropic','openai-codex']);
// A rewrite resends the whole request uncached, so it waits until reported usage nears the ceiling.
// The share is fixed: no reliable signal predicts how many calls remain to repay an earlier rewrite.
const CACHE_STABLE_TRIGGER_SHARE=0.85;
const BYTES_PER_TOKEN_ESTIMATE=3; // Low for English, so CJK-heavy output is not underestimated.
const MIN_ARCHIVED_SHARE_OF_TRIGGER=0.1; // Below this a further rewrite cannot move the request size.
export function cacheStablePolicy(contextWindow:number,maxTokens:number):CacheStablePolicy{
  const ceilingTokens=contextWindow-maxTokens;
  if(!Number.isSafeInteger(ceilingTokens)||ceilingTokens<2)throw Error('invalid-context-projection-policy');
  return {schema:4,strategy:'cache-stable-high-water-v1',ceilingTokens,
    triggerTokens:Math.floor(ceilingTokens*CACHE_STABLE_TRIGGER_SHARE)};
}
function assertCacheStablePolicy(value:Record<string,unknown>):asserts value is CacheStablePolicy{
  const expected=['ceilingTokens','schema','strategy','triggerTokens'];
  if(Object.keys(value).sort().join()!==expected.join()||value.strategy!=='cache-stable-high-water-v1'||
    !Number.isSafeInteger(value.triggerTokens)||!Number.isSafeInteger(value.ceilingTokens)||
    (value.triggerTokens as number)<1||(value.triggerTokens as number)>(value.ceilingTokens as number))
    throw Error('invalid-context-projection-policy');
}
// A revision keeps its selected input policy across restart and model changes.
// schema 1 without recentGroups is the original policy and always means three.
export function resolveContextProjectionPolicy(o:{journal:Pick<MainJournal,'get'|'fixed'>;key:string;newConversation:boolean;provider:string;model:string;
  counter?:LocalContextCounter;connectionProfile?:string;contextWindow?:number;maxTokens?:number}):ProjectionRecentGroups|undefined{
  const saved=o.journal.get<unknown>(o.key);
  if(saved===undefined){
    if(!o.newConversation)return undefined;
    if(CACHE_STABLE_PROVIDERS.has(o.provider)&&o.contextWindow!==undefined&&o.maxTokens!==undefined){
      o.journal.fixed(o.key,cacheStablePolicy(o.contextWindow,o.maxTokens));return 3;
    }
    const recentGroups=o.provider==='local-openai'&&isLocalMainModel(o.model)?1:3;
    if(recentGroups===1&&o.counter){
      assertLocalContextBudget(o.counter.budget);
      if(o.connectionProfile!==o.counter.budget.connectionProfile)throw Error('local-context-budget-profile-mismatch');
      o.journal.fixed(o.key,{schema:5,strategy:'turn-boundary-pressure-v1',budget:o.counter.budget} satisfies TurnBoundaryPolicy);
    }else o.journal.fixed(o.key,{schema:1,recentGroups});
    return recentGroups;
  }
  if(!saved||typeof saved!=='object'||Array.isArray(saved))throw Error('invalid-context-projection-policy');
  const policy=saved as Record<string,unknown>;
  // A stored policy only says how this conversation compacts. A changed model, window or connection applies from the
  // next request; it never refuses the conversation.
  if(policy.schema===4){assertCacheStablePolicy(policy);return 3;}
  if(policy.schema===5){
    if(policy.strategy==='turn-boundary-pressure-v1'&&Object.keys(policy).length===3){assertLocalContextBudget(policy.budget);return 1;}
    if(policy.strategy==='turn-boundary-v1'){
      if(Object.keys(policy).length===2)return 3;
      const highWater=policy.highWater as Record<string,unknown>|undefined;
      if(Object.keys(policy).length===3&&highWater?.schema===4){assertCacheStablePolicy(highWater);return 3;}
    }
    throw Error('invalid-context-projection-policy');
  }
  if(policy.schema===2||policy.schema===3){
    if(Object.keys(policy).length!==3||(policy.schema===2?policy.recentGroups!==1:policy.strategy!=='pressure-full-3-1'))
      throw Error('invalid-context-projection-policy');
    return 1;
  }
  if(policy.schema!==1||Object.keys(policy).some(key=>key!=='schema'&&key!=='recentGroups')||
    ('recentGroups' in policy&&policy.recentGroups!==1&&policy.recentGroups!==3))throw Error('invalid-context-projection-policy');
  return policy.recentGroups===1?1:3;
}
// JS inference narrows the frozen default to literal 3.
const project=projectContext as (messages:Message[],sources:ReturnType<typeof sourceIndex>,
  options:{recentGroups:ProjectionRecentGroups;compactActiveTurn?:boolean})=>ReturnType<typeof projectContext>;
export function projectDurableContext(scope:string,messages:readonly Message[],recentGroups:ProjectionRecentGroups=3){
  if(recentGroups!==1&&recentGroups!==3)throw Error('mira-invalid-projection');
  return project([...messages],index(scope,messages),{recentGroups});
}
const reportedContextTokens=(message:Message)=>{
  if(message.role!=='assistant')return undefined;
  const usage=message.usage,total=usage?usage.input+usage.cacheRead+usage.cacheWrite:0;
  return Number.isFinite(total)&&total>0?{input:total,output:usage.output}:undefined;
};
/** A pure function of the append-only transcript, so restart replay needs no saved state and
 * an archived output never returns. The size of each past request is judged from the usage the
 * provider reported for the request before it, plus what was appended since. */
export function projectCacheStableContext(scope:string,messages:readonly Message[],policy:CacheStablePolicy,archiveFrom=0){
  let highWater=0,archivedBytes=0,known:{input:number;output:number}|undefined,measuredAt=-1;
  const judge=(end:number)=>{
    const appended=Buffer.byteLength(JSON.stringify(messages.slice(measuredAt+1,end)))/BYTES_PER_TOKEN_ESTIMATE;
    const estimate=(known?known.input+known.output:0)+appended;
    if(estimate<policy.triggerTokens)return;
    const saved=projectDurableContext(scope,messages.slice(archiveFrom,end),3).stats.savedBytes,gain=saved-archivedBytes;
    const worthRewriting=gain>=policy.triggerTokens*MIN_ARCHIVED_SHARE_OF_TRIGGER*BYTES_PER_TOKEN_ESTIMATE;
    if(worthRewriting||(estimate>=policy.ceilingTokens&&gain>0)){highWater=end;archivedBytes=saved;}
  };
  for(const [position,message] of messages.entries()){
    if(position<archiveFrom||message.role!=='assistant')continue;
    judge(position);
    const reported=reportedContextTokens(message);
    if(reported){known=reported;measuredAt=position;}
  }
  judge(messages.length);
  const bytes=Buffer.byteLength(JSON.stringify(messages));
  if(!highWater)return {messages:[...messages],stats:{beforeBytes:bytes,afterBytes:bytes,savedBytes:0,archivedOutputs:0,archivedByNote:0,
    archivedRuleOutputs:0,summariesPreserved:true,units:'serialized-json-utf8-bytes-not-tokens',extraInferenceCalls:0,highWater}};
  const archived=projectDurableContext(scope,messages.slice(archiveFrom,highWater),3);
  const projected=[...messages.slice(0,archiveFrom),...archived.messages,...messages.slice(highWater)];
  const afterBytes=Buffer.byteLength(JSON.stringify(projected));
  return {messages:projected,stats:{...archived.stats,beforeBytes:bytes,afterBytes,savedBytes:bytes-afterBytes,highWater}};
}
export function readDurableToolOutput(scope:string,messages:readonly Message[],args:{ref:string;offset?:number;limit?:number}){
  return readMemory(index(scope,messages,args.ref),args);
}
type ProjectionStats=ReturnType<typeof projectDurableContext>['stats'];
type Projection='full'|'recent3'|'recent1'|'active-turn-compacted'|'older-turns-indexed'|'automatic-handoff';
type PressureStats=ProjectionStats&{capacity:LocalContextCapacity;pressure:{fullInputTokens:number|null;selectedInputTokens:number|null;
  selectedProjection:Projection;counterPreparations:number;omittedTurns?:number}};
class PressureCapacityError extends LocalContextCapacityError{
  readonly stats:PressureStats;readonly view:readonly Message[];
  constructor(stats:PressureStats,view:readonly Message[]){super(stats.capacity);this.stats=stats;this.view=view;}
}
/** An owner turn of this conversation: its exact history source and the message the owner sent. */
export type OwnerTurn={source:string;message:string};
const userText=(m:Message)=>m.role!=='user'?undefined:typeof m.content==='string'?m.content:
  m.content.flatMap(b=>b.type==='text'?[b.text]:[]).join('');
type TurnSource=ReturnType<typeof sourceIndex>;
const finalAnswer=(m:Message)=>m.role==='assistant'&&['stop','length'].includes(m.stopReason)&&
  !m.content.some(b=>b.type==='toolCall')&&m.content.some(b=>b.type==='text'&&b.text.trim());
function withArchiveIndex(m:Message,notice:string):Message{
  if(m.role!=='user')throw Error('context-archive-missing-owner');
  const content=typeof m.content==='string'?[{type:'text' as const,text:m.content}]:m.content;
  return {...m,content:[...content,{type:'text',text:notice}]};
}
/** Only a subsequent user message closes a range for projection. System messages and
 * protected evidence stay in place. Recall exposes text, never thinking, image bytes,
 * receipt details or tool arguments; Durable still owns the exact original entries. */
function turnArchives(scope:string,messages:readonly Message[]){
  const starts=messages.flatMap((m,i)=>m.role==='user'?[i]:[]);
  let previous:string|null=null;
  return starts.slice(0,-1).map((start,i)=>{
    const end=starts[i+1]!;
    const dialog=messages.slice(start,end).filter(m=>m.role!=='system');
    const answer=dialog.at(-1)!;
    if(!finalAnswer(answer))return {start,end,complete:false};
    const records=[];
    for(const m of dialog){
      if(m.role==='assistant'){
        if(m.content.some(b=>b.type==='toolCall'&&hasRuleSource(b.arguments)))return {start,end,complete:true};
        const content=m.content.filter(b=>b.type==='text').map(b=>b.text);
        if(content.length)records.push({role:m.role,content});
      }else if(m.role==='user'||m.role==='toolResult'){
        if(m.role==='toolResult'&&(protectedTools.has(m.toolName)||
          m.details&&typeof m.details==='object'&&Object.hasOwn(m.details,'documentReceiptId')))return {start,end,complete:true};
        if(Array.isArray(m.content)&&m.content.some(b=>b.type!=='text'))return {start,end,complete:true};
        records.push({role:m.role,content:m.content,...(m.role==='toolResult'?{toolName:m.toolName,toolCallId:m.toolCallId,isError:m.isError}:{})});
      }else return {start,end,complete:true};
    }
    const text=JSON.stringify({previous,records});
    const source=sourceIndex(scope,[{id:'turn-'+(i+1),type:'message',message:{role:'user',content:text}}]);
    const ref=source.sources.keys().next().value as string|undefined;
    if(!ref)return {start,end,complete:true};
    previous=ref;
    return {start,end,complete:true,source,ref,answer,outputs:dialog.filter(m=>m.role==='toolResult').length};
  });
}
function turnBoundaryPlan(scope:string,messages:readonly Message[]){
  const turns=turnArchives(scope,messages);
  const beforeBytes=Buffer.byteLength(JSON.stringify(messages));
  const latestComplete=turns.findLastIndex(t=>t.complete);
  // A protected or unfinished exchange stays, even if safe exchanges on either
  // side of it can be omitted. Also retain the latest complete exchange.
  const droppable=turns.flatMap((t,i)=>i<latestComplete&&t.ref?[i]:[]);
  const maxDrop=droppable.length;
  const turn=turns.length+1;
  const dialog=messages.filter(m=>m.role!=='system');
  const replay=(events:readonly AutomaticContextHandoff[],taskId?:string)=>events.findLast(event=>event.schema===1&&event.turn<=turn&&
    event.drop>0&&event.drop<=maxDrop&&(event.messageCount<dialog.length||event.messageCount===dialog.length&&(!taskId||event.taskId===taskId))&&
    digest(dialog.slice(0,event.messageCount))===event.transcriptHash)?.drop??0;
  const handoff=(drop:number,taskId:string):AutomaticContextHandoff=>({schema:1,taskId,turn,drop,messageCount:dialog.length,transcriptHash:digest(dialog)});
  const view=(drop:number)=>{
    const projected:Message[]=[];let at=0,archivedOutputs=0;
    const omitted=new Set(droppable.slice(0,drop)),lastOmitted=droppable[drop-1];
    for(const [i,t] of turns.entries()){
      projected.push(...messages.slice(at,t.start));
      const range=messages.slice(t.start,t.end);
      archivedOutputs+=t.outputs??0;
      if(omitted.has(i))projected.push(...range.filter(m=>m.role==='system'));
      else{
        const notices:string[]=[];
        if(lastOmitted!==undefined&&i===lastOmitted+1)notices.push(`[${drop} earlier turns are archived. Use mira_memory read on ${turns[lastOmitted]!.ref}; each archive links to the previous archived turn. find_work_history can search original turns.]`);
        if(t.ref&&t.outputs)notices.push(`[Earlier tool output and intermediate replies for this turn: mira_memory read ${t.ref}. Historical only; not a rerun or current verification.]`);
        if(notices.length)projected.push(withArchiveIndex(range[0]!,notices.join('\n')));
        const tail=notices.length?range.slice(1):range;
        projected.push(...(t.ref&&t.outputs?tail.filter(m=>m.role==='system'||m===t.answer):tail));
      }
      at=t.end;
    }
    projected.push(...messages.slice(at));
    const afterBytes=Buffer.byteLength(JSON.stringify(projected));
    return {messages:projected,stats:{beforeBytes,afterBytes,savedBytes:beforeBytes-afterBytes,archivedOutputs,archivedByNote:0,
      archivedRuleOutputs:0,summariesPreserved:true,units:'serialized-json-utf8-bytes-not-tokens',extraInferenceCalls:0}};
  };
  return {maxDrop,turn,replay,handoff,view};
}
const activeTurnStart=(messages:readonly Message[])=>Math.max(0,messages.findLastIndex(m=>m.role==='user'));
export function projectTurnBoundaryContext(scope:string,messages:readonly Message[],events:readonly AutomaticContextHandoff[]=[],taskId?:string,
  highWater?:CacheStablePolicy){
  const plan=turnBoundaryPlan(scope,messages);
  const boundary=plan.view(plan.replay(events,taskId));
  if(!highWater)return boundary;
  // Estimate the whole packet, but only rewrite outputs in the current turn.
  const projected=projectCacheStableContext(scope,boundary.messages,highWater,activeTurnStart(boundary.messages));
  return {messages:projected.messages,stats:{...boundary.stats,highWater:projected.stats.highWater,
    afterBytes:projected.stats.afterBytes,savedBytes:boundary.stats.beforeBytes-projected.stats.afterBytes,
    archivedOutputs:boundary.stats.archivedOutputs+projected.stats.archivedOutputs}};
}
export function readArchivedTurn(scope:string,messages:readonly Message[],args:{ref:string;offset?:number;limit?:number},allow?:(text:string)=>boolean){
  const archive=turnArchives(scope,messages).find(t=>t.ref===args.ref);
  const source:TurnSource|undefined=archive?.source;
  if(!source)return undefined;
  if(allow&&!allow(source.sources.get(args.ref)!.text))throw Error('mira-memory-reference-unavailable');
  return readMemory(source,args);
}
const MAX_INDEXED_TURNS=30,PREVIEW_CHARACTERS=60;
/** Plain chat has no tool output to archive, so a long conversation outgrows the context (ablation 2026-11-30: blocked
 * from turn 32 of 45, nothing archivable). This request view leaves out the oldest whole owner turns (the owner message,
 * the replies and tool rounds after it). The stored conversation is unchanged, and find_work_history / read_work_turn
 * read every omitted turn by its source. The first kept owner message carries the index. */
export function withoutOldestTurns(messages:readonly Message[],turns:readonly OwnerTurn[],drop:number){
  const starts:Array<{at:number;turn:OwnerTurn}>=[];let next=0;
  for(const [at,m] of messages.entries()){
    const text=userText(m);if(text===undefined||next>=turns.length)continue;
    if(text.startsWith(turns[next]!.message)){starts.push({at,turn:turns[next]!});next++;}
  }
  // The newest owner turn (the current request) always stays.
  const omitted=starts.slice(0,Math.max(0,Math.min(drop,starts.length-1)));
  if(!omitted.length)return undefined;
  const keptFrom=starts[omitted.length]!.at,first=messages[keptFrom]!;
  const listed=omitted.slice(-MAX_INDEXED_TURNS).map(({turn})=>{const chars=[...turn.message];
    return '- '+turn.source+'：'+chars.slice(0,PREVIEW_CHARACTERS).join('').replace(/\s+/g,' ')+(chars.length>PREVIEW_CHARACTERS?'…':'');});
  const index=['[Earlier in this conversation: the oldest '+omitted.length+' owner turns are left out of this request to fit the context. Nothing is lost:',
    'find_work_history searches them (empty query browses), read_work_turn reads one by source (kind=assistant for your own reply then).',
    ...(omitted.length>MAX_INDEXED_TURNS?['('+(omitted.length-MAX_INDEXED_TURNS)+' older ones not listed)']:[]),...listed,']'].join('\n');
  const content=typeof first.content==='string'?[{type:'text' as const,text:index+'\n\n'},{type:'text' as const,text:first.content}]
    :[{type:'text' as const,text:index+'\n\n'},...(first.content as Exclude<typeof first.content,string>)];
  return {messages:[...messages.slice(0,starts[0]!.at),{...first,content} as Message,...messages.slice(keptFrom+1)],omitted:omitted.length,
    removedBytes:Buffer.byteLength(JSON.stringify(messages.slice(starts[0]!.at,keptFrom)))};
}
/** Count complete evidence first. Each candidate is an ephemeral request view;
 * Durable originals, exact recall handles and protected groups are unchanged. */
export async function projectPressureContext(scope:string,messages:readonly Message[],counter:LocalContextCounter,turns:readonly OwnerTurn[]=[],
  boundary?:{events:readonly AutomaticContextHandoff[];taskId:string;accept:(event:AutomaticContextHandoff)=>boolean}){
  const plan=boundary?turnBoundaryPlan(scope,messages):undefined;
  const floor=plan&&boundary?plan.replay(boundary.events,boundary.taskId):0;
  const bytes=Buffer.byteLength(JSON.stringify(messages));
  const full=plan?plan.view(floor):{messages:[...messages],stats:{beforeBytes:bytes,afterBytes:bytes,savedBytes:0,archivedOutputs:0,archivedByNote:0,
    archivedRuleOutputs:0,summariesPreserved:true,units:'serialized-json-utf8-bytes-not-tokens',extraInferenceCalls:0}};
  type Candidate={projected:typeof full;capacity:LocalContextCapacity;projection:Projection;omittedTurns?:number};
  const candidates:Candidate[]=[];
  let preparations=0,fullInputTokens:number|null=null;
  const stats=(candidate:Candidate):PressureStats=>({...candidate.projected.stats,capacity:candidate.capacity,
    pressure:{fullInputTokens,selectedInputTokens:candidate.capacity.inputTokens,selectedProjection:candidate.projection,counterPreparations:preparations,
      ...(candidate.omittedTurns?{omittedTurns:candidate.omittedTurns}:{})}});
  async function measure(projected:typeof full,projection:Projection,omittedTurns?:number){
    preparations++;
    let capacity:LocalContextCapacity;
    try{capacity=await checkLocalContextCapacity(counter,{messages:[...projected.messages]});}
    catch(error){
      if(!(error instanceof LocalContextCapacityError))throw error;
      capacity=error.capacity;
      if(capacity.state==='unavailable')throw new PressureCapacityError(stats({projected,capacity,projection}),projected.messages);
    }
    if(projection==='full')fullInputTokens=capacity.inputTokens;
    const candidate:Candidate={projected,capacity,projection,...(omittedTurns?{omittedTurns}:{})};candidates.push(candidate);return candidate;
  }
  async function measureActive(base:Candidate,stage:'recent3'|'recent1'|'active-turn-compacted'){
    const from=activeTurnStart(base.projected.messages),active=base.projected.messages.slice(from);
    const archived=stage==='active-turn-compacted'
      ?project(active,index(scope,messages.slice(activeTurnStart(messages))),{recentGroups:1,compactActiveTurn:true})
      :projectDurableContext(scope,active,stage==='recent3'?3:1);
    if(archived.stats.savedBytes<=0)return;
    const view=[...base.projected.messages.slice(0,from),...archived.messages];
    const serialized=JSON.stringify(view);
    if(candidates.some(c=>JSON.stringify(c.projected.messages)===serialized))return;
    const afterBytes=Buffer.byteLength(serialized);
    return measure({messages:view,stats:{...base.projected.stats,afterBytes,savedBytes:bytes-afterBytes,
      archivedOutputs:base.projected.stats.archivedOutputs+archived.stats.archivedOutputs}},stage,base.omittedTurns);
  }
  let candidate=await measure(full,'full');
  if(plan&&boundary){
    if(candidate.capacity.state!=='blocked')return {messages:candidate.projected.messages,stats:stats(candidate)};
    // A different generation with the same transcript might already fit without the
    // cut. If it does not, reuse the matching event before enforcing the one-cut limit.
    const committedFloor=plan.replay(boundary.events);
    if(committedFloor>floor){
      candidate=await measure(plan.view(committedFloor),'automatic-handoff',committedFloor);
      if(candidate.capacity.state!=='blocked')return {messages:candidate.projected.messages,stats:stats(candidate)};
    }
    // First try a reversible pressure view, leaving an extra older exchange for
    // continuity. Each omitted exchange already has a transcript-backed ref.
    if(plan.maxDrop-1>committedFloor){
      candidate=await measure(plan.view(plan.maxDrop-1),'older-turns-indexed',plan.maxDrop-1);
      if(candidate.capacity.state!=='blocked')return {messages:candidate.projected.messages,stats:stats(candidate)};
    }
    // The minimal safe view establishes a durable floor, at most once per input.
    let pending:{base:Candidate;event:AutomaticContextHandoff}|undefined;
    if(plan.maxDrop>committedFloor&&!boundary.events.some(event=>event.turn===plan.turn)){
      const handoff=await measure(plan.view(plan.maxDrop),'automatic-handoff',plan.maxDrop);
      const event=plan.handoff(plan.maxDrop,boundary.taskId);
      if(handoff.capacity.state==='blocked')pending={base:handoff,event};
      else if(boundary.accept(event))return {messages:handoff.projected.messages,stats:stats(handoff)};
    }
    // Try the normal tool archiver, then compact small outputs and thinking if still blocked.
    let blocked=pending?.base??candidate;
    for(const {base,event} of [...(pending?[pending]:[]),{base:candidate,event:undefined}]){
      for(const stage of ['recent3','recent1','active-turn-compacted'] as const){
        const measured=await measureActive(base,stage);
        if(!measured)continue;
        if(measured.capacity.state!=='blocked'){
          if(!event||boundary.accept(event))return {messages:measured.projected.messages,stats:stats(measured)};
          break; // An uncommitted cut must never be sent.
        }
        if((measured.capacity.inputTokens??Infinity)<(blocked.capacity.inputTokens??Infinity))blocked=measured;
      }
    }
    throw new PressureCapacityError(stats(blocked),blocked.projected.messages);
  }
  if(candidate.capacity.state==='within-target')return {messages:candidate.projected.messages,stats:stats(candidate)};
  for(const groups of [3,1] as const){
    const projected=projectDurableContext(scope,messages,groups);
    // Protected/no-op candidates have the same actual packet; do not prepare twice.
    if(candidates.some(c=>JSON.stringify(c.projected.messages)===JSON.stringify(projected.messages)))continue;
    candidate=await measure(projected,groups===3?'recent3':'recent1');
    if(candidate.capacity.state==='within-target')return {messages:candidate.projected.messages,stats:stats(candidate)};
  }
  const fit=candidates.find(c=>c.capacity.state!=='blocked');
  if(fit)return {messages:fit.projected.messages,stats:stats(fit)};
  const compacted=await measureActive(candidate,'active-turn-compacted');
  if(compacted){
    candidate=compacted;
    if(candidate.capacity.state!=='blocked')return {messages:candidate.projected.messages,stats:stats(candidate)};
  }
  // Only when every view is over the cap: leave out the oldest owner turns of the smallest view, down to the target.
  // Tokens per byte come from that view's own measurement (it includes the fixed system prompt, so it overestimates
  // what a dropped turn frees and errs towards dropping more). At most three measurements.
  const base=candidates.reduce((a,b)=>(b.capacity.inputTokens??Infinity)<(a.capacity.inputTokens??Infinity)?b:a);
  const baseTokens=base.capacity.inputTokens;
  if(turns.length>1&&baseTokens!==null){
    const perByte=baseTokens/Math.max(1,Buffer.byteLength(JSON.stringify(base.projected.messages)));
    let drop=0;
    for(let tries=0;tries<3;tries++){
      // Smallest drop whose estimated size is within the target, and always more than the last measured one.
      let cut:ReturnType<typeof withoutOldestTurns>;
      for(let n=drop+1;;n++){
        const next=withoutOldestTurns(base.projected.messages,turns,n);
        if(!next||next.omitted<n){cut=next&&next.omitted>drop?next:undefined;break;}
        cut=next;if(baseTokens-next.removedBytes*perByte<=base.capacity.targetInputTokens)break;
      }
      if(!cut)break;
      drop=cut.omitted;
      const afterBytes=Buffer.byteLength(JSON.stringify(cut.messages));
      candidate=await measure({messages:cut.messages,stats:{...base.projected.stats,afterBytes,savedBytes:bytes-afterBytes}},'older-turns-indexed',cut.omitted);
      if(candidate.capacity.state!=='blocked')return {messages:candidate.projected.messages,stats:stats(candidate)};
    }
  }
  throw new PressureCapacityError(stats(candidate),candidate.projected.messages);
}
export function durableContextProjection(o:{journal:MainJournal;binding:Binding;recentGroups?:ProjectionRecentGroups;counter?:LocalContextCounter;
  pressure?:boolean;cacheStable?:CacheStablePolicy;turnBoundary?:boolean;turnHighWater?:CacheStablePolicy;
  recordAutomaticHandoff?:(event:AutomaticContextHandoff)=>boolean;allowArchivedTurn?:(text:string)=>boolean;
  capacityChecked?:(capacity:LocalContextCapacity)=>void;capacityFailed?:(error:LocalContextCapacityError,proof?:{taskId:string;viewHash:string})=>void;guard:()=>void;readMessages:(context:Context)=>Promise<readonly Message[]>}){
  const scope='conversation:'+o.binding.workId+':'+o.binding.revision;
  return defineExtension({name:'mira-context-projection',
    hooks:[hook(GenerationTask,{async beforeRequest(request,api){
      if(o.pressure&&o.counter){
        o.guard();
        try{
          const turns=o.turnBoundary?[]:o.journal.workInputs(o.binding.workId,o.binding.revision+1)
            .filter(t=>t.revision===o.binding.revision&&t.origin==='user')
            .map(t=>({source:'input:conversation:'+o.binding.workId+':'+t.revision+':'+t.requestId,message:t.message}));
          const boundary=o.turnBoundary?{events:o.journal.automaticContextHandoffs(scope),taskId:String(api.taskId),
            accept:(event:AutomaticContextHandoff)=>o.recordAutomaticHandoff?.(event)??false}:undefined;
          const selected=await projectPressureContext(scope,request.messages,o.counter,turns,boundary);o.guard();
          o.journal.put('context-projection:'+scope,selected.stats);o.capacityChecked?.(selected.stats.capacity);return {messages:selected.messages};
        }catch(error){
          if(error instanceof PressureCapacityError){
            o.guard();o.journal.put('context-projection:'+scope,error.stats);
            // This hook precedes MainJournal reservation. Bind the stop to the
            // rejected generation and its exact ephemeral message view.
            o.capacityFailed?.(error,{taskId:String(api.taskId),viewHash:digest(error.view)});
          }
          throw error;
        }
      }
      if(o.cacheStable){
        o.guard();const selected=projectCacheStableContext(scope,request.messages,o.cacheStable);o.guard();
        o.journal.put('context-projection:'+scope,selected.stats);return {messages:selected.messages};
      }
      o.guard();const projected=o.turnBoundary?projectTurnBoundaryContext(scope,request.messages,o.journal.automaticContextHandoffs(scope),String(api.taskId),o.turnHighWater):
        projectDurableContext(scope,request.messages,o.recentGroups);o.guard();
      if(o.counter){
        try{
          const capacity=await checkLocalContextCapacity(o.counter,{messages:[...projected.messages]});o.guard();
          o.journal.put('context-projection:'+scope,{...projected.stats,capacity});
          o.capacityChecked?.(capacity);
        }catch(error){
          if(error instanceof LocalContextCapacityError){
            o.guard();o.journal.put('context-projection:'+scope,{...projected.stats,capacity:error.capacity});
            o.capacityFailed?.(error,{taskId:String(api.taskId),viewHash:digest(projected.messages)});
          }
          throw error;
        }
        return {messages:projected.messages};
      }
      o.journal.put('context-projection:'+scope,projected.stats);return {messages:projected.messages};
    }})],tools:[defineTool({name:'mira_memory',description:o.turnBoundary?
      'Read archived text from an earlier turn in this conversation by reference; follow nextOffset for the rest.':
      'Read an earlier tool output that was replaced by a reference in this conversation; follow nextOffset for the rest.',
      replay:'safe',executionMode:'sequential',parameters:Type.Object({action:Type.Literal('read'),ref:Type.String({pattern:'^m_[a-f0-9]{40}$'}),
        offset:Type.Optional(Type.Integer({minimum:0})),limit:Type.Optional(Type.Integer({minimum:1,maximum:8000}))},{additionalProperties:false}),
      async execute(args,_api,context){
        o.guard();const messages=await o.readMessages(context);o.guard();
        const archive=o.turnBoundary?readArchivedTurn(scope,messages,args,o.allowArchivedTurn):undefined;
        return {output:[{type:'text',text:JSON.stringify(archive??readDurableToolOutput(scope,messages,args))}]};
      }
    })]});
}

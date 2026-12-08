import {GenerationTask,defineExtension,hook,section,type HookApi} from '@earendil-works/pi-durable';
import type {Context} from '@earendil-works/chord/context';
import type {Message} from '@earendil-works/pi-ai';
import type {MainJournal} from '../main/main-journal.ts';

export type Budget={maxCalls:number;counted:number;remainingCalls:number;expiresAt:number;expired:boolean;protocol?:string};
/** What Main is shown: the remaining call count of a finite grant. The standing (unbounded) grant shows nothing. */
export const budgetText=(b:Pick<Budget,'maxCalls'|'remainingCalls'>|undefined):string|undefined=>
 b&&b.maxCalls<Number.MAX_SAFE_INTEGER?JSON.stringify({remainingCalls:b.remainingCalls}):undefined;
export type BudgetPolicyMode='section-per-input-v1'|'section-per-input-v2'|'input-snapshot-v1'|'legacy';
type Ledger=Pick<MainJournal,'calls'|'resources'>;
const memoKey='mira-main-request-budget';
const nativeModes:readonly BudgetPolicyMode[]=['section-per-input-v1','section-per-input-v2'];
export const isSectionPerInput=(mode:BudgetPolicyMode)=>nativeModes.includes(mode);
/** Local Main and the Claude CLI gateway collapse every system delta into the leading block that precedes
 * the whole history (the CLI appends it as one system-prompt file), so a value that changes per request
 * forces a full prefill there and a full cache rewrite here (observed 2026-11-21: ~31-35K cache-write tokens
 * per Claude CLI Main call, cache reads only the CLI's own base prompt). This mode renders the turn-start
 * observation once per input; read_resources has live values. */
const SNAPSHOT_PROVIDERS:readonly string[]=Object.freeze(['local-openai','claude-cli']);
export const capturesTurnBudget=(mode:BudgetPolicyMode)=>isSectionPerInput(mode)||mode==='input-snapshot-v1';
/** Sections observed byte-identical across Anthropic Main revisions. Any other
 * section, including future ones, is treated as revision-dependent. */
// tool_history_protocol stays listed for the same reason: stored conversations carry it (removed 2026-11-30).
export const STABLE_PREFIX_SECTIONS:readonly string[]=Object.freeze(['tool_history_protocol','mira','main_policy',
 // tool_disclosure stays listed: conversations stored before on-demand disclosure was removed (2026-11-30) carry it.
 'owner_provider_policy','context_handoff','tool_disclosure']);

export function captureTurnBudget(journal:Pick<MainJournal,'resources'|'get'|'fixedBatch'>,conversationKey:string,requestId:string,message:string):Budget{
 const key='turn-budget:'+conversationKey+':'+requestId;
 const saved=journal.get<Budget>(key);if(saved!==undefined){
  journal.fixedBatch([['input:'+conversationKey+':'+requestId,{message}],[key,saved]]);return saved;
 }
 const {maxCalls,counted,remainingCalls,expiresAt,expired}=journal.resources();
 const budget:Budget={maxCalls,counted,remainingCalls,expiresAt,expired};
 // An interruption cannot persist an input without its immutable observation.
 journal.fixedBatch([['input:'+conversationKey+':'+requestId,{message}],[key,budget]]);
 return budget;
}

export function resolveBudgetPolicy(o:{
 journal:Pick<MainJournal,'get'|'fixed'>;
 conversationKey:string;
 newConversation:boolean;
 provider:string;
 model?:unknown;
}):BudgetPolicyMode{
 const key='main-request-budget-policy:'+o.conversationKey;
 const saved=o.journal.get<{mode:string}>(key);
 const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
 const compat=object(o.model)&&object(o.model.compat)?o.model.compat:undefined;
 const hasCompat=compat?.supportsMidConvoSystemMessages===true&&compat?.supportsMidConvoToolChanges===true;
 // openai-codex renders later system messages as developer items and later tool additions as additional
 // tools, so the leading instructions and tools stay fixed and native per-input sections append.
 const codexCompat=o.provider==='openai-codex'&&compat?.supportsMidConvoSystemMessages===true&&compat?.supportsAdditionalTools===true;
 const nativeCompat=(o.provider==='anthropic'&&hasCompat)||codexCompat;
 if(saved!==undefined){
  const mode=object(saved)?saved.mode:undefined;
  if(!object(saved)||Object.keys(saved).length!==1||(!nativeModes.includes(mode as BudgetPolicyMode)&&mode!=='legacy'&&mode!=='input-snapshot-v1')){
   throw Error('invalid-main-request-budget-policy');
  }
  // A Main switch (owner's selector) meets the mode the conversation started with. The modes only shape how sections
  // are laid out for the provider's prompt cache, so a provider that cannot use the saved mode continues in 'legacy',
  // which works with any history. The saved mode is kept: switching back restores it.
  if(mode==='input-snapshot-v1')return SNAPSHOT_PROVIDERS.includes(o.provider)?'input-snapshot-v1':'legacy';
  if(isSectionPerInput(mode as BudgetPolicyMode)){
   if(!nativeCompat)return 'legacy';
   return mode as BudgetPolicyMode;
  }
  return 'legacy';
 }
 // New revisions get the split stable prefix; pinned v1 revisions keep their exact wire view.
 if(o.newConversation&&nativeCompat){
  o.journal.fixed(key,{mode:'section-per-input-v2'});
  return 'section-per-input-v2';
 }
 if(o.newConversation&&SNAPSHOT_PROVIDERS.includes(o.provider)){
  o.journal.fixed(key,{mode:'input-snapshot-v1'});
  return 'input-snapshot-v1';
 }
 return 'legacy';
}

/** Normalize only the initial baseline, retaining immutable history and later deltas. */
export function mainInitialSystemMessages(messages:readonly Message[]):readonly Message[]{
 const idx=messages.findIndex(m=>m.role==='system');
 if(idx===-1)throw Error('main-initial-system-baseline-missing');
 for(let i=0;i<idx;i++){
  if(messages[i]?.role!=='user')throw Error('main-initial-system-baseline-missing');
 }
 const baseline=messages[idx];
 if(baseline?.role!=='system')throw Error('main-initial-system-baseline-missing');
 if(!Array.isArray(baseline.toolsAdded)||!baseline.toolsAdded.length||
   (baseline.toolsRemoved!==undefined&&(!Array.isArray(baseline.toolsRemoved)||baseline.toolsRemoved.length)))
  throw Error('main-initial-system-baseline-missing');
 if(idx===0)return messages;
 return [baseline,...messages.slice(0,idx),...messages.slice(idx+1)];
}

const splitView=(messages:readonly Message[])=>{
 const head=messages[0];
 if(head?.role!=='system'||!Array.isArray(head.toolsAdded)||Object.keys(head.sections??{}).some(k=>!STABLE_PREFIX_SECTIONS.includes(k)))return false;
 let i=1;while(messages[i]?.role==='user')i++;
 const moved=messages[i];
 return i>1&&moved?.role==='system'&&moved.toolsAdded===undefined&&typeof moved.sections==='object';
};

/** v2 request view: only stable sections stay in the cached leading system block;
 * revision-dependent sections follow the initial user as a native system message.
 * Durable history is unchanged and later SDK deltas still patch sections by name. */
export function mainStablePrefixMessages(messages:readonly Message[]):readonly Message[]{
 if(splitView(messages))return messages;
 const ordered=mainInitialSystemMessages(messages),baseline=ordered[0];
 if(baseline?.role!=='system')throw Error('main-initial-system-baseline-missing');
 const stable:Record<string,string|null>={},moving:Record<string,string|null>={};
 for(const [name,text] of Object.entries(baseline.sections??{}))(STABLE_PREFIX_SECTIONS.includes(name)?stable:moving)[name]=text;
 let i=1;while(ordered[i]?.role==='user')i++;
 if(i===1)throw Error('main-initial-system-baseline-missing');
 return [{...baseline,sections:stable},...ordered.slice(1,i),
  {role:'system',content:'',sections:moving,timestamp:baseline.timestamp},...ordered.slice(i)];
}

/** Stable planning observation for one generation, never a reservation or renewal. */
export async function mainRequestBudget(journal:Ledger,api:Pick<HookApi,'taskId'|'memo'>,runtimeId:string,context:Context):Promise<Budget|undefined>{
 const saved=await api.memo<Budget>(memoKey,context);if(saved)return saved;
 // Preserve legacy request hashes: only generations without prior admissions
 // can acquire this new prefix. A cached observation survives replay unchanged.
 const prefix=runtimeId+':'+api.taskId+':request:';
 if(journal.calls().some(call=>call.id.startsWith(prefix)))return undefined;
 const {maxCalls,counted,remainingCalls,expiresAt,expired}=journal.resources();
 return api.memo<Budget>(memoKey,{maxCalls,counted,remainingCalls,expiresAt,expired},context);
}

export function mainRequestBudgetExtension(o:{
 journal:Ledger;
 runtimeId:()=>string;
 guard:()=>void;
 mode?:BudgetPolicyMode;
 currentBudget?:()=>Budget|undefined;
}){
 if(o.mode==='input-snapshot-v1'){
  // No view rewrite: the local transport already folds sections into one leading block.
  return defineExtension({
   name:'mira-main-request-budget',
   sections:[section('main_request_budget',()=>{
    o.guard();return budgetText(o.currentBudget?.());
   })],
   hooks:[hook(GenerationTask,{async beforeRequest(){
    o.guard();if(!o.currentBudget?.())throw Error('missing-turn-budget-snapshot');return undefined;
   }})]
  });
 }
 if(o.mode&&isSectionPerInput(o.mode)){
  const view=o.mode==='section-per-input-v2'?mainStablePrefixMessages:mainInitialSystemMessages;
  return defineExtension({
   name:'mira-main-request-budget',
   sections:[section('main_request_budget',()=>{
    o.guard();return budgetText(o.currentBudget?.());
   })],
   hooks:[hook(GenerationTask,{async beforeRequest(request){
    o.guard();const b=o.currentBudget?.();
    if(!b)throw Error('missing-turn-budget-snapshot');
    return {messages:view(request.messages)};
   }})]
  });
 }
 return defineExtension({name:'mira-main-request-budget',hooks:[hook(GenerationTask,{async beforeRequest(request,api,context){
  o.guard();const budget=await mainRequestBudget(o.journal,api,o.runtimeId(),context);o.guard();if(!budget)return;
  const shown=budgetText(budget);if(shown===undefined)return;
  const text='<main_request_budget>\n'+shown+'\n</main_request_budget>';
  const messages=[...request.messages],index=messages.findLastIndex(message=>message.role==='system'),prior=messages[index];
  // Update only the ephemeral request view. Retain message order and the
  // stable instruction prefix; the observation follows existing sections.
  if(prior?.role==='system')messages[index]={...prior,sections:{...prior.sections,main_request_budget:text}};
  else messages.unshift({role:'system',timestamp:0,content:'',sections:{main_request_budget:text}});
  return {messages};
 }})]});
}

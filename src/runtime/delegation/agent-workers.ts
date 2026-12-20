import {openrouterModels,compactionTokens} from '../providers/openrouter-main.ts';
import {isAbsolute,join,resolve} from 'node:path';
import {mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync,statSync,existsSync} from 'node:fs';
import {relative,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {AgyWorker,type AgyGrant,type AgyAttempt,type AgySettings} from './agy-worker.ts';
import type {AgySession,AgySessionOptions} from './agy-session.ts';
import {ChildAgentSession,adaptiveStallWindow,adaptiveReviewDeadline,type ChildKind,type ChildTierHelpers,type ReviewSample} from './child-agent-session.ts';
import {CheckedSession,type CheckedSessionOptions} from '../main/checked-session.ts';
import type {CheckProfile} from '../artifacts/verification-process.ts';
import type {WorkAuthority} from '../main/work-authority.ts';
import {randomUUID} from 'node:crypto';
import {quotaRouteFor} from '../usage/quota-reserve.ts';
import type {OpenRouterSpend} from '../providers/openrouter-main.ts';
import type {QuotaRoute} from '../usage/provider-usage-monitor.ts';
import type {SpawnAgy} from './agy-process.ts';
import type {LocalProcessOptions} from './agy-local-process.ts';
import {OneShotReviewSession,validateLocalReviewEndpoint,agyReviewConfig,type ReviewKind,type LocalReviewPost} from './review-sessions.ts';
import type {AgyCliExecute} from '../providers/agy-cli-main.ts';

export const THINKING=['off','minimal','low','medium','high','xhigh','max'] as const;
/** Host configuration of one child-agent route. Models are exact ids; an optional ":<thinking>" suffix pins effort. */
export type AgentRouteName='pi-agent'|'claude-agent'|'pi-review'|'claude-review'|'agy-review'|'agy-claude-review'|'local-review'|
  'pi-discuss'|'claude-discuss'|'agy-discuss'|'agy-claude-discuss';
export type ReviewRouteName=Extract<AgentRouteName,`${string}-review`>;
/** Discussion-mode routes (owner 2026-11-26): one-shot, tool-less answerers like the review routes, kept apart from them so
 * a discussion never spends review calls, feeds review deadlines or leaves a review pool needing reconciliation. */
export type DiscussionRouteName=Extract<AgentRouteName,`${string}-discuss`>;
/** `pi`/`claude` run a ChildAgentSession; `agy` (Gemini via agy CLI) and `local` (Qwen via loopback vLLM) are one-shot
 * reviewer sessions and are allowed only on their own review route. */
export type AgentKind=ChildKind|ReviewKind;
export type AgentRouteConfig={route:AgentRouteName;kind:AgentKind;
  executable:string;prefixArgs?:string[];stateDir:string;
  grant:Omit<AgyGrant,'executable'|'persistent'>&{candidateWorkspace:{root:string;sources?:string[]}};
  /** Ids of workspace checks the owner attests run model-written code only in an offline container. */
  loopChecks?:string[];maxRepairs?:number;
  /** Reviewer route/model used after checks pass; the reviewer is its own admitted attempt. */
  reviewer?:{route:ReviewRouteName;model:string};
  /** Required for, and only allowed on, `local-review`: literal loopback http base URL and an absolute API key file path. */
  endpoint?:{baseUrl:string;apiKeyFile:string}};
export const agentRouteNames={'pi-agent':{tool:'pi_agent',prefix:'piagent-'},'claude-agent':{tool:'claude_agent',prefix:'claudeagent-'},
  'pi-review':{tool:'pi_review',prefix:'pireview-'},'claude-review':{tool:'claude_review',prefix:'claudereview-'},
  'agy-review':{tool:'agy_review',prefix:'agyreview-'},'agy-claude-review':{tool:'agy_claude_review',prefix:'agyclaudereview-'},'local-review':{tool:'local_review',prefix:'localreview-'},
  'pi-discuss':{tool:'pi_discuss',prefix:'pidiscuss-'},'claude-discuss':{tool:'claude_discuss',prefix:'claudediscuss-'},
  'agy-discuss':{tool:'agy_discuss',prefix:'agydiscuss-'},'agy-claude-discuss':{tool:'agy_claude_discuss',prefix:'agyclaudediscuss-'}} as const;
export const isReviewRoute=(route:AgentRouteName)=>route.endsWith('-review');
export const isDiscussionRoute=(route:AgentRouteName):route is DiscussionRouteName=>route.endsWith('-discuss');
/** Tool-less one-call routes: reviewers and discussion answerers. Neither has a candidate workspace or Main tools. */
export const isOneShotRoute=(route:AgentRouteName)=>isReviewRoute(route)||isDiscussionRoute(route);
/** Kinds that exist only as one-shot sessions, each bound to its own routes. */
const reviewOnlyKinds:Record<ReviewKind,readonly AgentRouteName[]>={agy:['agy-review','agy-claude-review','agy-discuss','agy-claude-discuss'],local:['local-review']};
const isReviewOnlyKind=(kind:AgentKind):kind is ReviewKind=>Object.hasOwn(reviewOnlyKinds,kind);

export function splitModel(id:string):{model:string;thinking?:string}{
  const i=id.lastIndexOf(':');const level=i>0?id.slice(i+1):'';
  return (THINKING as readonly string[]).includes(level)?{model:id.slice(0,i),thinking:level}:{model:id};
}
export const agentPoolName=(route:string,pool:string)=>`${route}-${pool}`.slice(0,80);
/** Provider whose subscription window a model consumes; OpenRouter free models and local routes have none. */
export function agentQuotaRoute(kind:AgentKind,modelId:string):QuotaRoute|undefined{
  const {model}=splitModel(modelId);
  if(kind==='claude')return 'claude';
  // The Antigravity CLI reports two independent pools: gemini-* models spend the "Gemini Models" windows
  // (quota route 'agy'); AGY-hosted claude-* models spend the "Claude and GPT models" windows ('agyThirdParty').
  // Owner 2026-12-12: a spent 3p weekly window must not block Gemini calls (「你用到的是他們gpt那格的額度」).
  if(kind==='agy')return /^gemini-/.test(model)?'agy':'agyThirdParty';
  if(kind==='local')return undefined;
  return quotaRouteFor(model.split('/')[0]!);
}
/** Owner 2026-11-17 admits exact Fable 5.2 on native Claude; older Fable holds remain.
 * Pi models are provider/id. OpenRouter models (openrouter/vendor/model) are admitted for drafting children since the
 * owner narrowed the data rule to local models only (2026-12-02: 「其實我希望的只有本機模型資料不要外送啦」) and asked for
 * OpenRouter now (2026-12-07: 「現在接」); they are paid, so each child turn holds an allowance from the monthly ledger.
 * Review and discussion routes never take them (main.ts): that would be a paid fallback. */
export function assertAgentModels(config:AgentRouteConfig){
  const reviewKind=isReviewOnlyKind(config.kind);
  if(!['pi','claude','agy','local'].includes(config.kind))throw Error('agent-kind-unknown:'+String(config.kind));
  if(reviewKind&&!reviewOnlyKinds[config.kind as ReviewKind].includes(config.route))
    throw Error(isOneShotRoute(config.route)?'agent-kind-route-mismatch:'+config.kind:'agent-kind-review-only:'+config.kind);
  if(!reviewKind&&(config.route==='agy-review'||config.route==='agy-claude-review'||config.route==='local-review'||config.route==='agy-discuss'||config.route==='agy-claude-discuss'))throw Error('agent-kind-route-mismatch:'+config.kind);
  if(config.route==='local-review')validateLocalReviewEndpoint(config.endpoint);
  else if(config.endpoint!==undefined)throw Error('agent-endpoint-only-for-local-review');
  if(reviewKind&&config.prefixArgs?.length)throw Error('review-session-has-no-prefix-args');
  if(config.kind==='local'&&Object.keys(config.grant.models).length!==1)throw Error('local-review-needs-exactly-one-served-model');
  for(const id of Object.keys(config.grant.models)){
    if(reviewKind&&/fable/i.test(id))throw Error('agent-model-disallowed:fable');
    if(config.kind==='agy'){
      if(config.route.startsWith('agy-claude-')){
        if(!/^claude-(?:sonnet|opus)-\d+(?:[-.]\d+)*-(low|medium|high)$/.test(id))throw Error('agy-claude-review-model-must-be-exact-claude-id:'+id);
        continue;
      }
      // Exact Google Gemini ids only (same rule as the agy Main gateway); no ":thinking" suffix, the id carries the effort.
      if(!/^gemini-[a-z0-9.-]+-(low|medium|high|xhigh)$/.test(id))throw Error('agy-review-model-must-be-exact-gemini-id:'+id);
      continue;
    }
    if(config.kind==='local'){
      // The served model id the endpoint reports; lowercase so the shared worker grant admits it.
      if(!/^[a-z0-9][a-z0-9.-]{0,100}$/.test(id))throw Error('local-review-model-must-be-served-id:'+id);
      continue;
    }
    const {model}=splitModel(id);
    if(/fable/i.test(model)&&(config.kind!=='claude'||model!=='claude-fable-5-2'))throw Error('agent-model-disallowed:fable');
    if(config.kind==='pi'){
      const [provider,...rest]=model.split('/');
      if(!provider||!rest.length)throw Error('pi-agent-model-needs-provider:'+id);
      if(!['openai-codex','anthropic','openrouter'].includes(provider))throw Error('pi-agent-provider-not-included:'+provider);
      if(provider==='openrouter'&&(isOneShotRoute(config.route)||config.route!=='pi-agent'))throw Error('openrouter-only-for-drafting-agents:'+config.route);
    }else if(!/^claude-[a-z0-9.-]+$/.test(model))throw Error('claude-agent-model-must-be-exact-id:'+id);
  }
}

/** Advisory liveness history: the plain model key holds inter-event gaps; "review:<model>" holds [wallMs,promptBytes] of
 * completed reviews. Any malformed value reads as empty and is replaced on the next append, so a bad file never breaks a route. */
type History=Record<string,unknown>;
const REVIEW='review:';
function readHistory(path:string):History{try{const v=JSON.parse(readFileSync(path,'utf8'));return v&&typeof v==='object'&&!Array.isArray(v)?v:{};}catch{return {};}}
export const gapSeries=(h:History,key:string):number[]=>Array.isArray(h[key])?(h[key] as unknown[]).filter((n):n is number=>typeof n==='number'&&Number.isFinite(n)&&n>=0):[];
/** Pairs [wallMs,promptBytes] for completed reviews; a third element 1 marks a review cut at its deadline (wallMs = that deadline). */
export const reviewSeries=(h:History,key:string):ReviewSample[]=>Array.isArray(h[key])?(h[key] as unknown[]).flatMap(p=>Array.isArray(p)&&
  (p.length===2||p.length===3&&p[2]===1)&&p.slice(0,2).every(n=>typeof n==='number'&&Number.isFinite(n)&&n>0)?
  [{wallMs:p[0] as number,promptBytes:p[1] as number,...(p.length===3?{timedOut:true}:{})}]:[]):[];
function appendHistory(path:string,model:string,gaps:number[]){
  const h=readHistory(path);h[model]=[...gapSeries(h,model),...gaps.filter(n=>Number.isFinite(n)&&n>=0)].slice(-2000);
  const tmp=`${path}.${randomUUID()}.tmp`;writeFileSync(tmp,JSON.stringify(h));renameSync(tmp,path);
}
/** Completed reviews teach the deadline; a review that ran to its deadline (review 2026-11-23) is recorded too, so the
 * next one of that model gets the ceiling instead of the same cut. Other failures teach nothing. History is advisory. */
function recordReview(path:string,model:string,r:{state:string;wallMs?:number},promptBytes:number,deadlineMs:number){
  if(!(promptBytes>0)||typeof r.wallMs!=='number'||!(r.wallMs>0))return;
  try{
    if(r.state==='completed')appendReview(path,model,{wallMs:r.wallMs,promptBytes});
    else if(r.wallMs>=0.9*deadlineMs)appendReview(path,model,{wallMs:deadlineMs,promptBytes,timedOut:true});
  }catch{/* history is advisory */}
}
function appendReview(path:string,model:string,sample:ReviewSample){
  const h=readHistory(path),key=REVIEW+model;
  h[key]=[...reviewSeries(h,key),sample].slice(-200).map(s=>s.timedOut?[s.wallMs,s.promptBytes,1]:[s.wallMs,s.promptBytes]);
  const tmp=`${path}.${randomUUID()}.tmp`;writeFileSync(tmp,JSON.stringify(h));renameSync(tmp,path);
}

/** Resolve host-granted same-provider tier helpers (Astra/Luna for Pi Sol, Fable advisor for Claude) for drafting children only.
 * Never crosses providers, never picks an ungranted model, and never enables helpers on paid OpenRouter or review/discussion routes. */
export function resolveChildTierHelpers(kind:ChildKind,activeModel:string,grantedModels:readonly string[]):ChildTierHelpers|undefined{
  const {model:base}=splitModel(activeModel);
  if(base.startsWith('openrouter/'))return undefined;
  const pick=(patterns:readonly RegExp[])=>{
    for(const re of patterns){
      const match=grantedModels.find(id=>re.test(id));
      if(match)return match;
    }
    return undefined;
  };
  if(kind==='pi'&&base.startsWith('openai-codex/')){
    const advisor=/astra/i.test(base)?undefined:pick([
      /^openai-codex\/gpt-6\.2-astra:xhigh$/,/^openai-codex\/gpt-6\.2-astra:high$/,
      /^openai-codex\/gpt-6-astra:xhigh$/,/^openai-codex\/gpt-6-astra:high$/,
      /^openai-codex\/gpt-\d+(?:\.\d+)?-astra:(?:xhigh|high)$/,
    ]);
    const fast=/luna/i.test(base)?undefined:pick([
      /^openai-codex\/gpt-6-luna:high$/,/^openai-codex\/gpt-6-luna:medium$/,
      /^openai-codex\/gpt-5\.6-luna:high$/,/^openai-codex\/gpt-\d+(?:\.\d+)?-luna:(?:high|medium)$/,
    ]);
    return advisor||fast?{...(advisor?{advisor}:{}),...(fast?{fast}:{})}:undefined;
  }
  if(kind==='claude'&&/^claude-(?:sonnet|opus)-/i.test(base)){
    const raw=pick([/^claude-fable-5-2(?::|$)/]);
    const advisor=raw?splitModel(raw).model:undefined;
    return advisor?{advisor}:undefined;
  }
  return undefined;
}

export function createAgentWorker(o:{config:AgentRouteConfig;filename:string;authority:WorkAuthority;
  approve:(attempt:AgyAttempt)=>boolean;checks:CheckProfile[];settings:AgySettings;skipChecks?:(requestId?:string)=>boolean;
  webTools?:import('../web/web-tools.ts').ValidatedWebToolsConfig;
  imageCapable?:(model:string)=>boolean;
  review?:CheckedSessionOptions['review'];spawnChild?:SpawnAgy;childLocal?:LocalProcessOptions;runCheck?:CheckedSessionOptions['runCheck'];
  /** Privacy mode for drafting children. Repair prompts are masked like the first prompt. Placeholders the child writes
   * into its candidate copy become the values once a turn settles, so Main reviews and publishes real text; before the
   * next turn of that child they are masked again, so the child never reads a value. */
  privacy?:{active:(requestId:string|undefined)=>boolean;followUp:(requestId:string|undefined,prompt:string)=>string;
    mask:(text:string)=>string;restore:(text:string)=>string;
    /** Placeholders in the text that this conversation never issued (a child invented or copied them). */
    unknown:(text:string)=>string[]};
  /** Paid OpenRouter children: each child turn first holds allowanceMicros in the monthly ledger (refused, unsent, when
   * the month has no room), the child is stopped once its reported spend reaches it, and the hold settles to the billed
   * total. Required when the route grants any openrouter/ model. */
  openRouter?:{spend:OpenRouterSpend;allowanceMicros:number};
  /** Optional host quota cache coordinates so Pi tier helpers enforce the same reserve before sending. */
  quotaGate?:{cachePath:string;maxUsedPercent:number;maxAgeMs:number};
  /** Test seams for the one-shot `agy`/`local` reviewer sessions. */
  executeAgy?:AgyCliExecute;postLocal?:LocalReviewPost}):AgyWorker{
  const c=o.config;assertAgentModels(c);
  const paid=(model:string)=>splitModel(model).model.startsWith('openrouter/');
  let catalog:ReturnType<typeof openrouterModels>|undefined;
  const openrouterCatalog=()=>catalog??=openrouterModels();
  if(Object.keys(c.grant.models).some(paid)&&(!o.openRouter||!Number.isSafeInteger(o.openRouter.allowanceMicros)||o.openRouter.allowanceMicros<=0))
    throw Error('openrouter-agent-needs-monthly-ledger');
  if(!isAbsolute(c.executable)||!isAbsolute(c.stateDir))throw Error('invalid-agent-route-paths');
  const allowClaude=c.kind==='agy'&&c.route.startsWith('agy-claude-');
  if(c.kind==='agy')for(const model of Object.keys(c.grant.models))agyReviewConfig(c.executable,model,{allowClaude});
  const reviewOnly=isOneShotRoute(c.route),frame=isDiscussionRoute(c.route)?'discussion' as const:'review' as const;
  const web=!reviewOnly&&o.webTools?.enabled?o.webTools:undefined;
  const candidateWebTools=[
    ...(c.kind==='claude'&&web?.nativeSearch?['WebSearch']:[]),
    ...(c.kind==='pi'&&web?.hostTools?['web_search','web_fetch']:[]),
    ...(c.kind==='claude'&&web?.hostTools?['mcp__mira_web__web_search','mcp__mira_web__web_fetch']:[]),
  ];
  if(reviewOnly&&(c.loopChecks?.length||c.reviewer))throw Error('review-route-has-no-loop-or-reviewer');
  if(c.reviewer&&!isReviewRoute(c.reviewer.route))throw Error('reviewer-must-use-a-review-route');
  const wanted=c.loopChecks??[];
  const checks=wanted.map(id=>{const p=o.checks.find(x=>x.id===id);if(!p)throw Error('agent-loop-check-not-admitted:'+id);return p;});
  const maxRepairs=c.maxRepairs??3;
  mkdirSync(c.stateDir,{recursive:true});
  const historyPath=join(c.stateDir,'liveness.json');
  // Pools are namespaced per route: routes share one attempts database, and a pool with another worker's running attempt
  // reads as needing reconciliation. Without this a reviewer could never start while its drafter's attempt is running.
  const ns=(pool:string)=>agentPoolName(c.route,pool);
  const grant:AgyGrant={...c.grant,models:Object.fromEntries(Object.entries(c.grant.models).map(([m,p])=>[m,ns(p)])),
    ...(c.grant.maxPerPool?{maxPerPool:Object.fromEntries(Object.entries(c.grant.maxPerPool).map(([p,n])=>[ns(p),n]))}:{}),
    executable:c.executable,persistent:true,deadlineProfile:c.grant.deadlineProfile??'agy-long-v1'};
  const createSession=(s:AgySessionOptions):AgySession=>{
    if(c.kind==='agy'||c.kind==='local'){
      // One tool-less model call per attempt; no cwd at all (agy gets its own empty private directory per call).
      const one=new OneShotReviewSession({kind:c.kind,frame,executable:c.executable,model:s.model,allowClaude,endpoint:c.endpoint,conversationId:s.conversationId,
        maximumTimeoutMs:s.maximumTimeoutMs??grant.timeoutMs,beforeTurn:s.beforeTurn,nativePages:s.nativePages,onEvent:s.onEvent,
        executeAgy:o.executeAgy,postLocal:o.postLocal});
      // Same adaptive wall deadline as child reviewers (owner 2026-11-23: 「改成自適應」, after a local review of a
      // 76-row ledger hit the fixed 900 s timeout): k x p95 of this model's completed reviews, floor 3 min, the route
      // grant timeout as the hard ceiling; cold start or a prompt larger than any sample gets the ceiling.
      return {get available(){return one.available;},get busy(){return one.busy;},localExecution:()=>one.localExecution(),
        onEvent:(h:(e:Record<string,unknown>)=>void)=>one.onEvent(h),onFault:(h:(r:string)=>void)=>one.onFault(h),close:()=>one.close(),
        turn:async(input:Parameters<OneShotReviewSession['turn']>[0])=>{
          const promptBytes=typeof input.prompt==='string'?Buffer.byteLength(input.prompt):0;
          const timeoutMs=promptBytes>0?adaptiveReviewDeadline(reviewSeries(readHistory(historyPath),REVIEW+s.model),promptBytes,input.timeoutMs):input.timeoutMs;
          const r=await one.turn({...input,timeoutMs});
          recordReview(historyPath,s.model,r,promptBytes,timeoutMs);
          return r;}} as unknown as AgySession;
    }
    const kind:ChildKind=c.kind;
    const {model,thinking}=splitModel(s.model);
    // A reviewer never starts in the source workspace: it gets an empty directory and no tools; the host sends the candidate files.
    const cwd=reviewOnly?join(c.stateDir,'review-cwd'):resolve(s.cwd);if(reviewOnly)mkdirSync(cwd,{recursive:true});
    const rawHelpers=reviewOnly?undefined:resolveChildTierHelpers(kind,s.model,Object.keys(c.grant.models));
    const tierHelpers=rawHelpers?{...rawHelpers,...(o.quotaGate?{quotaFile:o.quotaGate.cachePath,maxUsedPercent:o.quotaGate.maxUsedPercent,maxAgeMs:o.quotaGate.maxAgeMs}:{})}:undefined;
    const child=new ChildAgentSession({kind,executable:c.executable,prefixArgs:c.prefixArgs,cwd,model,thinking,noTools:reviewOnly,
      ...(tierHelpers?{tierHelpers}:{}),
      ...(web?{webTools:web}:{}),
      ...(reviewOnly?{frame}:{}),
      beforeTurn:s.beforeTurn,
      nativePages:s.nativePages,imageInput:o.imageCapable?.(s.model)===true,
      stateDir:join(c.stateDir,'sessions'),conversationId:s.conversationId,maximumTimeoutMs:s.maximumTimeoutMs??grant.timeoutMs,
      stallWindowMs:Math.min(s.maximumTimeoutMs??grant.timeoutMs,adaptiveStallWindow(gapSeries(readHistory(historyPath),s.model))),
      onEvent:s.onEvent},o.spawnChild,o.childLocal);
    const observed={get available(){return child.available;},get busy(){return child.busy;},localExecution:()=>child.localExecution(),
      onEvent:(h:(e:Record<string,unknown>)=>void)=>child.onEvent(h),onFault:(h:(r:string)=>void)=>child.onFault(h),close:()=>child.close(),
      turn:async(input:Parameters<ChildAgentSession['turn']>[0])=>{
        // A reviewer streams text, so the stall window never fires on a runaway reply; bound its wall time by past reviews.
        const promptBytes=Buffer.byteLength(input.prompt);
        const timeoutMs=reviewOnly?adaptiveReviewDeadline(reviewSeries(readHistory(historyPath),REVIEW+s.model),promptBytes,input.timeoutMs):input.timeoutMs;
        let r:Awaited<ReturnType<ChildAgentSession['turn']>>;
        if(paid(s.model)){
          const spend=o.openRouter!.spend,id=`agent:${c.route}:${randomUUID()}`,allowance=o.openRouter!.allowanceMicros;
          try{await spend.admit(id,allowance,input.signal);}
          catch(error){return {state:'not-started' as const,reason:String((error as Error)?.message??error).slice(0,200),wallMs:0,stdout:'',stderr:'',exitCode:null};}
          const priced=openrouterCatalog().find(m=>'openrouter/'+m.id===model);
          const compactAboveTokens=priced?compactionTokens(priced,allowance/1_000_000):undefined;
          try{r=await child.turn({...input,timeoutMs,maxCostUsd:allowance/1_000_000,...(compactAboveTokens?{compactAboveTokens}:{})});}
          catch(error){spend.settle(id,{sent:true});throw error;}
          // A completed turn whose every call carried OpenRouter's billed total settles at that total. Any other turn
          // (stopped, cut at its allowance, unclear) is charged its whole allowance, or what it already reported if more.
          spend.settle(id,r.state==='not-started'?{sent:false}:r.state==='completed'&&r.costReported?{sent:true,costUsd:r.actualCostUsd??0}:
            {sent:true,atLeastUsd:r.actualCostUsd});
          if(r.state==='unconfirmed'&&r.reason==='cost-limit'){const usd=(v:number)=>'USD '+v.toFixed(4);
            r={...r,response:'Stopped by the host at the per-turn limit for paid agents: it spent '+(typeof r.actualCostUsd==='number'?usd(r.actualCostUsd):'an unknown amount')+
              ', and each turn may spend at most '+usd(allowance/1_000_000)+' (openRouterAgentAllowanceUsd in the host settings). The month still has room. '+
              'Any files it wrote stay in its copy, unchecked. Tell the owner; do not resend the same task unasked.'};}
        }else r=await child.turn({...input,timeoutMs});
        if(reviewOnly&&r.state==='completed'){
          // Native CLIs can stay open waiting on stdin after the answer. Settle a one-shot call only after they close.
          const localExecution=await child.close();
          r={...r,localExecution,...(localExecution.state==='stopped'?{}:{state:'unconfirmed',reason:'child-termination-unknown'})};
        }
        // Only completed turns teach the window; a stall must not widen the next one.
        if(r.state==='completed'&&r.liveness)try{appendHistory(historyPath,s.model,r.liveness.gapsMs);}catch{/* history is advisory */}
        if(reviewOnly)recordReview(historyPath,s.model,r,promptBytes,timeoutMs);
        return r;}};
    // Review routes get no loop: they cannot run checks, repair or call another reviewer (depth 1).
    if(reviewOnly)return observed as unknown as AgySession;
    const candidateRoot=resolve(s.cwd),privacy=o.privacy;
    const checked=new CheckedSession(observed,{cwd:resolve(s.cwd),checks,maxRepairs,review:o.review,runCheck:o.runCheck,skipChecks:o.skipChecks,
      ...(privacy?{followUp:privacy.followUp,
        afterChild:(id:string|undefined)=>{if(privacy.active(id))rewriteCandidate(candidateRoot,privacy.restore);},
        beforeChild:(id:string|undefined)=>{if(privacy.active(id))rewriteCandidate(candidateRoot,privacy.mask);}}:{})});
    if(!privacy)return checked as unknown as AgySession;
    return {get available(){return checked.available;},get busy(){return checked.busy;},localExecution:()=>checked.localExecution(),
      onEvent:(h:(e:Record<string,unknown>)=>void)=>checked.onEvent(h),onFault:(h:(r:string)=>void)=>checked.onFault(h),close:()=>checked.close(),
      turn:async(input:Parameters<CheckedSession['turn']>[0])=>{
        const on=privacy.active(input.requestId);
        if(on)rewriteCandidate(candidateRoot,privacy.mask);
        const r=await checked.turn(input);
        // A child that may still be running keeps its masked files; restore only once it has stopped (completed turns
        // were already restored before checks and review).
        if(r.state==='unconfirmed')return r;
        const unknown:string[]=[];
        rewriteCandidate(candidateRoot,text=>{unknown.push(...privacy.unknown(text));return privacy.restore(text);});
        if(!unknown.length)return r;
        return {...r,response:(r.response??'')+'\n\nHost note: the candidate files contain placeholders this conversation never issued ('
          +[...new Set(unknown)].slice(0,10).join(', ')+'); treat those parts as unreliable.'};}} as unknown as AgySession;
  };
  return new AgyWorker(o.filename,o.authority,grant,o.approve,undefined,Date.now,
    {...o.settings,webTools:undefined,candidateWebTools,createSession,sessionNamespace:c.route,agentModelIds:true});
}

/** Rewrites text files of a candidate copy in place (host policy folders and binary or large files skipped). */
function rewriteCandidate(root:string,transform:(text:string)=>string){
  const walk=(dir:string,depth:number)=>{if(depth>12)return;
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(['.git','.agents','node_modules'].includes(entry.name))continue;
      const path=join(dir,entry.name);
      if(entry.isDirectory()){walk(path,depth+1);continue;}
      if(!entry.isFile()||statSync(path).size>1024*1024)continue;
      const bytes=readFileSync(path);if(bytes.includes(0))continue;
      const text=bytes.toString('utf8'),next=transform(text);
      if(next!==text)writeFileSync(path,next);
    }};
  if(existsSync(root))walk(root,0);
}

/** Candidate files for a reviewer, excluding host policy folders; bounded so a review packet stays small. */
const SNAPSHOT_EXCLUDED=['.agents','.git','.gemini','.claude','.pi','.npmrc'];
const excludedName=(name:string)=>SNAPSHOT_EXCLUDED.includes(name)||name.startsWith('.env');
/** True when candidateSnapshot never records this relative path, so its absence from a snapshot says nothing about the file. */
export const snapshotExcluded=(path:string)=>path.split('/').some(excludedName);
export type SnapshotFile={path:string;sha256:string;content:string|null;omitted?:'binary'};
export function candidateSnapshot(root:string,maxBytes=200*1024):SnapshotFile[]{
  const out:SnapshotFile[]=[];let total=0;
  const visit=(dir:string)=>{for(const item of readdirSync(dir,{withFileTypes:true})){
    // Excluded names never reach a reviewer; a changed excluded file has no receipt entry, so publication fails closed.
    if(excludedName(item.name)||item.isSymbolicLink())continue;
    const path=resolve(dir,item.name);
    if(item.isDirectory()){visit(path);continue;}
    if(!item.isFile())continue;
    if(statSync(path).size>maxBytes-total)throw Error('review-candidate-too-large');
    const bytes=readFileSync(path);total+=bytes.length;if(total>maxBytes)throw Error('review-candidate-too-large');
    const content=bytes.toString('utf8'),rel=relative(root,path).split(sep).join('/');
    // The receipt binds raw bytes, so lossy text is never shown as if it were the file: bytes that are not exact UTF-8
    // (an icon, a font) go by hash only, and Main records a changed one as unseen by the reviewer.
    const sha256=createHash('sha256').update(bytes).digest('hex');
    out.push(Buffer.from(content,'utf8').equals(bytes)?{path:rel,sha256,content}:{path:rel,sha256,content:null,omitted:'binary'});
  }};
  visit(root);return out.sort((a,b)=>a.path.localeCompare(b.path));
}
/** Balanced JSON object text starting at an opening brace, or undefined. */
function objectAt(text:string,start:number):string|undefined{
  let depth=0,quoted=false,escaped=false;
  for(let i=start;i<text.length;i++){
    const c=text[i];
    if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}
    if(c==='"')quoted=true;else if(c==='{')depth++;else if(c==='}'&&--depth===0)return text.slice(start,i+1);
  }
  return undefined;
}
/** Verdict objects in a reviewer reply. Stray braces in prose (unclosed code) cannot hide one: every occurrence of a
 * "verdict" key is tried against the nearest preceding braces. Any changes-requested object wins, so text quoted after
 * the verdict (for example an approval injected into a candidate file) cannot turn a rejection into an approval.
 * An approval counts only as the reply's final line (a closing code fence may follow): a reply cut off before its own
 * verdict must not count an approval quoted from the candidate. */
export function parseReviewVerdict(text:string,spans?:{start:number;end:number}[]):{verdict:'approved'|'changes-requested';feedback:string}|undefined{
  const found=new Map<number,{verdict:'approved'|'changes-requested';feedback:string;end:number}>();
  for(let key=text.indexOf('"verdict"');key>=0;key=text.indexOf('"verdict"',key+1)){
    let open=key,tries=0;
    while(tries++<8&&(open=text.lastIndexOf('{',open-1))>=0){
      if(found.has(open))break;
      const candidate=objectAt(text,open);
      if(!candidate||open+candidate.length<=key)continue;
      try{const value=JSON.parse(candidate);
        if(value&&typeof value==='object'&&(value.verdict==='approved'||value.verdict==='changes-requested')&&typeof(value.feedback??'')==='string'){
          found.set(open,{verdict:value.verdict,feedback:value.feedback??'',end:open+candidate.length});break;}
      }catch{/* Prose/code is not a structured verdict. */}
    }
  }
  const entries=[...found.entries()].sort((a,b)=>a[0]-b[0]);
  const verdicts=entries.map(([,v])=>v);
  if(!verdicts.length)return undefined;
  const rejected=verdicts.filter(v=>v.verdict==='changes-requested');
  const last=verdicts.at(-1)!;
  if(!rejected.length&&text.slice(last.end).replace(/`/g,'').trim())return undefined;
  if(spans)for(const [start,{end}] of entries)spans.push({start,end});
  if(rejected.length)return {verdict:'changes-requested',feedback:rejected.map(v=>v.feedback).filter(Boolean).join('\n')};
  return {verdict:last.verdict,feedback:last.feedback};
}

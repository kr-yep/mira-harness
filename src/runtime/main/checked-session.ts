import {createHash} from 'node:crypto';
import type {AgyInput,AgyResult} from '../delegation/agy-process.ts';
import type {LocalExecution} from '../delegation/agy-local-process.ts';
import {runCheck as defaultRunCheck,type CheckProfile,type CheckResult} from '../artifacts/verification-process.ts';

type Event=Record<string,unknown>;
export type SessionLike={readonly available:boolean;readonly busy:boolean;localExecution():LocalExecution|undefined;
  onEvent(handler:(event:Event)=>void):void;onFault(handler:(reason:string)=>void):void;
  turn(input:Pick<AgyInput,'prompt'|'timeoutMs'|'signal'>):Promise<AgyResult>;close():Promise<LocalExecution>};
export type CheckReceipt={id:string;state:CheckResult['state'];exitCode:number|null;reason?:string;wallMs:number;stdoutTail:string;stderrTail:string};
export type ReviewVerdict={state:'approved'|'changes-requested'|'unavailable';requestId?:string;route?:string;model?:string;feedback?:string;reason?:string;reviewerFamily?:string|null;sameFamily?:boolean|null;stopChain?:boolean};
export type LoopReceipt={rounds:number;repairs:number;stoppedBy:'passed'|'no-progress'|'repair-cap'|'no-checks'|'deadline'|'repair-input-too-large'|'repair-not-sent'|'repair-unconfirmed'|'review-unavailable'|'review-changes-requested';
  checks:CheckReceipt[];history:{round:number;failing:string[];signature:string}[];
  /** Verdict on the returned candidate only; absent when the last change was never reviewed. Earlier verdicts are in reviewHistory. */
  review?:ReviewVerdict;reviewHistory?:ReviewVerdict[];
  /** Time ran out while waiting to review work that had passed its checks: the reviewer, not the worker, was slow. */
  deadlineInReview?:boolean};
export type CheckedSessionOptions={cwd:string;checks:CheckProfile[];
  skipChecks?:(requestId?:string)=>boolean;
  /** Hard cap on repair turns. The loop also stops early when a repair leaves the failure unchanged. */
  maxRepairs:number;
  /** Separately admitted reviewer attempt (own grant, pool and quota gate); never spawned by the child. */
  review?:(context:{requestId?:string;cwd:string;task:string;response:string;checks:CheckReceipt[];signal?:AbortSignal})=>Promise<ReviewVerdict>;
  runCheck?:(profile:CheckProfile,cwd:string,signal?:AbortSignal)=>Promise<CheckResult>;now?:()=>number;
  /** Privacy mode: rewrites each repair prompt before it reaches the child, as the host did the first prompt. */
  followUp?:(requestId:string|undefined,prompt:string)=>string;
  /** Privacy mode: called after each completed child turn (child stopped) and before each repair turn. */
  afterChild?:(requestId:string|undefined)=>void;beforeChild?:(requestId:string|undefined)=>void};

const plural=(n:number,word:string)=>n+' '+word+(n===1?'':'s');
/** One plain line telling Main how the host loop ended. A pass is stated only when checks passed and, if a reviewer is configured, it approved. */
export function loopLine(loop:LoopReceipt,reviewerConfigured:boolean,checksConfigured=loop.checks.length):string{
  const failing=loop.checks.filter(c=>c.state!=='passed').map(c=>c.id),repairs=loop.repairs?' after '+plural(loop.repairs,'repair')+' ('+plural(loop.rounds,'round')+')':'';
  const why:Partial<Record<LoopReceipt['stoppedBy'],string>>={
    'no-progress':'a repair changed nothing','repair-cap':'the repair limit was reached','deadline':'time ran out',
    'repair-input-too-large':'the failure output was too large to send back for repair','repair-not-sent':'the repair request was not sent',
    'repair-unconfirmed':'the repair request has an unknown outcome and must not be resent'};
  // "passed" needs every configured check to have run on the returned files and passed; a deadline or an unconfirmed repair leaves that unknown.
  const unverified=(loop.stoppedBy==='deadline'&&!loop.deadlineInReview)||loop.stoppedBy==='repair-unconfirmed';
  const checks=!checksConfigured?'none configured'
    :unverified?'not verified ('+why[loop.stoppedBy]+')'+repairs
    :loop.checks.length===checksConfigured&&!failing.length?'passed'+repairs
    :'not passed'+(failing.length?' ('+failing.join(', ')+')':'')+(why[loop.stoppedBy]?'; '+why[loop.stoppedBy]:'')+repairs;
  const r=loop.review,named=r?.model?(r.reviewerFamily?r.model+' ('+r.reviewerFamily+')':r.route?r.model+' via '+r.route:r.model):'the reviewer',who=named+(r?.sameFamily?' [同家審查]':'');
  const review=!r?(reviewerConfigured?'not run'+(why[loop.stoppedBy]?' ('+why[loop.stoppedBy]+')':''):'none configured')
    :r.state==='approved'?'approved by '+who
    :r.state==='changes-requested'?'changes requested by '+who+(r.feedback?' - '+tail(r.feedback,4000):'')
    :'unavailable'+(r.reason?' ('+r.reason+')':'')+'; this is not an approval';
  return 'Checks: '+checks+'. Review: '+review+'.'+(loop.reviewHistory?.length?' Earlier reviews asked for changes '+loop.reviewHistory.length+'x; repaired since.':'');
}
const tail=(s:string,n:number)=>s.length>n?s.slice(-n):s;
/** Signature of a failure: which checks failed with which normalized output. Digits, hashes and paths vary between
 * runs without meaning progress, so they are masked before hashing. */
export function failureSignature(receipts:CheckReceipt[]):string{
  const norm=(s:string)=>s.replace(/[0-9a-f]{16,}/gi,'#').replace(/\d+(\.\d+)?/g,'0').replace(/[A-Za-z]:[\\/][^\s"']*/g,'<path>').slice(-2000);
  return createHash('sha256').update(JSON.stringify(receipts.filter(r=>r.state!=='passed').map(r=>[r.id,r.state,norm(r.stdoutTail),norm(r.stderrTail)]))).digest('hex').slice(0,16);
}

/** Wrap a child session so one delegated task runs its own loop: draft, run host-admitted checks on the candidate
 * copy, send failures back for repair, optionally ask a separately admitted reviewer, then return one receipt.
 * Checks are host profiles only; the child cannot add commands. */
export class CheckedSession implements SessionLike {
  private inner:SessionLike;private o:CheckedSessionOptions;private handler?:(event:Event)=>void;
  constructor(inner:SessionLike,o:CheckedSessionOptions){
    if(!Number.isInteger(o.maxRepairs)||o.maxRepairs<0||o.maxRepairs>8)throw Error('invalid-repair-cap');
    this.inner=inner;this.o=o;
  }
  get available(){return this.inner.available;}
  get busy(){return this.inner.busy;}
  localExecution(){return this.inner.localExecution();}
  onEvent(handler:(event:Event)=>void){this.handler=handler;this.inner.onEvent(handler);}
  onFault(handler:(reason:string)=>void){this.inner.onFault(handler);}
  close(){return this.inner.close();}
  private phase(phase:string,extra:Event={}){try{this.handler?.({event:'phase',state:phase,...extra});}catch{/* journal failure does not change the loop */}}
  private async check(deadline:number,now:()=>number,signal?:AbortSignal):Promise<CheckReceipt[]>{
    const run=this.o.runCheck??defaultRunCheck,out:CheckReceipt[]=[];
    for(const profile of this.o.checks){
      const remaining=Math.floor(deadline-now());
      if(remaining<=0||signal?.aborted)break;
      const r=await run({...profile,timeoutMs:Math.min(profile.timeoutMs,remaining)},this.o.cwd,signal);
      out.push({id:profile.id,state:r.state,exitCode:r.exitCode,...(r.reason?{reason:r.reason}:{}),wallMs:r.wallMs,
        stdoutTail:tail(r.stdout,4000),stderrTail:tail(r.stderr,2000)});
    }
    return out;
  }
  /** The loop of the latest turn, for tests and diagnostics; Main sees only the plain line below. */
  lastLoop?:LoopReceipt;
  private attach(result:AgyResult,loop:LoopReceipt,checksConfigured=this.o.checks.length):AgyResult{
    this.lastLoop=loop;
    // Stored with the attempt so Main can learn which effort is enough (owner 2026-12-07: 「自己學會決定推理強度」).
    return {...result,loop:{repairs:loop.repairs,stoppedBy:loop.deadlineInReview?'review-deadline':loop.stoppedBy,...(loop.review?{review:loop.review.state}:{})},response:(result.response??'')+'\n\n'+loopLine(loop,!!this.o.review,checksConfigured)};
  }
  /** Every task this child conversation was given, so a follow-up is reviewed against the original task too. */
  private tasks:string[]=[];
  private reviewTask(prompt:string):string{
    this.tasks.push(prompt);
    if(this.tasks.length===1)return prompt;
    const all=this.tasks.map((t,i)=>(i?'--- follow-up '+i+' ---\n':'--- original task ---\n')+t).join('\n\n');
    return Buffer.byteLength(all)<=256*1024?all:'--- original task ---\n'+this.tasks[0]!.slice(0,64*1024)+'\n\n--- latest follow-up ---\n'+prompt;
  }
  async turn(input:Pick<AgyInput,'prompt'|'timeoutMs'|'signal'>&{requestId?:string}):Promise<AgyResult>{
    const skipChecks=!!this.o.skipChecks?.(input.requestId);
    const checksConfigured=skipChecks?0:this.o.checks.length;
    const now=this.o.now??Date.now,deadline=now()+input.timeoutMs;
    const reviewTask=this.reviewTask(input.prompt);
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),input.timeoutMs);
    input={...input,signal:input.signal?AbortSignal.any([input.signal,controller.signal]):controller.signal};
    try{
    this.phase('drafting');
    let result=await this.inner.turn(input);
    if(result.state!=='completed')return result;
    this.o.afterChild?.(input.requestId);
    const loop:LoopReceipt={rounds:0,repairs:0,stoppedBy:'no-checks',checks:[],history:[]};
    const repair=async(prompt:string)=>{
      if(Buffer.byteLength(prompt)>256*1024){loop.stoppedBy='repair-input-too-large';return false;}
      const remaining=deadline-now();
      if(remaining<1000){loop.stoppedBy='deadline';return false;}
      this.phase('repairing',{round:loop.rounds});
      this.o.beforeChild?.(input.requestId);
      const repaired=await this.inner.turn({prompt:this.o.followUp?this.o.followUp(input.requestId,prompt):prompt,timeoutMs:Math.min(remaining,input.timeoutMs),signal:input.signal});
      if(repaired.state==='completed')this.o.afterChild?.(input.requestId);
      // The draft was already sent and completed. An unsent later repair cannot
      // relabel the whole task not-started or discard its cumulative usage.
      if(repaired.state==='not-started'){loop.stoppedBy='repair-not-sent';return false;}
      loop.repairs++;
      // Only a sent repair may have changed the reviewed candidate. Retain its
      // old verdict as history, including when the repair result is unknown.
      if(loop.review){(loop.reviewHistory??=[]).push(loop.review);delete loop.review;}
      result=repaired;
      if(result.state!=='completed')loop.stoppedBy='repair-unconfirmed';
      return result.state==='completed';
    };
    const checkLoop=async():Promise<boolean>=>{
      if(!checksConfigured){loop.stoppedBy='no-checks';return true;}
      let previous:string|undefined;
      for(;;){
        this.phase('checking',{round:loop.rounds});
        loop.checks=await this.check(deadline,now,input.signal);loop.rounds++;
        if(now()>=deadline||input.signal?.aborted){loop.stoppedBy='deadline';return false;}
        const failing=loop.checks.filter(c=>c.state!=='passed').map(c=>c.id);
        const signature=failureSignature(loop.checks);loop.history.push({round:loop.rounds,failing,signature});
        if(!failing.length){loop.stoppedBy='passed';return true;}
        if(signature===previous){loop.stoppedBy='no-progress';return false;}
        if(loop.repairs>=this.o.maxRepairs){loop.stoppedBy='repair-cap';return false;}
        previous=signature;
        const ok=await repair('Host checks failed on your candidate copy. Fix the cause in the same files, keep the task requirements, '
          +'and reply with what you changed. Do not weaken or bypass the checks.\n'
          +JSON.stringify(loop.checks.filter(c=>c.state!=='passed').map(({id,state,exitCode,reason,stdoutTail,stderrTail})=>({id,state,exitCode,reason,stdoutTail,stderrTail}))));
        if(!ok)return false;
      }
    };
    const passed=await checkLoop();
    if(result.state!=='completed')return this.attach(result,loop,checksConfigured);
    // Review the candidate that is returned: after a review-driven repair passes checks, review again. Each
    // changes-requested verdict spends one repair, so reviews are bounded by maxRepairs+1.
    let current=passed;
    while(current&&this.o.review){
      if(now()>=deadline||input.signal?.aborted){loop.stoppedBy='deadline';loop.deadlineInReview=true;break;}
      this.phase('reviewing');
      loop.review=await this.o.review({requestId:input.requestId,cwd:this.o.cwd,task:reviewTask,response:result.response??'',checks:loop.checks,signal:input.signal});
      if(loop.review.state==='approved')break;
      if(loop.review.state==='unavailable'){loop.stoppedBy='review-unavailable';break;}
      if(loop.repairs>=this.o.maxRepairs){loop.stoppedBy='repair-cap';break;}
      if(!loop.review.feedback){loop.stoppedBy='review-changes-requested';break;}
      const feedback=loop.review.feedback;
      const ok=await repair('An independent reviewer requested changes. Address each point that is correct for the task; '
        +'say which points you rejected and why.\n'+feedback);
      if(result.state!=='completed')return this.attach(result,loop,checksConfigured);
      current=ok&&await checkLoop();
    }
    this.phase('returning',{stoppedBy:loop.stoppedBy});
    return this.attach(result,loop,checksConfigured);
    }finally{clearTimeout(timer);}
  }
}

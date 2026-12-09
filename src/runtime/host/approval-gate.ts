import {randomUUID} from 'node:crypto';
import {liveStreamHub} from './live-stream.ts';

export type ApprovalTier='L2';
export type ApprovalKind='fetch-image-domain'|'workspace-command'|'machine-write'|'machine-delete'|'machine-command'|'system-repair';
export type ApprovalDecision='allow-once'|'allow-conversation'|'deny';
export type ApprovalOutcome='approved'|'denied'|'timeout'|'aborted';
export type ApprovalRisk='low'|'medium'|'high';
export type ApprovalRecommendation='allow'|'deny';

type ApprovalSummary={
  risk?:ApprovalRisk;
  explanation?:string;
  recommendation?:ApprovalRecommendation;
  judgeSource?:string;
};

export type PendingApproval=Readonly<ApprovalSummary&{
  id:string;
  workId:string;
  tier:ApprovalTier;
  kind:ApprovalKind;
  title:string;
  detail:string;
  scopeKey?:string;
  createdAt:number;
  expiresAt:number;
}>;

export type ApprovalRequest=Readonly<ApprovalSummary&{
  workId:string;
  kind:ApprovalKind;
  title:string;
  detail:string;
  scopeKey?:string;
  timeoutMs?:number;
  signal?:AbortSignal;
}>;

type PendingEntry={
  item:PendingApproval;
  settle:(outcome:ApprovalOutcome)=>void;
  timer:ReturnType<typeof setTimeout>;
  cleanupSignal:()=>void;
};

export class ApprovalGate {
  private readonly pending=new Map<string,PendingEntry>();
  private readonly grants=new Map<string,Set<string>>();
  private readonly onUpdate?:(workId:string,approvals: readonly PendingApproval[])=>void;
  private readonly defaultTimeoutMs:number;

  constructor(options:{onUpdate?:(workId:string,approvals: readonly PendingApproval[])=>void;defaultTimeoutMs?:number}={}){
    this.onUpdate=options.onUpdate;
    this.defaultTimeoutMs=options.defaultTimeoutMs??120_000;
  }

  pendingFor(workId:string):readonly PendingApproval[]{
    return [...this.pending.values()]
      .filter(entry=>entry.item.workId===workId)
      .map(entry=>entry.item)
      .sort((a,b)=>a.createdAt-b.createdAt);
  }

  request(req:ApprovalRequest):Promise<ApprovalOutcome>{
    if(req.scopeKey&&this.grants.get(req.workId)?.has(req.scopeKey))return Promise.resolve('approved');
    if(req.signal?.aborted)return Promise.resolve('aborted');

    const now=Date.now();
    const timeoutMs=Math.max(100,req.timeoutMs??this.defaultTimeoutMs);
    const id=randomUUID();
    const item:PendingApproval={
      id,
      workId:req.workId,
      tier:'L2',
      kind:req.kind,
      title:req.title,
      detail:req.detail,
      ...(req.scopeKey?{scopeKey:req.scopeKey}:{}),
      ...(req.risk!==undefined?{risk:req.risk}:{}),
      ...(req.explanation!==undefined?{explanation:req.explanation}:{}),
      ...(req.recommendation!==undefined?{recommendation:req.recommendation}:{}),
      ...(req.judgeSource!==undefined?{judgeSource:req.judgeSource}:{}),
      createdAt:now,
      expiresAt:now+timeoutMs,
    };

    return new Promise<ApprovalOutcome>(resolve=>{
      let settled=false;
      const finish=(outcome:ApprovalOutcome)=>{
        if(settled)return;
        settled=true;
        const entry=this.pending.get(id);
        if(entry){
          clearTimeout(entry.timer);
          entry.cleanupSignal();
          this.pending.delete(id);
          this.emit(req.workId);
        }
        resolve(outcome);
      };
      const timer=setTimeout(()=>finish('timeout'),timeoutMs);

      let cleanupSignal=()=>{};
      if(req.signal){
        const onAbort=()=>finish('aborted');
        req.signal.addEventListener('abort',onAbort,{once:true});
        cleanupSignal=()=>req.signal!.removeEventListener('abort',onAbort);
      }

      this.pending.set(id,{item,settle:finish,timer,cleanupSignal});
      this.emit(req.workId);
    });
  }

  resolve(workId:string,approvalId:string,decision:ApprovalDecision):boolean{
    const entry=this.pending.get(approvalId);
    if(!entry||entry.item.workId!==workId)return false;
    if(decision==='allow-conversation'&&entry.item.scopeKey){
      let set=this.grants.get(workId);
      if(!set){set=new Set();this.grants.set(workId,set);}
      set.add(entry.item.scopeKey);
    }
    entry.settle(decision==='deny'?'denied':'approved');
    return true;
  }

  cancelWork(workId:string):void{
    const entries=[...this.pending.values()].filter(entry=>entry.item.workId===workId);
    for(const entry of entries)entry.settle('aborted');
  }

  clearGrants(workId:string):void{
    this.grants.delete(workId);
  }

  private emit(workId:string):void{
    this.onUpdate?.(workId,this.pendingFor(workId));
  }
}

export const hostApprovalGate=new ApprovalGate({
  onUpdate:(workId,approvals)=>liveStreamHub.emit({kind:'approvals',workId,approvals}),
});

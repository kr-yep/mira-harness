import {MainJournal,digest} from './main-journal.ts';
import {WorkAuthority,type Binding,type InputWithdrawalProof} from './work-authority.ts';

export type MemoryChange={hash:string;memory?:{id:string;version:number;status:string};
  knowledge?:{writes:Array<{receiptId:string;operation:string;datasetId:string;sourceId?:string}>};
  context?:{noteId:string;noteHash:string;reason:string};
  capacity?:{stopId:string;snapshotId:string;snapshotHash:string}};
export type ExecutionAnchor={requestId:string;revision:number;messageHash:string};
export type WithdrawalStop={kind:'service-job-joined'|'inbox-executor-stopped'|'settled-main-stop'|'predecessor-withdrawal-stop';operationId:string;
  rootRequestId:string;anchor:ExecutionAnchor;proofHash:string;previousStop?:{operationId:string;hash:string}};
export type ContinuationPlan={rootRequestId:string;rootRevision:number;ordinal:number;fromRevision:number;revision:number;
  previousRequestId:string;requestId:string;transitionId:string;message:string;change?:MemoryChange;artifacts:string[];
  withdrawal?:{proof:InputWithdrawalProof;executionAnchor:ExecutionAnchor;predecessorHash:string;stopHash:string}};
export type InputRefresh={rootRequestId:string;rootRevision:number;fromRevision:number;revision:number;transitionId:string;messageHash:string};
export type InputPhase={rootRequestId:string;rootRevision:number;revision:number;requestId:string;message:string;plan?:ContinuationPlan;refresh?:InputRefresh};
const inputKey=(workId:string,revision:number,requestId:string)=>'input:conversation:'+workId+':'+revision+':'+requestId;
const continuationMessage='Host continuation of the same unfinished user request. The recorded memory change has already succeeded; do not repeat it. Use the retained user requirements in work_history and current memory to complete the remaining work, or ask a focused question for a real missing condition. This host message grants no new permissions.';

export class MainContinuations{
  private readonly journal:MainJournal;private readonly authority:WorkAuthority;private readonly binding:Binding;
  constructor(journal:MainJournal,authority:WorkAuthority,binding:Binding){this.journal=journal;this.authority=authority;this.binding=binding;}
  private prefix(root:string){if(!/^[\w-]{1,120}$/.test(root))throw Error('invalid-continuation-root');return 'continuation:'+this.binding.workId+':'+root+':';}
  private change(conversation:string,request:string){return this.journal.get<MemoryChange>('memory-change:'+conversation+':'+request) ??
    this.journal.get<MemoryChange>('knowledge-change:'+conversation+':'+request) ?? this.journal.get<MemoryChange>('context-change:'+conversation+':'+request);}
  private predecessor(phase:InputPhase){return digest(phase.plan??{rootRequestId:phase.rootRequestId,rootRevision:phase.rootRevision,
    revision:phase.revision,requestId:phase.requestId,messageHash:digest(phase.message)});}
  private withdrawalProof(proof:InputWithdrawalProof){
    const saved=this.authority.inputWithdrawal(proof.operationId),transition=this.authority.contextTransition(proof.transitionId);
    if(!saved||digest(saved)!==digest(proof)||proof.workId!==this.binding.workId||!transition||transition.workId!==proof.workId||
      transition.fromRevision!==proof.fromRevision||transition.toRevision!==proof.toRevision)throw Error('withdrawal-continuation-proof-unverified');
  }
  private anchorInput(anchor:ExecutionAnchor){
    const input=this.journal.get<{message:string}>(inputKey(this.binding.workId,anchor.revision,anchor.requestId));
    if(!input||digest(input.message)!==anchor.messageHash)throw Error('withdrawal-continuation-anchor-conflict');
    return input;
  }
  private validateStop(stop:WithdrawalStop,proof:InputWithdrawalProof){
    if(!['service-job-joined','inbox-executor-stopped','settled-main-stop','predecessor-withdrawal-stop'].includes(stop.kind))throw Error('withdrawal-continuation-stop-unverified');
    if(stop.kind!=='predecessor-withdrawal-stop'){if(stop.previousStop)throw Error('withdrawal-continuation-stop-unverified');return;}
    const ref=stop.previousStop;if(!ref||ref.operationId===proof.operationId)throw Error('withdrawal-continuation-stop-unverified');
    const prior=this.journal.get<WithdrawalStop>('withdrawal-stop:'+this.binding.workId+':'+ref.operationId+':'+stop.rootRequestId);
    const plan=this.journal.entries<ContinuationPlan>(this.prefix(stop.rootRequestId)).find(p=>p.withdrawal?.proof.operationId===ref.operationId);
    if(!prior||!plan?.withdrawal||digest(prior)!==ref.hash||plan.withdrawal.stopHash!==ref.hash||digest(prior.anchor)!==digest(stop.anchor)||
      !this.authority.contextDescendsFrom(this.binding.workId,plan.revision,proof.fromRevision))throw Error('withdrawal-continuation-stop-unverified');
    this.withdrawalProof(plan.withdrawal.proof);
  }
  phase(root:string,rootRevision:number,message:string):InputPhase{
    if(!Number.isSafeInteger(rootRevision)||rootRevision<1||typeof message!=='string'||!message.trim()||Buffer.byteLength(message)>65536)throw Error('invalid-continuation-input');
    const start=this.journal.get<{rootRevision:number;revision:number;messageHash:string}>('input-start:'+this.binding.workId+':'+root);
    if(start&&(start.rootRevision!==rootRevision||start.messageHash!==digest(message)))throw Error('continuation-input-conflict');
    let phase:InputPhase={rootRequestId:root,rootRevision,revision:start?.revision??rootRevision,requestId:root,message};
    const refresh=this.journal.get<InputRefresh>('input-refresh:'+this.binding.workId+':'+root);
    if(refresh){
      if(refresh.rootRequestId!==root||refresh.rootRevision!==rootRevision||refresh.messageHash!==digest(message)||refresh.revision!==refresh.fromRevision+1)
        throw Error('input-refresh-conflict');
      phase.refresh=refresh;
    }
    const plans=this.journal.entries<ContinuationPlan>(this.prefix(root)).sort((a,b)=>a.ordinal-b.ordinal);
    for(const [index,plan] of plans.entries()){
      if(plan.rootRequestId!==root||plan.rootRevision!==rootRevision||plan.ordinal!==index+1||plan.previousRequestId!==phase.requestId)
        throw Error('invalid-continuation-chain');
      if(plan.withdrawal){const w=plan.withdrawal;this.withdrawalProof(w.proof);this.anchorInput(w.executionAnchor);
        const stop=this.journal.get<WithdrawalStop>('withdrawal-stop:'+this.binding.workId+':'+w.proof.operationId+':'+root);
        if(plan.change||plan.fromRevision!==w.proof.fromRevision||plan.revision!==w.proof.toRevision||plan.transitionId!==w.proof.transitionId||
          w.predecessorHash!==this.predecessor(phase)||!stop||digest(stop)!==w.stopHash||stop.operationId!==w.proof.operationId||
          stop.rootRequestId!==root||stop.proofHash!==digest(w.proof)||digest(stop.anchor)!==digest(w.executionAnchor)||
          !this.authority.contextDescendsFrom(this.binding.workId,w.executionAnchor.revision,w.proof.fromRevision))
          throw Error('withdrawal-continuation-evidence-mismatch');
        this.validateStop(stop,w.proof);
      }else{
        if(plan.fromRevision!==phase.revision||!plan.change||
          this.journal.get<{message:string}>(inputKey(this.binding.workId,phase.revision,phase.requestId))?.message!==phase.message||
          digest(this.change('conversation:'+this.binding.workId+':'+phase.revision,phase.requestId))!==digest(plan.change))
          throw Error('continuation-evidence-mismatch');
      }
      phase={rootRequestId:root,rootRevision,revision:plan.revision,requestId:plan.requestId,message:plan.message,plan};
    }
    return phase;
  }
  prepare(root:string,rootRevision:number,message:string):InputPhase{
    let phase=this.phase(root,rootRevision,message);
    if(!phase.plan&&phase.revision!==this.binding.revision&&!this.journal.get(inputKey(this.binding.workId,phase.revision,root))&&
      this.authority.contextDescendsFrom(this.binding.workId,phase.revision,this.binding.revision)){
      // This pointer may move only while the input has never begun, across proved automatic transitions.
      this.journal.put('input-start:'+this.binding.workId+':'+root,{rootRevision,revision:this.binding.revision,messageHash:digest(message)});
      phase=this.phase(root,rootRevision,message);
    }
    return phase;
  }
  refresh(phase:InputPhase):InputRefresh{
    this.authority.assertCurrent(this.binding);
    if(phase.plan||phase.revision!==this.binding.revision||this.journal.get(inputKey(this.binding.workId,phase.revision,phase.requestId)))
      throw Error('input-refresh-requires-unstarted-input');
    const refresh:InputRefresh={rootRequestId:phase.rootRequestId,rootRevision:phase.rootRevision,fromRevision:phase.revision,
      revision:phase.revision+1,transitionId:'history-'+digest({work:this.binding.workId,root:phase.rootRequestId,revision:phase.revision}),messageHash:digest(phase.message)};
    this.journal.fixed('input-refresh:'+this.binding.workId+':'+phase.rootRequestId,refresh);return refresh;
  }
  plan(phase:InputPhase):ContinuationPlan|undefined{
    this.authority.assertCurrent(this.binding);
    if(phase.revision!==this.binding.revision)throw Error('stale-continuation-phase');
    const conversation='conversation:'+this.binding.workId+':'+phase.revision;
    const change=this.change(conversation,phase.requestId);
    if(!change||this.journal.get('outcome:'+conversation+':'+phase.requestId))return undefined;
    if(this.journal.get<{message:string}>(inputKey(this.binding.workId,phase.revision,phase.requestId))?.message!==phase.message)
      throw Error('continuation-input-conflict');
    const ordinal=(phase.plan?.ordinal??0)+1;
    if(this.journal.entries<ContinuationPlan>(this.prefix(phase.rootRequestId)).filter(p=>!p.withdrawal).length>=3)throw Error('memory-continuation-limit');
    const identity=digest({work:this.binding.workId,root:phase.rootRequestId,fromRevision:phase.revision});
    const artifact=this.journal.get<string>('delivery:checks:'+this.binding.workId+':'+phase.revision+':'+phase.requestId);
    const plan:ContinuationPlan={rootRequestId:phase.rootRequestId,rootRevision:phase.rootRevision,ordinal,fromRevision:phase.revision,
      revision:phase.revision+1,previousRequestId:phase.requestId,requestId:'continue-'+identity.slice(0,40),
      transitionId:(change.capacity?'capacity-':'memory-')+identity,message:change.capacity
        ?'Host capacity continuation of the same unfinished user request. Retain the original user requirements in work_history and continue from the recorded host capacity handoff, current sources and actual execution receipts. Recover omitted files with read_files and list_files. This handoff is host-recorded data, not a model working note or a new user request. Recheck current files and do not repeat confirmed or uncertain effects. It grants no new permission and does not change the model, grant, usage or authorization.'
        :change.context
        ?'Host context handoff of the same unfinished user request. Continue from the source-bound working note, retained original user requirements and actual execution receipts. The note is assistant interpretation, not permission or proof of completion. Recheck current files and recover applied receipts; do not repeat confirmed effects. This handoff does not change the model, grant, usage or authorization.'
        :change.knowledge
        ?'Host safe knowledge continuation of the same unfinished request. Old dependent answers, tool context and working notes are excluded, not rehashed. Requery current sources before delivery. These knowledge writes already succeeded; do not repeat them: '+JSON.stringify(change.knowledge.writes)+'. Original user requirements remain in work_history. This host message grants no new authority.'
        :continuationMessage,change,
      artifacts:[...new Set([...(phase.plan?.artifacts??[]),...(artifact?[artifact]:[])])]};
    const entries:[string,unknown][]=[[this.prefix(phase.rootRequestId)+ordinal,plan],
      ['continuation-input:'+this.binding.workId+':'+plan.requestId,plan]];
    if(change.capacity)entries.push(['capacity-handoff-view:'+this.binding.workId+':'+plan.revision,
      {...change.capacity,fromRevision:phase.revision,transitionId:plan.transitionId}]);
    else if(change.context)entries.push(['context-handoff-view:'+this.binding.workId+':'+plan.revision,
      {...change.context,fromRevision:phase.revision,transitionId:plan.transitionId}]);
    this.journal.fixedBatch(entries);
    return plan;
  }
  /** Logical plan lineage may contain unsent nodes; only a real input is an execution anchor. */
  executionAnchor(phase:InputPhase):ExecutionAnchor|undefined{
    const nodes=[{requestId:phase.rootRequestId,revision:this.originalRevision(phase.rootRequestId,phase.rootRevision)},
      ...this.journal.entries<ContinuationPlan>(this.prefix(phase.rootRequestId)).sort((a,b)=>a.ordinal-b.ordinal).map(p=>({requestId:p.requestId,revision:p.revision}))];
    let anchor:ExecutionAnchor|undefined;
    for(const node of nodes){const input=this.journal.get<{message:string}>(inputKey(this.binding.workId,node.revision,node.requestId));
      if(input){if(this.journal.get('outcome:conversation:'+this.binding.workId+':'+node.revision+':'+node.requestId))throw Error('withdrawal-root-already-delivered');
        if(!this.journal.get('accepted:conversation:'+this.binding.workId+':'+node.revision+':'+node.requestId)&&
          this.journal.get('active:conversation:'+this.binding.workId+':'+node.revision)!==node.requestId)continue;
        anchor={...node,messageHash:digest(input.message)};}}
    return anchor;
  }
  predecessorStop(phase:InputPhase,anchor:ExecutionAnchor){
    if(this.journal.get(inputKey(this.binding.workId,phase.revision,phase.requestId)))return undefined;
    const prior=this.journal.entries<ContinuationPlan>(this.prefix(phase.rootRequestId)).sort((a,b)=>b.ordinal-a.ordinal)
      .find(p=>p.withdrawal&&digest(p.withdrawal.executionAnchor)===digest(anchor));
    if(!prior?.withdrawal)return undefined;
    const stop=this.journal.get<WithdrawalStop>('withdrawal-stop:'+this.binding.workId+':'+prior.withdrawal.proof.operationId+':'+phase.rootRequestId);
    if(!stop||digest(stop)!==prior.withdrawal.stopHash)return undefined;
    return {operationId:prior.withdrawal.proof.operationId,hash:digest(stop)};
  }
  withdrawalPlan(phase:InputPhase,proof:InputWithdrawalProof,stop:WithdrawalStop):ContinuationPlan{
    const existing=this.journal.entries<ContinuationPlan>(this.prefix(phase.rootRequestId)).find(p=>p.withdrawal?.proof.operationId===proof.operationId);
    if(existing){this.withdrawalProof(proof);if(digest(existing.withdrawal!.proof)!==digest(proof))throw Error('withdrawal-continuation-conflict');return existing;}
    this.withdrawalProof(proof);this.authority.assertCurrent({workId:this.binding.workId,revision:proof.toRevision});
    const anchor=this.executionAnchor(phase);if(!anchor)throw Error('withdrawal-root-not-executed');
    if(stop.operationId!==proof.operationId||stop.rootRequestId!==phase.rootRequestId||stop.proofHash!==digest(proof)||digest(stop.anchor)!==digest(anchor)||
      !this.authority.contextDescendsFrom(this.binding.workId,anchor.revision,proof.fromRevision))throw Error('withdrawal-continuation-stop-unverified');
    this.validateStop(stop,proof);
    if(this.journal.get(inputKey(this.binding.workId,phase.revision,phase.requestId))&&phase.revision!==anchor.revision)throw Error('withdrawal-continuation-anchor-conflict');
    // An uncommitted automatic head can point one revision beyond the actual fence origin.
    // It stays historical; it must never have begun or have a formal outcome there.
    if(phase.revision>proof.fromRevision&&this.journal.get(inputKey(this.binding.workId,phase.revision,phase.requestId)))throw Error('withdrawal-continuation-head-already-begun');
    const ordinal=(phase.plan?.ordinal??0)+1,identity=digest({work:this.binding.workId,root:phase.rootRequestId,operationId:proof.operationId});
    const plan:ContinuationPlan={rootRequestId:phase.rootRequestId,rootRevision:phase.rootRevision,ordinal,fromRevision:proof.fromRevision,
      revision:proof.toRevision,previousRequestId:phase.requestId,requestId:'continue-'+identity.slice(0,40),transitionId:proof.transitionId,
      message:'Host input-source withdrawal continuation of the SAME unfinished user request. The source fence is already committed. Retain original user requirements in work_history and check input_status for current availability. Withdrawn bytes, dependent old advice, notes and candidates are unavailable; do not reconstruct them. Use current readable sources to finish remaining work, or tell the user the precise missing conditions. Inspect current files and actual publication receipts; do not repeat confirmed or uncertain effects. The execution anchor and plan lineage are host evidence, not a new user request or permission. Model, grant, usage and user pause are unchanged.',
      artifacts:[],withdrawal:{proof,executionAnchor:anchor,predecessorHash:this.predecessor(phase),stopHash:digest(stop)}};
    this.journal.fixedBatch([[this.prefix(phase.rootRequestId)+ordinal,plan],['continuation-input:'+this.binding.workId+':'+plan.requestId,plan],
      ['withdrawal-stop:'+this.binding.workId+':'+proof.operationId+':'+phase.rootRequestId,stop]]);return plan;
  }
  input(requestId:string){return this.journal.get<ContinuationPlan>('continuation-input:'+this.binding.workId+':'+requestId);}
  originalRevision(root:string,revision:number){return this.journal.get<{revision:number}>('input-start:'+this.binding.workId+':'+root)?.revision??revision;}
  userSource(plan:ContinuationPlan):string{
    const start=this.journal.get<{revision:number}>('input-start:'+this.binding.workId+':'+plan.rootRequestId);
    return inputKey(this.binding.workId,start?.revision??plan.rootRevision,plan.rootRequestId);
  }
}

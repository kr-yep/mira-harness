import {digest,type MainJournal} from '../main/main-journal.ts';
import type {Binding,WorkAuthority} from '../main/work-authority.ts';
import {ContextMemory,type MemoryOptions,type MemoryViewReceipt} from './context-memory.ts';
import {workContinuity} from '../main/work-continuity.ts';

export type RouteContextRef={revision:number;requestId:string;sourceWorkId?:string};
type Project={id:string;profileHash:string};
export type RouteContextScope={project?:Project;inbound?:{id:string;sourceWorkId:string;requestId:string};
  memory?:MemoryOptions};
export type RouteContextResolver=(workId:string)=>RouteContextScope;
/** Receipts written before 2026-11-30 also carry a stamp of the source project's settings; it is no longer compared. */
type Receipt={source:Binding;rootRequestId:string;target:Project;stamp?:string;refs:Array<RouteContextRef&{hash:string}>};
type ContextTurn=RouteContextRef&{source:string;hash:string;text:string};
type Candidate=ContextTurn&{sourceWorkId:string;available:boolean};
const protocol='Selected exact prior user messages, not new requests, permission, tool results or proof of completion. Apply the current user request and corrections. No other source-project files or memories are granted. If unavailable or insufficient, ask for the missing requirement before dependent work. Do not repeat old actions.';
const key=(id:string)=>'route-context:'+id;
const maxBytes=32768;

/** Host-resolved source views only. A receipt stores references/hashes, not another
 * editable copy of user memory. Revocation is checked before each destination action. */
export function projectRouteContext(o:{journal:MainJournal;authority:WorkAuthority;directory:string;resolve:RouteContextResolver}){
  const view=(workId:string,ancestors=new Set<string>())=>{
    if(ancestors.has(workId)||ancestors.size>=32)throw Error('project-route-context-cycle-or-depth');
    const chain=new Set([...ancestors,workId]);
    const scope=o.resolve(workId),work=o.authority.get(workId);
    let inheritedAvailable=true,inherited:Candidate[]=[];
    if(scope.inbound){
      try{
        const parent=o.journal.get<Receipt>(key(scope.inbound.id));
        if(!parent||parent.source.workId!==scope.inbound.sourceWorkId||parent.target.id!==scope.project?.id||
          parent.target.profileHash!==scope.project?.profileHash)throw Error('project-route-context-binding-conflict');
        const checked=inspect(parent,chain);
        inherited=[...checked.turns,checked.root].map(turn=>({...turn,sourceWorkId:turn.sourceWorkId??parent.source.workId,available:true}));
      }catch{inheritedAvailable=false;}
    }
    const memory=scope.memory?new ContextMemory(scope.memory.file):undefined;
    try{
      const snapshot=memory&&scope.memory?memory.snapshot(scope.memory):undefined;
      const history=workContinuity(o.journal,o.authority,{workId,revision:work.revision+1},{memory:snapshot,
        omitUserInput:(_revision,requestId)=>!inheritedAvailable&&requestId===scope.inbound?.requestId,
        sourceNamespace:'main:'+digest(o.directory)+':',
        ...(memory&&scope.memory?{invalidatedSources:(previous:MemoryViewReceipt|undefined)=>memory.invalidatedSources(scope.memory!,previous)}:{})});
      const turns=history.turns.filter(t=>t.origin==='user');
      if(scope.inbound&&inheritedAvailable){
        const forwarded=turns.find(t=>t.requestId===scope.inbound!.requestId);
        if(!forwarded||forwarded.omittedRanges?.length||forwarded.additionalContextOmitted){
          inheritedAvailable=false;inherited=[];
        }
      }
      // Only previously transferred quotes and the forwarded original request are
      // inherited. Never enumerate an ancestor's unselected conversation history.
      const candidates:Candidate[]=[...inherited,...turns.filter(t=>t.requestId!==scope.inbound?.requestId).map(t=>({
        revision:t.revision,requestId:t.requestId,sourceWorkId:workId,source:t.source,hash:digest(t.message),text:t.message,
        available:!t.omittedRanges?.length&&!t.additionalContextOmitted}))];
      const seen=new Set<string>();
      return {work,turns,inheritedAvailable,omitted:history.status.excludedRevisions,candidates:candidates.filter(t=>{
        const id=JSON.stringify([t.sourceWorkId,t.revision,t.requestId]);if(seen.has(id))return false;seen.add(id);return true;
      })};
    }finally{memory?.close();}
  };
  const inspect=(receipt:Receipt,ancestors=new Set<string>()):{turns:ContextTurn[];root:ContextTurn}=>{
    const current=view(receipt.source.workId,ancestors);
    if(current.work.state!=='active'||!o.authority.contextDescendsFrom(receipt.source.workId,receipt.source.revision,current.work.revision))
      throw Error('project-route-context-changed');
    const root=current.turns.find(t=>t.requestId===receipt.rootRequestId);
    if(!root||root.omittedRanges?.length||root.additionalContextOmitted)throw Error('project-route-context-unavailable');
    const turns=receipt.refs.map(ref=>{
      if(ref.sourceWorkId&&ref.sourceWorkId!==receipt.source.workId){
        const turn=current.candidates.find(t=>t.sourceWorkId===ref.sourceWorkId&&t.revision===ref.revision&&t.requestId===ref.requestId);
        if(!turn||turn.hash!==ref.hash||!turn.available)throw Error('project-route-context-unavailable');
        return {...ref,source:turn.source,text:turn.text};
      }
      // Keep legacy direct receipts byte-compatible, including an earlier
      // receipt that selected its locally stored forwarded request.
      const turn=current.turns.find(t=>t.revision===ref.revision&&t.requestId===ref.requestId);
      if(!turn||digest(turn.message)!==ref.hash||turn.omittedRanges?.length||turn.additionalContextOmitted)throw Error('project-route-context-unavailable');
      return {revision:turn.revision,requestId:turn.requestId,source:turn.source,hash:ref.hash,text:turn.message};
    });
    return {turns,root:{revision:root.revision,requestId:root.requestId,source:root.source,hash:digest(root.message),text:root.message}};
  };
  return {
    list(workId:string,rootRequestId:string,offset=0){
      if(!Number.isSafeInteger(offset)||offset<0)throw Error('invalid-context-offset');
      const current=view(workId),turns=current.candidates.filter(t=>t.sourceWorkId!==workId||t.requestId!==rootRequestId);
      return {protocol,total:turns.length,items:turns.slice(offset,offset+20).map(t=>({revision:t.revision,requestId:t.requestId,
        ...(t.sourceWorkId!==workId?{sourceWorkId:t.sourceWorkId}:{}),
        preview:[...t.text].slice(0,160).join(''),available:t.available})),
        nextOffset:offset+20<turns.length?offset+20:null,omittedRevisions:current.omitted};
    },
    capture(source:Binding,rootRequestId:string,target:Project,refs:RouteContextRef[]):string{
      o.authority.assertCurrent(source);
      if(!Array.isArray(refs)||refs.length>8||refs.some(r=>!r||!Number.isSafeInteger(r.revision)||r.revision<1||
        typeof r.requestId!=='string'||(r.sourceWorkId!==undefined&&(typeof r.sourceWorkId!=='string'||!/^[\w-]{1,80}$/.test(r.sourceWorkId))))||
        new Set(refs.map(r=>JSON.stringify([r.sourceWorkId??source.workId,r.revision,r.requestId]))).size!==refs.length)
        throw Error('invalid-project-route-context');
      const current=view(source.workId);
      const chosen=refs.map(ref=>{
        const sourceWorkId=ref.sourceWorkId??source.workId;
        if(sourceWorkId===source.workId&&ref.requestId===rootRequestId)
          throw Error('invalid-project-route-context');
        const turn=current.candidates.find(t=>t.sourceWorkId===sourceWorkId&&t.revision===ref.revision&&t.requestId===ref.requestId);
        if(!turn||!turn.available)throw Error('project-route-context-unavailable');
        return {revision:ref.revision,requestId:ref.requestId,hash:turn.hash,...(sourceWorkId!==source.workId?{sourceWorkId}:{})};
      });
      const ordinal=(ref:RouteContextRef)=>current.candidates.findIndex(t=>t.sourceWorkId===(ref.sourceWorkId??source.workId)&&t.revision===ref.revision&&t.requestId===ref.requestId);
      chosen.sort((a,b)=>ordinal(a)-ordinal(b));
      const receipt:Receipt={source:{...source},rootRequestId,target:{...target},refs:chosen};
      const {turns}=inspect(receipt);
      if(Buffer.byteLength(JSON.stringify(turns))>maxBytes)throw Error('project-route-context-too-large');
      const id='route-context-'+digest(receipt);o.journal.fixed(key(id),receipt);return id;
    },
    packet(id:string,sourceWorkId:string,target:Project,receiverWorkId?:string){
      if(!/^route-context-[a-f0-9]{64}$/.test(id))throw Error('invalid-project-route-context-id');
      const receipt=o.journal.get<Receipt>(key(id));
      if(!receipt||receipt.source.workId!==sourceWorkId||receipt.target.id!==target.id||receipt.target.profileHash!==target.profileHash)
        throw Error('project-route-context-binding-conflict');
      const receiver=receiverWorkId?o.resolve(receiverWorkId):undefined;
      if(receiver&&(receiver.inbound?.id!==id||receiver.inbound.sourceWorkId!==sourceWorkId||
        receiver.project?.id!==target.id||receiver.project.profileHash!==target.profileHash))throw Error('project-route-context-binding-conflict');
      try{
        const turns=inspect(receipt).turns;
        if(receiver&&receiverWorkId){
          // Before first admission there is no receiving history to revoke. Once
          // accepted, its original view must still authorize the imported context;
          // a valid upstream original cannot revive a withdrawn receiving copy.
          const work=o.authority.get(receiverWorkId);
          const received=o.journal.workInputs(receiverWorkId,work.revision+1).some(t=>t.requestId===receiver.inbound!.requestId);
          if(received&&!view(receiverWorkId).inheritedAvailable)throw Error('received-context-unavailable');
        }
        return {id,protocol,status:'current' as const,source:receipt.source,turns};
      }
      catch{return {id,protocol,status:'unavailable' as const,source:receipt.source,turns:[],reason:'source-changed-or-unavailable'};}
    }
  };
}

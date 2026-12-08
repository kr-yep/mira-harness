import type {Binding} from './work-authority.ts';

export type BranchSourceSnapshot={binding:Binding;active?:{requestId:string;finished:boolean};
  calls:Array<{id:string;state:string}>;workers:Array<{id:string;state:string}>;
  queuedWorkers:string[];idleProcesses:string[];unknownProcesses:string[];
  documents:{unresolved:boolean;operations:Array<{id:string;state:string;receiptHash:string}>};
  unknownRequests:string[];historyReady:boolean};

/** Operational admission for explicitly copied requirements, not developer qualification.
 * Reconciled-sent-unknown is deliberately not a terminal success. */
export function branchSourceBlockers(source:BranchSourceSnapshot,allowIdleProcesses=false):string[]{
  const blocked:string[]=[];
  if(source.active&&!source.active.finished)blocked.push('unfinished-input:'+source.active.requestId);
  const known=new Set(['completed','not-started','failed','reconciled-completed']);
  for(const item of source.calls)if(!['completed','not-started','reconciled-completed'].includes(item.state))blocked.push('call:'+item.id+':'+item.state);
  for(const item of source.workers)if(!known.has(item.state))blocked.push('worker:'+item.id+':'+item.state);
  blocked.push(...source.queuedWorkers.map(id=>'queued-worker:'+id),...source.unknownProcesses.map(id=>'unknown-process:'+id));
  if(!allowIdleProcesses)blocked.push(...source.idleProcesses.map(id=>'open-process:'+id));
  if(source.documents.unresolved)blocked.push('document-execution-unknown');
  blocked.push(...source.unknownRequests.map(id=>'external-request:'+id));
  if(!source.historyReady)blocked.push('history-recovery-required');
  return blocked;
}

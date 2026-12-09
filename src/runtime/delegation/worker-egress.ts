import type {OpenRouterPacket} from './openrouter-worker.ts';
import {validateApprovedSourcePolicy,type ApprovedSourcePolicy} from './approved-source-egress.ts';
import {scanWorkerText} from './egress-text-scan.ts';

export type WorkerEgressPolicy={mode:'minimized-task-context';blockedTerms:string[]}|ApprovedSourcePolicy;
/** Defense in depth after Main minimizes a task. This is not semantic anonymization. */
export function minimizedWorkerPacket(policy:WorkerEgressPolicy,packet:OpenRouterPacket):boolean {
  if(policy?.mode==='approved-source-context')policy=validateApprovedSourcePolicy(policy);
  else if(policy?.mode!=='minimized-task-context'||!Array.isArray(policy.blockedTerms)||
    policy.blockedTerms.some(t=>typeof t!=='string'||!t.trim()))throw Error('invalid-worker-egress-policy');
  if(!Array.isArray(packet.messages)||packet.messages.length!==1||packet.messages[0]?.role!=='user')return false;
  return scanWorkerText(policy.blockedTerms,packet.messages[0].content);
}

import {resolve} from 'node:path';
import type {MainOptions} from '../main/main.ts';

/** What this host gave one conversation, as plain data. It is written when the conversation opens and read only to tell
 * which conversations belong to the same project; a changed setting never refuses an old conversation. */
export function mainWorkProfile(options:MainOptions){
  return {sources:options.sources.map(source=>{const s={...source,path:resolve(source.path)};
      return s.skill?{...s,skill:{name:s.skill.name,entryId:s.skill.entryId}}:s;}),
    workerGrant:options.workerGrant??null,grantId:options.grant.id,
    ...(options.disabledProviders?{disabledProviders:options.disabledProviders}:{}),
    ...(options.isolatedConversationStorage?{isolatedConversationStorage:true}:{}),
    thinking:options.thinking??'high',...(options.workspace?{workspace:options.workspace}:{}),
    ...(options.memory?{memory:options.memory}:{}),
    ...(options.agentRoutes?.length?{agentRoutes:options.agentRoutes}:{}),
    ...(options.reviewPolicy?{reviewPolicy:options.reviewPolicy}:{}),
    ...(options.localWorker?{localWorker:{grant:options.localWorker.grant,connectionProfile:options.localWorker.connection.configIdentity}}:{}),
    ...(options.openRouterBudget?{openRouterBudget:options.openRouterBudget}:{}),
    ...(options.openRouterWorker?{openRouterWorkerGrant:options.openRouterWorker.grant}:{}),
    ...(options.openRouterWorker?.hostPolicy?{openRouterHostPolicy:options.openRouterWorker.hostPolicy}:{}),
    ...(options.openRouterWorker?.sourceEgress?{openRouterSourceEgress:options.openRouterWorker.sourceEgress}:{}),
    ...(options.maxConcurrentWorkers!==undefined?{maxConcurrentWorkers:options.maxConcurrentWorkers}:{}),
    ...(options.project?{project:options.project}:{}),
    ...(options.knowledge?{knowledge:options.knowledge}:{}),
    ...(options.inputFiles?{inputFilesProfile:options.inputFiles.identity}:{}),
    ...(options.inputFiles?.documentIdentity?{documentInputProfile:options.inputFiles.documentIdentity}:{}),
    ...(options.documents?{documents:{maxResponseBytes:options.documents.maxResponseBytes,maxImageBytes:options.documents.maxImageBytes}}:{}),
    ...(options.mainModel!==undefined?{mainModel:options.mainModel}:{}),
    ...(options.mainToolProtocol!==undefined?{mainToolProtocol:options.mainToolProtocol}:{}),
    ...(options.connectionProfile!==undefined?{connectionProfile:options.connectionProfile}:{}),
    ...(options.localRequestTimeoutMs!==undefined?{localRequestTimeoutMs:options.localRequestTimeoutMs}:{}),
    ...(options.mainProgressFeedback!==undefined?{mainProgressFeedback:options.mainProgressFeedback}:{}),
    ...(options.localCapacityRecovery!==undefined?{localCapacityRecovery:options.localCapacityRecovery}:{})};
  // privacyRules are deliberately not part of the profile: the term list only narrows what leaves the machine, and the
  // owner must be able to edit it without renewing every conversation. Each attempt stores its own masked prompt.
}

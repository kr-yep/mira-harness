import {createHash} from 'node:crypto';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {WorkAuthority} from '../main/work-authority.ts';
import {OpenRouterWorker} from './openrouter-worker.ts';
import {sourceOperations,sourceLanguages,type ApprovedSourceEgress} from './approved-source-egress.ts';

export function openRouterTools(o:{runtimeId:string;authority:WorkAuthority;worker:OpenRouterWorker;sourceEgress?:ApprovedSourceEgress;guardResult?:(id:string)=>void}){
  const binding=(id:unknown)=>o.authority.current(`${o.runtimeId}:${id}`);
  const receipt=(v:ReturnType<OpenRouterWorker['ticket']>)=>{o.guardResult?.(v.requestId);o.sourceEgress?.useResult(v.requestId);return {output:[{type:'text' as const,text:JSON.stringify({
    requestId:v.requestId,state:v.state,binding:v.binding,ownedHere:v.ownedHere,needsHostInspection:v.needsHostInspection,
    response:v.result?.response,reason:v.result?.reason,diagnostic:v.result?.diagnostic,reportedModel:v.result?.reportedModel,usage:v.result?.usage,wallMs:v.result?.wallMs,
    ...(o.sourceEgress?{sourceEgress:o.sourceEgress.receipt(v.requestId)}:{})})}]};};
  return defineExtension({name:'mira-openrouter-workers',tools:[defineTool({
    name:'start_openrouter',description:o.sourceEgress?'Start a text-only worker from approved context sources listed in the egress index. Choose an operation, language and exact lines; the host builds the packet (no free-form brief, filenames or private history). Returns at once; review the candidate and never retry an unknown request.':'Start a text-only OpenRouter worker on an exact route from read_resources (model, provider, effort). Send only a minimized task packet; no private history or secrets. Returns at once; review the candidate and never retry an unknown request.',
    replay:'safe',executionMode:'sequential',parameters:o.sourceEgress?Type.Object({route:Type.String({minLength:1,maxLength:101}),
      operation:Type.Union(sourceOperations.map(value=>Type.Literal(value))),language:Type.Union(sourceLanguages.map(value=>Type.Literal(value))),
      sources:Type.Array(Type.Object({sourceId:Type.String({minLength:1,maxLength:120}),sha256:Type.String({pattern:'^[a-f0-9]{64}$'}),
        startLine:Type.Integer({minimum:1}),endLine:Type.Integer({minimum:1})},{additionalProperties:false}),{minItems:1,maxItems:8})},{additionalProperties:false}):
      Type.Object({route:Type.String({minLength:1,maxLength:101}),brief:Type.String({minLength:1,maxLength:24000}),role:Type.Optional(Type.String({pattern:'^[a-z0-9-]{1,60}$'}))},{additionalProperties:false}),
    async execute(args,api){const id='or-'+createHash('sha256').update(`${o.runtimeId}:${api.taskId}`).digest('hex'),owner=binding(api.conversationId);
      const allowed=o.sourceEgress?['route','operation','language','sources']:['route','brief','role'];
      if(Object.keys(args).some(k=>!allowed.includes(k)))throw Error('invalid-openrouter-task-fields');
      let candidate:{prompt:string;role?:string};
      if(o.sourceEgress){if(!('operation' in args))throw Error('approved-source-task-required');
        candidate=o.sourceEgress.compile(id,owner,args.route,{operation:args.operation,language:args.language,sources:args.sources});}
      else{if(!('brief' in args))throw Error('openrouter-brief-required');candidate={prompt:args.brief,role:args.role};}
      return receipt(o.worker.launch({id,binding:owner,model:args.route,...candidate}));}
  }),defineTool({
    name:'collect_openrouter',description:'Read an OpenRouter result, waiting up to 30 seconds if useful. Sends nothing new; an unknown outcome needs host reconciliation.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String(),waitMs:Type.Optional(Type.Integer({minimum:0,maximum:30000}))},{additionalProperties:false}),
    async execute(args,api,context){o.guardResult?.(args.requestId);return receipt(await o.worker.collect(args.requestId,binding(api.conversationId),args.waitMs??30000,context.abortSignal));}
  }),defineTool({
    name:'cancel_openrouter',description:'Cancel an OpenRouter request you started. It stays counted; cancelling does not prove nothing was sent or charged.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String()},{additionalProperties:false}),
    async execute(args,api){return receipt(await o.worker.cancel(args.requestId,binding(api.conversationId)));}
  })]});
}

import {leaseEdgeGpu} from './edge-resource.ts';
import {createHash} from 'node:crypto';
import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {WorkAuthority} from '../main/work-authority.ts';
import {LocalWorker} from './local-worker.ts';
import {runEdge} from './edge-bridge.mjs';
import {piWorkerPrompt,piWorkerSources,workerResponseFields,PI_SOURCE_MAX_FILES,type PiWorkerContextOptions} from './worker-context.ts';

export function localWorkerTools(options:{runtimeId:string;authority:WorkAuthority;worker:LocalWorker;subPolicy:string;
  guardResult?:(id:string)=>void;guardParent?:(id:string)=>void;compactResults?:boolean}&PiWorkerContextOptions){
  const maximumTimeoutMs=options.worker.resources().maximumTimeoutMs;
  const edge=process.env.MIRA_EDGE==='1'&&!!options.readWorkspaceFile;
  const bindingFor=(id:unknown)=>options.authority.current(`${options.runtimeId}:${id}`);
  const sources=(id:string)=>piWorkerSources(options.sourceJournal,options.runtimeId,id,'local');
  const ticket=(value:ReturnType<LocalWorker['ticket']>)=>{options.guardResult?.(value.requestId);return {output:[{type:'text' as const,text:JSON.stringify({
    requestId:value.requestId,state:value.state,binding:value.binding,ownedHere:value.ownedHere,needsHostInspection:value.needsHostInspection,
    reason:value.result?.reason,...workerResponseFields(value.result?.response,options.compactResults),reportedModel:value.result?.reportedModel,
    cumulativeUsage:value.result?.usage,wallMs:value.result?.wallMs,requestContext:value.result?.requestContext,
    timing:options.worker.timing(value.requestId),sources:sources(value.requestId),
    })}]};};
  return defineExtension({name:'mira-local-workers',tools:[defineTool({
    name:'start_local',description:'Start the local Qwen worker on one text task; no model or effort to choose, no tools, shell or writes. files attaches the source it needs. It returns text or JSON edits (exact edits and new files) for you to review and write. An unknown send holds the GPU; never retry under a new ID.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({brief:Type.String({minLength:1,maxLength:256*1024}),
      files:Type.Optional(Type.Array(Type.String({minLength:1}),{maxItems:PI_SOURCE_MAX_FILES,uniqueItems:true})),
      ...(edge?{queries:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:256}),{minItems:1,maxItems:32,
        description:'Attach only numbered matches with one surrounding line. Requires files.'}))}:{}),
      previousRequestId:Type.Optional(Type.String()),role:Type.Optional(Type.String({pattern:'^[a-z0-9-]{1,60}$'})),
      timeoutMs:Type.Optional(Type.Integer({minimum:100,maximum:maximumTimeoutMs})),timeoutReason:Type.Optional(Type.String({minLength:1,maxLength:500}))},{additionalProperties:false}),
    async execute(args,api,{abortSignal}){
      const id='local-'+createHash('sha256').update(`${options.runtimeId}:${api.taskId}`).digest('hex'),binding=bindingFor(api.conversationId);
      if(args.previousRequestId)options.guardParent?.(args.previousRequestId);
      if(args.files?.length&&!sources(id).length){
        let exists=false;try{options.worker.inspect(id);exists=true;}catch(error){if(!(error instanceof Error)||error.message!=='unknown-agy-attempt')throw error;}
        if(exists)throw Error('local-source-request-conflict');
      }
      const model=options.worker.config.model,thinking=options.worker.config.reasoning==='none'?'off':options.worker.config.reasoning;
      let context=options;
      if(args.queries&&!sources(id).length){
        if(!edge||!args.files?.length)throw Error('local-search-requires-files');
        const snapshot=new Map(args.files.map(file=>[file,options.readWorkspaceFile!(file)]));
        const localExcerpts=await runEdge({sources:[...snapshot.values()],queries:args.queries},abortSignal);
        abortSignal?.throwIfAborted();
        context={...options,localExcerpts,readWorkspaceFile:file=>snapshot.get(file)!};
      }
      const prompt=piWorkerPrompt({...context,packetNamespace:'local',localParentReceipt:parentId=>{
        const receipt=options.worker.inspect(parentId),metadata=options.worker.describe(parentId);
        return {state:receipt.state,binding:receipt.binding,model:metadata.model,thinking:metadata.thinking};
      }},id,binding,{...args,model,thinking});
      const release=await leaseEdgeGpu(abortSignal);
      try{
        return ticket(options.worker.launch({id,binding,model,thinking,prompt,role:args.role,previousRequestId:args.previousRequestId,
          timeoutMs:args.timeoutMs,timeoutReason:args.timeoutReason}));
      }finally{release?.();}
    }
  }),defineTool({
    name:'collect_local',description:'Collect the local worker\'s answer. Omit waitMs to wait until it finishes or fails; waitMs 0-30000 only checks status. Starts no new request; do not poll unchanged status.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String(),waitMs:Type.Optional(Type.Integer({minimum:0,maximum:30000}))},{additionalProperties:false}),
    async execute(args,api,context){
      options.guardResult?.(args.requestId);
      const binding=bindingFor(api.conversationId);
      let result=await options.worker.collect(args.requestId,binding,args.waitMs??30000,context.abortSignal);
      while(args.waitMs===undefined&&result.state==='running'&&result.ownedHere&&!result.needsHostInspection)
        result=await options.worker.collect(args.requestId,binding,30000,context.abortSignal);
      return ticket(result);
    }
  }),defineTool({
    name:'cancel_local',description:'Abort the local request. It stays counted; an abort after sending has an unknown outcome and holds the GPU.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String()},{additionalProperties:false}),
    async execute(args,api){return ticket(await options.worker.cancel(args.requestId,bindingFor(api.conversationId)));}
  })]});
}

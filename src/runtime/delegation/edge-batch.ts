import {Type} from 'typebox';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import {digest,type MainJournal} from '../main/main-journal.ts';
import type {WorkAuthority,Binding} from '../main/work-authority.ts';
import {leaseEdgeGpu,type GpuTimings} from './edge-resource.ts';
import type {LocalWorker} from './local-worker.ts';
import {packetKey,PI_SOURCE_MAX_FILES,type PiWorkspaceSource} from './worker-context.ts';
import {runEdgeBatch} from './edge-bridge.mjs';

type Step={index:number;source:number;brief:string};
type Evidence={path:string;lines:{line:number;text:string}[];literalFallback?:boolean};

export type BatchOptions={
  runtimeId:string;authority:WorkAuthority;worker:LocalWorker;journal:MainJournal;
  readWorkspaceFile:(path:string)=>PiWorkspaceSource;filterText:(text:string)=>string;guardResult:(id:string)=>void;
};
export function edgeBatch(options:BatchOptions){
  const {runtimeId}=options;
  return defineExtension({name:'mira-edge-batch',tools:[defineTool({
    name:'run_local_batch',executionMode:'sequential',replay:'safe',
    description:'Select evidence across files in one local batch. For structured data, supply queries with exact identifiers, dates and header keys to narrow the scan. Keep brief short. Returns selected original lines once. Empty selections do not prove absence. Never resend an uncertain batch.',
    parameters:Type.Object({
      files:Type.Array(Type.String({minLength:1,maxLength:240}),{minItems:1,maxItems:PI_SOURCE_MAX_FILES,uniqueItems:true}),
      brief:Type.String({minLength:1,maxLength:2000}),
      queries:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:256}),{minItems:1,maxItems:32})),
    },{additionalProperties:false}),
    async execute({files,brief,queries},api,{abortSignal}){
      abortSignal?.throwIfAborted();
      const binding=options.authority.current(runtimeId+':'+api.conversationId);
      const value=await localBatch(options,binding,api.taskId,files.map(options.readWorkspaceFile),brief,queries,abortSignal);
      return {output:[{type:'text',text:JSON.stringify(value)}]};
    },
  })]});
}

export async function localStep(options:BatchOptions,binding:Binding,id:string,prompt:string,
  sources:{path:string;hash:string}[],role:string,signal?:AbortSignal){
  const {worker,runtimeId,journal}=options;
  signal?.throwIfAborted();
  journal.fixed(packetKey(runtimeId,id,'local'),{binding,sources,prompt,inputHash:digest(prompt)});
  const {model,reasoning}=worker.config;
  const started=performance.now();
  let item;
  try{
    item=worker.launch({id,binding,prompt,model,thinking:reasoning==='none'?'off':reasoning,role});
  }catch(error){
    if(!(error instanceof Error)||!['agy-call-limit','agy-grant-expired'].includes(error.message))throw error;
    return {state:'not-started',ms:0,admission:error.message==='agy-call-limit'?'local-call-limit':'local-grant-expired'};
  }
  const waiting=item.state==='running'&&item.ownedHere;
  try{
    while(item.state==='running'&&item.ownedHere)item=await worker.collect(id,binding,30000,signal);
  }catch(error){
    if(signal?.aborted)await worker.cancel(id,binding);
    throw error;
  }
  options.guardResult(id);
  return {state:item.state,ms:waiting?performance.now()-started:0,response:item.state==='completed'?item.result?.response:undefined};
}

export async function localBatch(options:BatchOptions,binding:Binding,taskId:unknown,sources:PiWorkspaceSource[],brief:string,queries?:string[],abortSignal?:AbortSignal){
  const {runtimeId,journal,filterText}=options;
  const batch=digest([runtimeId,taskId]);
  const timings:GpuTimings&{localBatch:number;localInference:number}={localBatch:0,localInference:0};
  const release=await leaseEdgeGpu(abortSignal,timings);
  const batchStarted=performance.now();
  let localInference=0;
  try{
      const manifest=sources.map(({path,hash})=>({path,hash}));
      // A replay can reuse existing tickets, but cannot mix two versions of the source files.
      journal.fixed('edge-batch:'+batch,{format:'line-ids',binding,brief,queries,manifest});
      let stoppedRequestId:string|undefined,admission:string|undefined;
      const receipt=await runEdgeBatch({brief,queries,sources},async(step:Step)=>{
        abortSignal?.throwIfAborted();
        const id='local-batch-'+digest([batch,step.index]),prompt=step.brief;
        const item=await localStep(options,binding,id,prompt,[manifest[step.source]!],'edge-evidence',abortSignal);
        localInference+=item.ms;
        admission=item.admission;
        if(!admission&&item.state!=='completed')stoppedRequestId=id;
        return {state:item.state,response:item.response};
      },abortSignal);
      options.authority.assertCurrent(binding);
      const results=receipt.results.map(({path,lines,literalFallback}:Evidence)=>({path:filterText(path),literalFallback,
        lines:lines.map(({line,text})=>({line,text:filterText(text)}))}));
      timings.localBatch=Math.round(performance.now()-batchStarted);
      timings.localInference=Math.round(localInference);
      return {...receipt,results,stoppedRequestId,admission,timings};
  }finally{release?.();}
}

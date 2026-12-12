import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {Type} from 'typebox';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { WorkAuthority } from '../main/work-authority.ts';
import { AgyWorker } from './agy-worker.ts';

/** One host wait, sharing a deadline across the parent mailbox and successor. */
export async function collectAgyCompletion(worker: Pick<AgyWorker,'queued'|'collect'|'flushMessages'>,
  requestId: string, binding: Parameters<AgyWorker['collect']>[1], waitMs=180000, signal?: AbortSignal,
  timing: { now?: () => number; chunkMs?: number }={}) {
  if(!Number.isInteger(waitMs)||waitMs<0||waitMs>300000)throw Error('invalid-agy-wait');
  const now=timing.now??(()=>performance.now()),chunkMs=timing.chunkMs??30000;
  if(!Number.isInteger(chunkMs)||chunkMs<1||chunkMs>30000)throw Error('invalid-agy-wait-chunk');
  const deadline=now()+waitMs;
  for(;;){
    signal?.throwIfAborted();
    const queued=worker.queued(requestId,binding);
    if(queued&&queued.state!=='queued')return queued;
    const target=queued?.parent??requestId;
    const value=await worker.collect(target,binding,Math.min(chunkMs,Math.max(0,Math.ceil(deadline-now()))),signal);
    signal?.throwIfAborted();
    worker.flushMessages(target,binding);
    if(queued){
      const pending=worker.queued(requestId,binding);
      if(!pending)continue; // The successor now owns the remainder of this same wait.
      if(pending.state!=='queued'||value.state!=='running'||!value.ownedHere||value.needsHostInspection||now()>=deadline)return pending;
    }else if(value.state!=='running'||!value.ownedHere||value.needsHostInspection||now()>=deadline)return value;
  }
}

/** Owner 2026-11-09: on child-agent routes the host forwards the owner's own words; Main adds only its split,
 * what to withhold and route notes, so Main need not (and should not) restate or pre-solve the task. */
export type OwnerForward={turns?:number[];part?:string[];withhold?:string[];brief?:string;
  /** Exact safe excerpts of necessary constraints; required when any available owner text is omitted. */
  constraints?:{segment:string;quote:string}[]};
export type AgentName='claude'|'openai'|'gemini';
const AGENT_LABEL:Record<AgentName,string>={claude:'Claude Code',openai:'Pi, OpenAI models',gemini:'agy, Gemini models'};
/** One configured child-agent route behind the shared agent tools. */
export type AgentToolRoute={agent:AgentName;worker:AgyWorker;
  /** Request-id prefix; collect, message, cancel and read find the route by it, also for rows stored under the old per-vendor tools. */
  idPrefix:string;
  /** Async admission before a new send (e.g. the subscription quota reserve). Throwing refuses the launch. */
  beforeSend?:(model:string,requestId:string)=>Promise<unknown>;
  /** Only native image-capable routes expose targeted original pages; no paths/base64 accepted. */
  preparePages?:(requestId:string,model:string,pages:readonly {documentId:string;pageNo:number}[],previousRequestId?:string)=>string;
  /** When set, the task is composed from the host-held owner request instead of a Main-written brief. */
  forward?:(args:OwnerForward,requestId?:string)=>string};

type Args=OwnerForward&{brief?:string;documentPages?:{documentId:string;pageNo:number}[]};
/** Candidate-copy paths, for Main to pick what to read; host policy folders and dot-files are left out. */
function candidatePaths(root:string,limit=50){
  const out:string[]=[];let more=false;
  const visit=(dir:string,prefix:string,depth:number)=>{if(depth>8)return;
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(entry.name.startsWith('.')||entry.name==='node_modules'||entry.isSymbolicLink())continue;
      const rel=prefix+entry.name;
      if(entry.isDirectory()){visit(join(dir,entry.name),rel+'/',depth+1);continue;}
      if(!entry.isFile())continue;
      if(out.length>=limit){more=true;return;}
      out.push(rel);
    }};
  visit(root,'',0);return {files:out.sort(),...(more?{moreFiles:true}:{})};
}

export function agentTools(options: { runtimeId: string; authority: WorkAuthority; routes: readonly AgentToolRoute[]; subPolicy?: string;
  guardResult?:(id:string)=>void;guardParent?:(id:string)=>void;
  resolveTargetDir?:(requestId:string,targetDir:string)=>string;
  inheritTargetDir?:(requestId:string,previousRequestId:string)=>void;
  /** Publishes a completed agent's changed files through the host write pipeline. */
  apply?:(route:AgentToolRoute,requestId:string,binding:Parameters<AgyWorker['ticket']>[1],paths:string[]|undefined,signal?:AbortSignal)=>Promise<unknown> }) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(options.runtimeId)) throw new Error('invalid-runtime-id');
  const routes=options.routes;
  if(!routes.length||new Set(routes.map(r=>r.agent)).size!==routes.length)throw Error('invalid-agent-routes');
  for(const r of routes)if(!/^[a-z][a-z0-9]{0,15}-$/.test(r.idPrefix))throw Error('invalid-agent-request-prefix');
  const byAgent=(agent:string)=>{const r=routes.find(x=>x.agent===agent);if(!r)throw Error('agent-not-configured:'+agent);return r;};
  const byRequest=(id:string)=>{const r=routes.find(x=>id.startsWith(x.idPrefix));if(!r)throw Error('unknown-agent-request');return r;};
  const newId=(route:AgentToolRoute,taskId:unknown)=>route.idPrefix+createHash('sha256').update(`${options.runtimeId}:${taskId}`).digest('hex');
  const maxTimeout=(route:AgentToolRoute)=>route.worker?.toolTimeoutMaximum??180000;
  const maximumTimeoutMs=Math.max(...routes.map(maxTimeout));
  const bindingFor=(conversationId:unknown)=>options.authority.current(`${options.runtimeId}:${conversationId}`);
  const reply=(value:unknown)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
  const ticket=(route:AgentToolRoute,value:ReturnType<AgyWorker['ticket']>)=>{options.guardResult?.(value.requestId);
    let files={};
    if(value.state==='completed'||(value.state==='unconfirmed'&&!value.ownedHere)){
      try{const candidate=route.worker.candidate(value.requestId,value.binding);if(candidate)files=candidatePaths(candidate.root);}catch{/* no candidate copy */}
    }
    return reply({requestId:value.requestId,agent:route.agent,state:value.state,ownedHere:value.ownedHere,
      needsHostInspection:value.needsHostInspection,reason:value.result?.reason,response:value.result?.response,
      cumulativeUsage:value.result?.usage,wallMs:value.result?.wallMs,...files,
      timing:route.worker.timing(value.requestId),progress:route.worker.progress(value.requestId,value.binding)});};
  const forwarding=routes.some(r=>r.forward),pagesAvailable=routes.some(r=>r.preparePages);
  // Generous ceilings only; segment ids come from read_owner_request.
  // owner 2026-11-10: in the mixed-line test Qwen planned a withhold in its thinking and then sent the call without the
  // optional field (2 of 6 runs). withhold is therefore required: [] is an explicit "nothing to keep back".
  const forwardFields={turns:Type.Optional(Type.Array(Type.Integer({minimum:1}),{minItems:1,maxItems:64})),
    part:Type.Optional(Type.Array(Type.String({pattern:'^t[0-9]+\\.[0-9]+$'}),{minItems:1,maxItems:256})),
    withhold:Type.Array(Type.String({pattern:'^t[0-9]+\\.[0-9]+$'}),{minItems:0,maxItems:256}),
    constraints:Type.Optional(Type.Array(Type.Object({segment:Type.String({pattern:'^t[0-9]+\\.[0-9]+$'}),
      quote:Type.String({minLength:1,maxLength:64*1024})},{additionalProperties:false}),{maxItems:256}))};
  const pageFields={documentPages:Type.Optional(Type.Array(Type.Object({
    documentId:Type.String({pattern:'^(document|document-adoption)-[a-f0-9]{64}$'}),pageNo:Type.Integer({minimum:1})
  },{additionalProperties:false}),{minItems:1,maxItems:8}))};
  const timeoutFields={timeoutMs:Type.Optional(Type.Integer({minimum:100,maximum:maximumTimeoutMs})),timeoutReason:Type.Optional(Type.String({minLength:1,maxLength:500}))};
  /** What the old per-route schemas enforced, now that one schema serves every route. */
  const admit=(route:AgentToolRoute,args:Args&{timeoutMs?:number})=>{
    if(args.timeoutMs!==undefined&&args.timeoutMs>maxTimeout(route))throw Error('agent-timeout-above-maximum:'+maxTimeout(route));
    if(args.documentPages?.length&&!route.preparePages)throw Error('agent-document-pages-unavailable:'+route.agent);
    if(!route.forward){
      if(!args.brief)throw Error('agent-needs-brief:'+route.agent);
      if(args.turns?.length||args.part?.length||args.constraints?.length)
        throw Error('agent-gets-brief-only:'+route.agent+' receives only brief; put the needed constraints in brief');
    }
  };
  const task=(route:AgentToolRoute,args:Args,requestId?:string)=>{
    const body=route.forward?route.forward(args,requestId):'Delegated task:\n'+args.brief;
    return options.subPolicy?options.subPolicy+'\n\n'+body:route.forward?body:args.brief!;
  };
  const enumOf=(names:readonly string[])=>Type.Union(names.map(n=>Type.Literal(n)));
  const agents=routes.map(r=>r.agent);
  const who=routes.map(r=>r.agent+' ('+AGENT_LABEL[r.agent]+(r.forward?'':', brief only')+')').join(', ');
  const forwarders=routes.filter(r=>r.forward).map(r=>r.agent).join('/');
  return defineExtension({ name: 'mira-agents', tools: [defineTool({
    name:'start_agent',
    description:'Start a child agent on a candidate copy and return its requestId. '+who+'. Pick a model from read_resources.'
      +(options.resolveTargetDir?' files are relative to targetDir or the workspace. Pass [] only for new-file tasks.':' files are workspace paths.')
      +(forwarding?' '+forwarders+' get the owner\'s current turn (brief is notes). Use turns for earlier turns, part/withhold with read_owner_request segment ids. Always pass withhold (or []) to keep back credentials and unneeded personal details. Quote omitted task constraints as {segment,quote}.':'')
      +(pagesAvailable?' Use documentPages only for visual details missing from Markdown.':''),
    replay:'safe',executionMode:'sequential',
    parameters:Type.Object({agent:enumOf(agents),model:Type.String({minLength:1,maxLength:101}),
      brief:forwarding?Type.Optional(Type.String({minLength:1,maxLength:256*1024})):Type.String({minLength:1,maxLength:256*1024}),
      files:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:1000}),{maxItems:100})),
      role:Type.Optional(Type.String({pattern:'^[a-z0-9-]{1,60}$'})),...timeoutFields,
      ...(options.resolveTargetDir?{targetDir:Type.Optional(Type.String({minLength:1,maxLength:1000}))}:{}),
      ...(forwarding?forwardFields:{}),...(pagesAvailable?pageFields:{})},{additionalProperties:false}),
    async execute(args,api){const route=byAgent(args.agent),a=args as Args&typeof args;admit(route,a);
      const binding=bindingFor(api.conversationId),id=newId(route,api.taskId);
      let targetDir:string|undefined;
      if(args.targetDir!==undefined){
        if(typeof args.targetDir!=='string'||!options.resolveTargetDir)throw Error('invalid-agent-target');
        if(args.files===undefined)throw Error('agent-target-files-required: when targetDir is set, pass files (relative paths to copy into the candidate) or pass files: [] only for new-file tasks');
        targetDir=options.resolveTargetDir(id,args.targetDir);
      }
      if(targetDir!==undefined&&!route.worker.isolatedCandidate)throw Error('agent-target-requires-candidate-copy');
      let prompt=task(route,a,id);
      if(!route.worker.attempts().some(x=>x.id===id))await route.beforeSend?.(args.model,id);
      if(route.preparePages)prompt+=route.preparePages(id,args.model,a.documentPages??[]);
      return ticket(route,route.worker.launch({id,binding,model:args.model,prompt,role:args.role,files:args.files,
        timeoutMs:args.timeoutMs,timeoutReason:args.timeoutReason,...(targetDir!==undefined?{targetDir}:{})}));}
  }),defineTool({
    name:'collect_agent',description:'Wait for a started agent and return its state, reply and progress; waitMs defaults to 180000 (up to 300000). A still-running agent keeps running. files lists its candidate copy; read one with read_agent_file.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String(),waitMs:Type.Optional(Type.Integer({minimum:0,maximum:300000}))},{additionalProperties:false}),
    async execute(args,api,context){const route=byRequest(args.requestId);options.guardResult?.(args.requestId);
      const binding=bindingFor(api.conversationId);
      const value=await collectAgyCompletion(route.worker,args.requestId,binding,args.waitMs,context.abortSignal);
      return 'parent' in value?reply({...value,agent:route.agent,progress:route.worker.progress(args.requestId,binding)}):ticket(route,value);}
  }),defineTool({
    name:'message_agent',description:'Send a follow-up (an answer, a correction or a repair request) to the same agent; it starts when the agent\'s current turn ends. Returns a new requestId to collect.'
      +(forwarding?' For '+forwarders+' pass the same turns, part, withhold and constraints as in start_agent.':''),
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String(),brief:Type.String({minLength:1,maxLength:256*1024}),
      ...timeoutFields,...(forwarding?forwardFields:{}),...(pagesAvailable?pageFields:{})},{additionalProperties:false}),
    async execute(args,api){const route=byRequest(args.requestId),a=args as Args&typeof args;admit(route,a);
      const binding=bindingFor(api.conversationId),id=newId(route,api.taskId);
      options.guardParent?.(args.requestId);
      options.inheritTargetDir?.(id,args.requestId);
      // A continuation must use the parent's model (the worker refuses any other).
      const model=route.worker.describe(args.requestId).model;
      let prompt=route.forward?task(route,a):args.brief;
      if(!route.worker.attempts().some(x=>x.id===id))await route.beforeSend?.(model,id);
      if(route.preparePages)prompt+=route.preparePages(id,model,a.documentPages??[],args.requestId);
      const value=route.worker.message({id,binding,model,prompt,previousRequestId:args.requestId,
        timeoutMs:args.timeoutMs,timeoutReason:args.timeoutReason});
      route.worker.flushMessages(args.requestId,binding);return reply({...value,agent:route.agent});}
  }),defineTool({
    name:'read_agent_file',description:'Read one file from an agent\'s candidate copy. A stopped unfinished run returns the partial file for diagnosis only.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String(),path:Type.String()},{additionalProperties:false}),
    async execute(args,api){const route=byRequest(args.requestId);options.guardResult?.(args.requestId);
      const binding=bindingFor(api.conversationId),state=route.worker.ticket(args.requestId,binding);
      if(state.state==='unconfirmed'&&!state.ownedHere){
        const partial=route.worker.partialCandidateFile(args.requestId,binding,args.path);
        return reply({path:partial.path,content:partial.content,partial:true,note:'Stopped run: for diagnosis only; it cannot be applied.'});
      }
      const file=route.worker.candidateFile(args.requestId,binding,args.path);return reply({path:file.path,content:file.content,created:file.beforeHash===null});}
  }),...(options.apply?[defineTool({
    name:'apply_agent_files',description:'Write a completed agent\'s new and changed files (all or selected paths). The host verifies the original files are unchanged, applies review policy, and keeps backups.'
      +(options.resolveTargetDir?' For a targetDir task, the host applies machine permissions and writes to that folder.':'')
      +' Workspace tasks run workspace checks. This tool never deletes files.',
    replay:'unsafe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String(),paths:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:240}),{minItems:1,maxItems:64,uniqueItems:true}))},{additionalProperties:false}),
    async execute(args,api,context){const route=byRequest(args.requestId);options.guardResult?.(args.requestId);
      return reply(await options.apply!(route,args.requestId,bindingFor(api.conversationId),args.paths,context.abortSignal));}
  })]:[]),defineTool({
    name:'cancel_agent',description:'Stop a running agent. Its counted attempt and what it wrote so far are kept.',
    replay:'safe',executionMode:'sequential',parameters:Type.Object({requestId:Type.String()},{additionalProperties:false}),
    async execute(args,api){const route=byRequest(args.requestId),binding=bindingFor(api.conversationId);
      // A queued follow-up has no attempt yet; cancelling it only drops it from the mailbox.
      const queued=route.worker.queued(args.requestId,binding),value=await route.worker.cancel(args.requestId,binding);
      return queued?reply({...value,agent:route.agent}):ticket(route,value);}
  })] });
}

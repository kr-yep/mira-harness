import {runEdge} from './edge-bridge.mjs';
import type {PiWorkspaceSource} from './worker-context.ts';
import type {CenterPolicy} from './edge-center.ts';
import type {Flow,Options} from './edge-flow.ts';

export type EdgeTools={
  list:()=>string[];
  changes:()=>unknown;
  checks:()=>Promise<unknown>;
  publish?:(path:string,content:string,base:string|null,family:string,model:string,sources:string[])=>Promise<{
    written:string[];unchanged?:string[];checksPassed?:string[];check?:{result:string;output:string};
    review?:Record<string,unknown>
  }>;
};
type Job={id:string;kind:'analyze'|'calculate'|'compare'|'sort'|'evidence';task:string;deps:string[]};
type Plan={goal:string;acceptance:string[];jobs:Job[]};
type Ask=(stage:string,family:string,instruction:string,data:object,deps?:string[])=>Promise<string>;
export type Evidence=(query:string,stage:string,deps?:string[])=>Promise<unknown>;

// Each tool is scoped to the current input snapshot. Never interpret a planner's task as shell text.
export async function executeJobs(text:string,o:Options,f:Flow,p:CenterPolicy,ask:Ask,evidence:Evidence,facts:object){
  if(!text.startsWith('{'))return {goal:text};
  const plan:Plan&{error?:string}=await runEdge({op:'plan',plan:JSON.parse(text)},o.signal,'orchestrate');
  if(plan.error)throw Error(plan.error);
  const ids=new Map(plan.jobs.map(job=>[job.id,job]));
  const nodes=plan.jobs.map(job=>{
    const [agent,model]=job.kind==='analyze'?[p.author,p.models[1]]:job.kind==='evidence'?['local','evidence']:['rust','exact'];
    return {id:job.id,deps:job.deps,candidates:[{agent,model,headroom:1}]};
  });
  const output=new Map<string,unknown>();
  while(output.size<nodes.length){
    const state=Object.fromEntries([...output.keys()].map(k=>[k,'completed']));
    const next=await runEdge({nodes,states:state},o.signal,'delegates');
    if(!next.frontier?.length)throw Error(next.issue??'no-ready-job');
    const batch=await Promise.allSettled(next.frontier.map(async({id,agent}:{id:string;agent:string})=>{
      const job=ids.get(id)!,stage='job-'+id;
      const deps=job.deps.length?job.deps.map(dep=>'job-'+dep):['plan'];
      const inputs=Object.fromEntries(job.deps.map(dep=>[dep,output.get(dep)]));
      if(job.kind==='analyze'){
        const result=await ask(stage,agent,'Answer only this subproblem. Give a concise finding and supporting references. No tools.',
          {task:job.task,inputs,facts},deps);
        output.set(id,result);
      }else if(job.kind==='evidence'){
        output.set(id,await evidence(job.task,stage,deps));
      }else{
        const start=performance.now();
        const prefix=job.kind==='compare'?'/比對 ':job.kind==='sort'?'/排序 ':'';
        const result=await runEdge({op:'direct',text:prefix+job.task},o.signal,'orchestrate');
        if(result.answer==null)throw Error('unsupported-exact-operation');
        output.set(id,result.answer);
        f.nodes.push({id:stage,kind:job.kind,model:'rust',ms:Math.round(performance.now()-start),state:'completed',deps});
      }
    }));
    for(const done of batch)if(done.status==='rejected')throw done.reason;
  }
  const consumed=new Set(plan.jobs.flatMap(job=>job.deps));
  return {goal:plan.goal,acceptance:plan.acceptance,
    results:plan.jobs.filter(job=>!consumed.has(job.id)).map(job=>({id:job.id,task:job.task,result:output.get(job.id)}))};
}

export async function exactEvidence(files:PiWorkspaceSource[],query:string,signal?:AbortSignal){
  const result=await runEdge({op:'evidence',query,files},signal,'orchestrate');
  if(result.error)throw Error(result.error);
  return result.hits as {path:string;line:number;text:string}[];
}

export async function publishCandidate(o:Options,f:Flow,path:string,files:PiWorkspaceSource[],policy:CenterPolicy,
  initial:string,ask:Ask){
  const publish=o.workspace?.publish;
  if(!publish)throw Error('reviewed-write-unavailable');
  const base=files.find(file=>file.path===path)?.hash??null;
  const model=policy.models[1]!;
  let candidate=initial;
  for(let round=0;round<=1;round++){
    const proposal=JSON.parse(candidate);
    if(proposal.path!==path||typeof proposal.content!=='string'||!proposal.content.trim())throw Error('invalid-target-or-content');
    o.assertCurrent();o.signal?.throwIfAborted();
    const started=performance.now();
    for(const source of files)if(source.path!==path&&o.read(source.path).hash!==source.hash)throw Error('source-changed');
    const result=await publish(path,proposal.content,base,policy.author,model,files.filter(s=>s.path!==path).map(s=>s.path));
    const id='publish-'+round;
    const state=result.written.length?'written':result.unchanged?.length?'unchanged':result.check?.result??String(result.review?.state??'blocked');
    const reviewer=result.review?.reviewer as {model?:string;label?:string}|undefined;
    f.nodes.push({id,kind:'publication',model:reviewer?.model,ms:Math.round(performance.now()-started),state,deps:[round?'repair-publication':'author']});
    f.plan.representations?.push({stage:id,checks:result.checksPassed,reviewer,state});
    if(state==='written'||state==='unchanged'){
      f.direct=state==='unchanged'?'檔案內容已相同，沒有寫入。':
        '已寫入 '+path+'。'+(result.checksPassed?.length?'通過檢查 '+result.checksPassed.join('、')+'。':'')+
        '複核通過'+(reviewer?.model?'（'+[reviewer.label,reviewer.model].filter(Boolean).join('，')+'）':'')+'。';
      return;
    }
    if(round||!['failed','changes-requested'].includes(state))throw Error('publication-'+state);
    candidate=await ask('repair-publication',policy.author,'Fix the specific review or test failure. Return the complete JSON {path,content} again.',
      {candidate,feedback:result.check?.output??result.review?.feedback},[id]);
  }
}

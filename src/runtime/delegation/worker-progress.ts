/** Pure projection of observed vendor events. It never infers private reasoning or execution success. */
type Row={cursor:number;observedAt?:number;event:Record<string,unknown>};
type Step={index:number|null;type:string;state:string;tool?:string;observedAt?:number;duration?:number};
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export const WORKER_PROGRESS_TOOLS:ReadonlySet<string>=new Set(['view_file','grep_search','list_dir','find_by_name','write_to_file','replace_file_content','multi_replace_file_content',
  'search_web','WebSearch','web_search','web_fetch','mcp__mira_web__web_search','mcp__mira_web__web_fetch']);
const writes=new Set(['write_to_file','replace_file_content','multi_replace_file_content']);
export function summarizeWorkerProgress(rows:Row[],now:number){
  const steps=new Map<number,Step>();let lastStep:Step|null=null,lastObservedAt:number|null=null,cursor=0;
  for(const row of [...rows].sort((a,b)=>a.cursor-b.cursor)){
    if(!Number.isSafeInteger(row.cursor)||row.cursor<0||!object(row.event))continue;
    cursor=Math.max(cursor,row.cursor);
    const observedAt=Number.isSafeInteger(row.observedAt)&&row.observedAt!>=0?row.observedAt:undefined;
    if(observedAt!==undefined)lastObservedAt=observedAt;
    const e=row.event,s=e.step_update;
    if(e.event==='step_update'&&object(s)&&Number.isSafeInteger(s.step_index)&&Number(s.step_index)>=0&&
      ['tool','agent_response','user_input'].includes(String(s.step_type))&&['ACTIVE','RUNNING','DONE','ERROR'].includes(String(s.state))){
      const tool=typeof s.tool_name==='string'&&WORKER_PROGRESS_TOOLS.has(s.tool_name)?s.tool_name:undefined;
      const duration=typeof s.duration_seconds==='number'&&Number.isFinite(s.duration_seconds)&&s.duration_seconds>=0?s.duration_seconds:undefined;
      lastStep={index:Number(s.step_index),type:String(s.step_type),state:String(s.state),...(tool?{tool}:{}),
        ...(observedAt!==undefined?{observedAt}:{}),...(duration!==undefined?{duration}:{})};
      steps.set(lastStep.index!,lastStep);
    }else if(e.event==='tool'){
      const name=e.name??(object(e.tool)?e.tool.name:undefined);
      lastStep={index:null,type:'tool',state:'observed',...(typeof name==='string'&&WORKER_PROGRESS_TOOLS.has(name)?{tool:name}:{}),
        ...(observedAt!==undefined?{observedAt}:{})};
    }
  }
  const values=[...steps.values()],toolSteps={completed:0,failed:0,running:0};let completedEdits=0,reportedResponseSeconds=0;
  for(const step of values){
    if(step.type==='tool'){
      if(step.state==='DONE'){toolSteps.completed++;if(step.tool&&writes.has(step.tool))completedEdits++;}
      else if(step.state==='ERROR')toolSteps.failed++;else if(['ACTIVE','RUNNING'].includes(step.state))toolSteps.running++;
    }else if(step.type==='agent_response'&&step.state==='DONE')reportedResponseSeconds+=step.duration??0;
  }
  return {cursor,lastObservedAt,quietMs:lastObservedAt===null?null:Math.max(0,now-lastObservedAt),toolSteps,
    lastStep,completedEdits,reportedResponseSeconds,
    };
}

/** Read-only, source-faithful usage rollup. It never estimates monetary cost. */
export type WorkUsageRecord = {
  id:string;route:string;model:string;thinking?:string;role?:string;revision:number;state:string;
  parent?:string|null;conversationId?:string;usage?:Record<string,number>;usageMode:'incremental'|'cumulative';
  startedAt?:number;finishedAt?:number;wallMs?:number;actualCostUsd?:number;
};

type MetricRole='input'|'output'|'cacheRead'|'cacheWrite'|'reasoning'|'total';
type AliasMap=Record<MetricRole,string[]>;
const PI_ALIASES:AliasMap={input:['input','input_tokens'],output:['output','output_tokens'],cacheRead:['cacheRead','cache_read_tokens'],
  cacheWrite:['cacheWrite','cache_write_tokens'],reasoning:['reasoning','reasoning_tokens','thinking_tokens'],total:['totalTokens','total_tokens']};
const AGY_ALIASES:AliasMap={input:['input_tokens','input'],output:['output_tokens','output'],cacheRead:['cache_read_tokens','cacheRead'],
  cacheWrite:['cache_write_tokens','cacheWrite'],reasoning:['thinking_tokens','reasoning','reasoning_tokens'],total:['total_tokens','totalTokens']};
const OPENROUTER_ALIASES:AliasMap={input:['input','input_tokens'],output:['output','output_tokens'],cacheRead:['cacheRead','cache_read_tokens'],
  cacheWrite:['cacheWrite','cache_write_tokens'],reasoning:['reasoning','reasoning_tokens','thinking_tokens'],total:['totalTokens','total_tokens']};
const aliases=(route:string):AliasMap=>route==='agy'?AGY_ALIASES:route==='main'||route==='pi'?PI_ALIASES:OPENROUTER_ALIASES;
const validCount=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const validAmount=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER;
const validTime=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
/** AGY totals can exclude cache reads repeated across internal model rounds. */
export function freshTokens(total:number|null,cache:number|null,output:number|null):number|null{
  if(total===null||cache===null)return null;
  return cache>total-(output??0)?total:total-cache;
}
const groupKey=(r:Pick<WorkUsageRecord,'route'|'model'|'thinking'>)=>JSON.stringify([r.route,r.model,r.thinking??null]);
const receiptFingerprint=(r:WorkUsageRecord)=>JSON.stringify([r.id,r.route,r.model,r.thinking??null,r.role??null,r.revision,r.state,
  r.parent??null,r.conversationId??null,r.usageMode,r.startedAt??null,r.finishedAt??null,r.wallMs??null,r.actualCostUsd??null,
  Object.entries(r.usage??{}).sort(([a],[b])=>a.localeCompare(b))]);
const safeSum=(values:number[])=>{const total=values.reduce((a,b)=>a+b,0);return Number.isFinite(total)&&total<=Number.MAX_SAFE_INTEGER?total:null;};
const bounds=(values:(number|null)[])=>{let earliest:number|null=null,latest:number|null=null,knownRequests=0;
  for(const value of values)if(value!==null){knownRequests++;earliest=earliest===null?value:Math.min(earliest,value);latest=latest===null?value:Math.max(latest,value);}
  return {earliest,latest,knownRequests,unknownRequests:values.length-knownRequests};};

/**
 * Summarize already work-scoped receipts. Duplicate identical IDs collapse; conflicting IDs are
 * surfaced once as unknown. Cumulative snapshots contribute only deltas against a compatible parent.
 */
export function summarizeWorkUsage(records:WorkUsageRecord[]){
  const byId=new Map<string,WorkUsageRecord>(),conflicts=new Set<string>();
  for(const record of records){
    const previous=byId.get(record.id);
    if(!previous)byId.set(record.id,record);
    else if(receiptFingerprint(previous)!==receiptFingerprint(record))conflicts.add(record.id);
  }
  const unique=[...byId.values()];
  const rawMetric=(record:WorkUsageRecord,role:MetricRole):{value:number|null;sourceField?:string;issue?:string}=>{
    const found=(aliases(record.route)[role]??[]).filter(field=>record.usage&&Object.hasOwn(record.usage,field));
    if(!found.length)return {value:null,issue:'missing'};
    const values=found.map(field=>record.usage![field]);
    if(values.some(value=>!validCount(value)))return {value:null,sourceField:found[0],issue:'invalid-count'};
    if(new Set(values).size!==1)return {value:null,sourceField:found.join('|'),issue:'alias-conflict'};
    return {value:values[0]!,sourceField:found[0]};
  };
  const expectedRoles=(route:string):MetricRole[]=>route==='agy'
    ?['input','output','cacheRead','reasoning','total']
    :route==='openrouter'?['input','output','total']:['input','output','cacheRead','cacheWrite','reasoning','total'];
  const clean=unique.map(record=>{
    const conflict=conflicts.has(record.id),mapped=expectedRoles(record.route).map(role=>({role,...rawMetric(record,role)}));
    const parent=record.parent?byId.get(record.parent):undefined;
    const parentCompatible=!!parent&&parent.usageMode==='cumulative'&&parent.route===record.route&&parent.model===record.model&&
      typeof record.conversationId==='string'&&record.conversationId.trim().length>0&&
      typeof parent.conversationId==='string'&&parent.conversationId===record.conversationId&&!conflicts.has(parent.id);
    const metrics=mapped.map(metric=>{
      let delta=metric.value,issue=metric.issue;
      if(record.usageMode==='cumulative'){
        if(!record.parent){/* A root receipt is the first cumulative snapshot for this conversation. */
        }else if(!parentCompatible){delta=null;issue='incompatible-parent';}
        else{
          const prior=rawMetric(parent!,metric.role);
          if(metric.value===null||prior.value===null){delta=null;issue=metric.value===null?metric.issue:prior.issue==='missing'?'parent-metric-missing':'parent-metric-invalid';}
          else if(metric.value<prior.value){delta=null;issue='counter-decreased';}
          else delta=metric.value-prior.value;
        }
      }
      if(conflict){delta=null;issue='conflicting-duplicate';}
      return {role:metric.role,reportedField:metric.sourceField??null,reportedValue:metric.value,delta,issue:issue??null};
    });
    const amount=!conflict&&validAmount(record.actualCostUsd)?record.actualCostUsd:null;
    const start=validTime(record.startedAt)?record.startedAt:null,end=validTime(record.finishedAt)?record.finishedAt:null;
    const invertedInterval=start!==null&&end!==null&&end<start;
    const invalidInterval=(record.startedAt!==undefined&&!validTime(record.startedAt))||
      (record.finishedAt!==undefined&&!validTime(record.finishedAt));
    const derivedWall=record.wallMs===undefined&&start!==null&&end!==null&&!invertedInterval?end-start:null;
    const wall=!conflict&&!invertedInterval?(record.wallMs===undefined?derivedWall:validTime(record.wallMs)?record.wallMs:null):null;
    return {id:record.id,route:record.route,model:record.model,...(record.thinking===undefined?{}:{thinking:record.thinking}),
      ...(record.role===undefined?{}:{role:record.role}),revision:record.revision,state:conflict?'conflict':record.state,
      ...(record.parent==null?{}:{parent:record.parent}),...(record.conversationId===undefined?{}:{conversationId:record.conversationId}),
      usageMode:record.usageMode,metrics,actualCostUsd:amount,actualCostKnown:amount!==null,
      startedAt:!conflict?start:null,finishedAt:!conflict?end:null,wallMs:wall,
      elapsedSource:wall===null?'unknown':record.wallMs===undefined?'derived-from-interval':'reported',
      issues:[...(conflict?['conflicting-duplicate']:[]),...metrics.filter(m=>m.issue).map(m=>`${m.role}:${m.issue}`),
        ...(!conflict&&record.actualCostUsd!==undefined&&amount===null?['invalid-cost']:[]),
        ...(!conflict&&record.wallMs!==undefined&&wall===null?['invalid-wall-time']:[]),
        ...(!conflict&&invertedInterval?['inverted-interval']:[]),...(!conflict&&invalidInterval?['invalid-interval']:[])]};
  });
  const groupsMap=new Map<string,typeof clean>();
  for(const row of clean){const key=groupKey(row),group=groupsMap.get(key);
    if(group)group.push(row);else groupsMap.set(key,[row]);}
  const summarize=(rows:typeof clean)=>{
    const roles=[...new Set(rows.flatMap(row=>row.metrics.map(metric=>metric.role)))];
    const tokenUsage=Object.fromEntries(roles.map(role=>{
      const values=rows.map(row=>row.metrics.find(metric=>metric.role===role)?.delta??null),known=values.filter((v):v is number=>v!==null);
      const sum=known.length?safeSum(known):null,overflow=known.length>0&&sum===null;
      return [role,{knownTotal:sum,knownRequests:overflow?0:known.length,unknownRequests:overflow?values.length:values.length-known.length,...(overflow?{overflow:true}:{})}];
    }));
    const costs=rows.map(row=>row.actualCostUsd),knownCosts=costs.filter((v):v is number=>v!==null);
    const elapsed=rows.map(row=>row.wallMs),knownElapsed=elapsed.filter((v):v is number=>v!==null);
    const stateCounts=Object.fromEntries([...new Set(rows.map(row=>row.state))].map(state=>[state,rows.filter(row=>row.state===state).length]));
    const starts=rows.map(row=>row.startedAt),ends=rows.map(row=>row.finishedAt);
    return {requestCount:rows.length,stateCounts,tokenUsage,
      actualCostUsd:{knownTotal:knownCosts.length?safeSum(knownCosts):null,knownRequests:safeSum(knownCosts)===null&&knownCosts.length?0:knownCosts.length,
        unknownRequests:safeSum(knownCosts)===null&&knownCosts.length?costs.length:costs.length-knownCosts.length,
        ...(safeSum(knownCosts)===null&&knownCosts.length?{overflow:true}:{})},
      requestElapsedMs:{knownTotal:knownElapsed.length?safeSum(knownElapsed):null,knownRequests:safeSum(knownElapsed)===null&&knownElapsed.length?0:knownElapsed.length,
        unknownRequests:safeSum(knownElapsed)===null&&knownElapsed.length?elapsed.length:elapsed.length-knownElapsed.length,
        ...(safeSum(knownElapsed)===null&&knownElapsed.length?{overflow:true}:{})},
      observedWindow:{startedAt:bounds(starts),finishedAt:bounds(ends)}};
  };
  const groups=[...groupsMap.entries()].map(([key,rows])=>{const [route,model,thinking]=JSON.parse(key) as [string,string,string|null];
    return {route,model,...(thinking===null?{}:{thinking}),...summarize(rows)};});
  return {...summarize(clean),duplicateReplaysCollapsed:records.length-unique.length,conflictingRequestIds:[...conflicts].sort(),
    groups,requests:clean};
}

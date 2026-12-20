import {digest} from '../main/main-journal.ts';
import {runEdge} from './edge-bridge.mjs';
import type {Flow,Options} from './edge-flow.ts';

type Example={input:number[];output:number|number[]};
type Learned={examples:Example[];state:string;ops?:string[]};
type Pending={key:string;example:Example;applied:boolean};
const vector=(x:unknown):x is number[]=>Array.isArray(x)&&x.length<=4096&&x.every(Number.isSafeInteger);
const valid=(x:unknown):x is Example['output']=>Number.isSafeInteger(x)||vector(x);
const pendingKey=(o:Options)=>'edge-example:'+o.key;
const label:Record<string,string>={learning:'收集範例中',ambiguous:'仍有多種解法',confirm:'等待獨立範例確認',active:'已啟用',retired:'已停用'};

async function remember(o:Options,key:string,example:Example){
  const prior=o.journal.get<Learned>(key);
  if(prior?.state==='retired')return '此工具已停用，請另取名稱重新教學。';
  const examples=prior?.examples??[];
  if(examples.length>=32)return '已達範例上限，請另取名稱。';
  const result=await runEdge({examples:[...examples,example]},o.signal,'recipe');
  o.assertCurrent();
  o.journal.put(key,{examples:[...examples,example],state:result.state,ops:result.ops});
  return [label[result.state],result.ops?.join(' → ')].filter(Boolean).join('，');
}

// Only the owner supplies labels, either directly or by grading the last result.
export async function gradeTool(o:Options,id:string,grade:number){
  const pending=o.journal.get<Pending&{id:string}>(pendingKey(o));
  if(pending?.id!==id||o.privacy)return;
  if(pending.applied&&grade<100){
    o.journal.put(pending.key,{state:'retired',examples:[]});
    return '已停用這條工具。';
  }
  if(!pending.applied&&grade===100)return remember(o,pending.key,pending.example);
}

export const designInstruction='Model the optimization without solving it. Include problems in that same object {plan:string, fields, problems:[{name:string,field:number,labels:string[],costs:number[][],allowed?:boolean[][],distinctMin?:number,limits?:Record<string,number>,differentNeighbors?:boolean}]}. One problem per explicit scenario, including relaxations. Minimize total integer costs. Choose one label per row; for a single choice use one row. allowed masks individual choices. limits are maximum counts by label. field is the one-based answer position holding the chosen label or concatenated labels, 0 if absent. Use outputs to project solver results to one-based answer positions: outputs?:{cost?:number,second?:number,gap?:number,feasible?:number,rowCosts?:number[],attributes?:Record<string,number>}. second is runner-up cost, gap is second minus minimum, feasible counts all valid assignments. For single-choice attributes, table maps each attribute name to an integer vector aligned with labels. Only map slots the scenario determines. If not exactly representable use problems:[], never drop constraints.';

export type Field={name:string;type:'string'|'integer'|'number'|'boolean';dependsOn?:string[];also?:string[]};
export const fieldInstruction='Plan only. Return a JSON object with plan (a short string of instructions, no answers) and fields, an ordered list of exactly units entries {name,type,dependsOn?,also?}. Use unique descriptive ASCII identifiers, type string, boolean, integer or number. dependsOn lists input names. One slot per requested output. For one shared slot use one name and optional also aliases. Different slots stay distinct even if values match. Check count and order against the question.';

export async function readPlan(text:string,units:number,signal?:AbortSignal){
  let data;
  try{data=JSON.parse(text);}catch{return;}
  const plan=Array.isArray(data?.plan)&&data.plan.every((s:unknown)=>typeof s==='string')?data.plan.join('\n'):data?.plan;
  if(typeof plan!=='string'||!plan.trim()||!Array.isArray(data.fields))return;
  const result=await runEdge({units,fields:data.fields},signal,'fields');
  if(result.state==='valid')return {plan,fields:data.fields as Field[],problems:Array.isArray(data.problems)?data.problems:[]};
}

// A focused recheck covers every field sharing an input or optimization scenario.
export function reviewGroups(fields:Field[],problems?:unknown[]){
  const names=new Map<string,number>();
  fields.forEach((field,i)=>[field.name,...field.also??[]].forEach(name=>names.set(name,i+1)));
  const groups=fields.flatMap((field,i)=>field.dependsOn?.length?[[i+1,...field.dependsOn.map(name=>names.get(name)!)]]:[]);
  for(const raw of problems??[]){
    const p=raw as {field?:number;outputs?:Record<string,unknown>};
    const indices=[p?.field,...Object.values(p?.outputs??{}).flatMap(v=>v&&typeof v==='object'?Object.values(v):[v])];
    groups.push(indices.filter((n):n is number=>typeof n==='number'&&n>0));
  }
  return groups;
}

export async function evaluateDesign(problems:unknown[],candidate:string,signal?:AbortSignal){
  const values=JSON.parse(candidate);
  const reports=[];
  for(const spec of problems){
    if(!spec||typeof spec!=='object')continue;
    const {field,name,labels,costs,limits,allowed,differentNeighbors,distinctMin,outputs,table}=spec as Record<string,any>;
    const value=values[field-1];
    const proposal=typeof value!=='string'?undefined:costs?.length===1?[value]:
      Array.isArray(labels)&&labels.every(l=>typeof l==='string'&&[...l].length===1)?[...value]:undefined;
    const result=await runEdge({field,outputs,table,labels,costs,limits,allowed,differentNeighbors,distinctMin,proposal,method:'optimal'},signal,'methods');
    reports.push({field,name,...result});
  }
  return reports;
}

export async function dreamTool(o:Options,f:Flow){
  const text=o.message.trim();
  if(text.startsWith('/最佳化 ')){
    f.plan={route:'rust',class:'optimization'};
    try{
      const request=JSON.parse(text.slice(5));
      const result=await runEdge(request,o.signal,'methods');
      f.direct=o.filter(JSON.stringify(result));
      f.nodes.push({id:'optimize',deps:[],kind:'methods',model:'rust',ms:Math.round(performance.now()-f.start),state:result.state});
    }catch{ o.signal?.throwIfAborted();f.blocked='請提供合法的成本矩陣、標籤及限制。'; }
    return true;
  }
  const explicit=/^\/(學工具|工具|停用工具)\s+/.exec(text);
  if(o.privacy){
    if(explicit)f.blocked='隱私模式不存取學習範例。';
    return !!explicit;
  }
  const body=explicit?text.slice(explicit[0].length):text.replace(/^\/協作\s+(?:(?:auto|dream|local)\s+)?(?:general\s+)?/i,'');
  const match=/^([\p{L}0-9_ -]{1,80}?)\s+(\[[\d,\s-]*\])(?:\s*=>\s*(.+))?$/u.exec(body);
  const name=match?.[1]??body;
  if(!explicit&&(!match||match[3]||!/[\p{L}]/u.test(name)))return false;
  const key='edge-recipe:'+digest([o.key,o.profile,name]);
  if(explicit)f.plan={route:'rust',class:'recipe'};
  const prior=o.journal.get<Learned>(key);
  if(explicit?.[1]==='停用工具'){
    o.journal.put(key,{state:'retired',examples:[]});f.direct='已停用這條工具。';return true;
  }
  if(explicit?.[1]==='工具'&&!match){f.direct=prior?[label[prior.state],prior.ops?.join(' → ')].filter(Boolean).join('，'):'尚未建立工具。';return true;}
  let input,output;
  try{input=JSON.parse(match?.[2]??'');if(match?.[3])output=JSON.parse(match[3]);}catch{/* Invalid examples are never executed. */}
  if(!vector(input)||explicit?.[1]==='學工具'&&!valid(output)||explicit?.[1]!=='學工具'&&match?.[3]){
    if(explicit)f.blocked='用法 /學工具 名稱 [1,2] => 3 或 /工具 名稱 [3,4]';
    return !!explicit;
  }
  if(explicit?.[1]==='學工具'){
    f.direct=await remember(o,key,{input,output});return true;
  }
  if(prior?.state==='active'&&(explicit||!text.startsWith('/')&&!o.intent?.paper&&!o.intent?.lead&&!o.intent?.review&&!o.intent?.planning)){
    const result=await runEdge({ops:prior.ops,input},o.signal,'recipe');
    if(result.state==='active'&&valid(result.answer)){
      f.plan={route:'rust',class:'recipe'};
      f.caseId=digest([name,input]);f.direct=JSON.stringify(result.answer);
      f.nodes.push({id:'recipe',deps:[],kind:'recipe',model:'rust',ms:Math.round(performance.now()-f.start),state:'completed'});
      o.journal.put(pendingKey(o),{id:f.id,key,example:{input,output:result.answer},applied:true});
      return true;
    }
  }
  if(explicit){f.blocked='尚無適用且通過確認的工具。';return true;}
  f.example={key,input};
  return false;
}

export function captureExample(o:Options,f:Flow){
  if(f.example&&f.direct&&f.caseId&&!f.blocked){
    let output;
    try{output=JSON.parse(f.direct);}catch{return;}
    if(valid(output))o.journal.put(pendingKey(o),{id:f.id,key:f.example.key,example:{input:f.example.input,output},applied:false});
  }
}

import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import type {ProviderUsageSnapshot,QuotaRoute} from '../usage/provider-usage-monitor.ts';

export type EdgeNode={receiptId?:string;id:string;kind:string;deps:string[];state:string;ms:number;model?:string;reportedModel?:string|null;bytes?:number};
export type Pace={headroom:number;resetMs?:number;pointsPerHour?:number};

export function edgeWindows(view:ProviderUsageSnapshot,maxUsed:number) {
  const windows:Partial<Record<QuotaRoute,Pace>>={};
  if(view.clockRegressed)return windows;
  for(const key of Object.keys(view.routes) as QuotaRoute[]){
    const r=view.routes[key];
    if(r.state!=='observed'||r.stale)continue;
    const open=r.windows.filter(w=>!w.disabled);
    if(!open.length||open.some(w=>w.usedPercent==null))continue;
    const rates=open.map(w=>{
      const headroom=Math.max(0,maxUsed-w.usedPercent!);
      const resetMs=w.resetsAt?Date.parse(w.resetsAt)-view.readAt:NaN;
      return resetMs>0?{headroom,resetMs,pointsPerHour:headroom/Math.max(0.25,resetMs/3600000)}:{headroom};
    });
    // Preserve the tightest observed rate, even when a shorter window is nearer its cap.
    windows[key]=rates.sort((a,b)=>(a.pointsPerHour??Infinity)-(b.pointsPerHour??Infinity)||a.headroom-b.headroom)[0]!;
  }
  return windows;
}

export function recent<T>(path:string,n:number):T[]{
  if(!existsSync(path))return [];
  const rows:T[]=[];
  for(const line of readFileSync(path,'utf8').trim().split('\n').slice(-n)) {
    try{if(line)rows.push(JSON.parse(line));}catch{/* incomplete last append */}
  }
  return rows;
}

export function policyFor(directory:string,arm:string,forced:boolean){
  if(arm==='rust'||forced)return 'serial';
  if(arm==='rsi')return 'parallel';
  const path=join(directory,'edge-workflow-policy.json');
  if(!existsSync(path))return 'parallel';
  const p=JSON.parse(readFileSync(path,'utf8'));
  if(p.version===1&&p.winner==='focused'&&(arm==='expanded'||arm==='dream')){
    const ctx=join(directory,'edge-context-policy.json');
    if(existsSync(ctx)){
      const policy=JSON.parse(readFileSync(ctx,'utf8'));
      if(policy.version===1&&policy.winner==='numbered')return 'numbered';
    }
  }
  return p.version===1&&['focused','blocks','serial'].includes(p.winner)?String(p.winner):'parallel';
}

export function retirePolicy(directory:string,policy:string,quality:number){
  const numbered=policy==='numbered';
  const file=join(directory,numbered?'edge-context-policy.json':'edge-workflow-policy.json');
  if(quality===100||!existsSync(file)||!['blocks','focused','numbered'].includes(policy))return;
  const p=JSON.parse(readFileSync(file,'utf8'));
  if(p.winner!==policy)return;
  writeFileSync(file+'.tmp',JSON.stringify({...p,winner:numbered?'focused':'parallel',retired:policy,reason:'owner-grade',quality})+'\n');
  renameSync(file+'.tmp',file);
}

type Cost={kind:string;ms:number;state:string;bytes?:number;model?:string;warm?:boolean;policy?:string};
export function priorCosts(directory:string,bytes:number,warm:boolean,engine:string){
  // Timing comes from actual nodes. No answer labels are manufactured from a parent score.
  const rows=recent<Cost>(join(directory,'edge-nodes.jsonl'),512);
  const median=(kind:string,filter:(r:Cost)=>boolean)=>{
    const times=rows.filter(r=>r.kind===kind&&r.state==='done'&&r.ms>0&&filter(r)).map(r=>r.ms).sort((a,b)=>a-b);
    return times.length?{ms:times[Math.floor(times.length/2)],n:times.length}:undefined;
  };
  const similar=(r:Cost)=>r.bytes!==undefined&&Math.max(r.bytes,bytes)<=3*Math.min(r.bytes,bytes);
  return {local:median('local',r=>r.model===engine&&r.warm===warm&&similar(r)),select:median('select',similar),
    paid:median('paid',similar)};
}

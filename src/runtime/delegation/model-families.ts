import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {createModels,getSupportedThinkingLevels} from '@earendil-works/pi-ai';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';

/**
 * Grant keys may name a model family instead of an exact model (owner 2026-12-07: let Mira find the models itself):
 *   pi   "openai-codex/<family>@latest"  or "openai-codex/<family>@latest:<effort>"
 *   agy  "gemini-<family>@latest"        or "gemini-<family>@latest-<effort>"
 *   agy  "claude-<family>@latest"        or "claude-<family>@latest-<effort>"
 * A family key becomes the newest listed version of that family ("sol" -> gpt-6.2-sol today), with every effort that
 * model offers, or the requested effort lowered to the closest one it offers. Exact keys stay as written, except that an
 * exact model missing from a catalog that was read successfully is dropped, because the vendor retired it.
 * Catalogs: OpenAI from the pi-ai package's own list (offline); agy (Gemini & hosted Claude) from `agy models`, cached
 * so a failed listing reuses the last good one. Nothing here grants a new vendor or route: only families already named
 * in a grant expand.
 */
export type ModelLists={openai:Record<string,string[]>|null;agy:string[]|null;agyClaudeKnown?:boolean};
const EFFORTS=['off','low','medium','high','xhigh','max'];
const AGY_CLAUDE_EFFORTS=['low','medium','high'];
const AGY_MODEL_ID=/^(?:gemini|claude)-[a-z0-9.-]+$/;
const REFRESH_HOURS=6;
const version=(v:string)=>v.split(/[.-]/).map(Number);
const newer=(a:string,b:string)=>{const x=version(a),y=version(b);
  for(let i=0;i<Math.max(x.length,y.length);i++)if((x[i]??0)!==(y[i]??0))return (x[i]??0)-(y[i]??0);return 0;};
const esc=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
function closest(preferred:string,offered:string[]){
  if(offered.includes(preferred))return preferred;
  return EFFORTS.slice(0,Math.max(0,EFFORTS.indexOf(preferred))).findLast(e=>offered.includes(e));
}

/** OpenAI (Codex subscription) models and their efforts. The Pi CLI that makes the call reads its model store
 * (~/.pi/agent/models-store.json, refreshed by `pi update --models`), which learns new releases before this package does;
 * its entries are added to the installed pi-ai catalog. 'off' and 'minimal' are left out, as in piWorkerModels: Pi's Codex
 * adapter omits reasoning when off. */
export function openaiCatalog(storePath:string|null=join(homedir(),'.pi','agent','models-store.json')):Record<string,string[]>{
  const efforts=(m:Parameters<typeof getSupportedThinkingLevels>[0])=>getSupportedThinkingLevels(m).filter(e=>e!=='off'&&e!=='minimal');
  const models=createModels();models.setProvider(openaiCodexProvider());
  const out:Record<string,string[]>=Object.fromEntries(models.getModels('openai-codex').map(m=>[m.id,efforts(m)]));
  try{
    const store=storePath===null?undefined:JSON.parse(readFileSync(storePath,'utf8'))?.['openai-codex']?.models;
    if(Array.isArray(store))for(const m of store)if(m&&typeof m.id==='string'&&m.provider==='openai-codex'){
      const list=efforts(m);if(list.length)out[m.id]=list;
    }
  }catch{/* no store: the package list stands */}
  return out;
}

function listAgy(executable:string,timeoutMs:number,background=false):Promise<string[]|null>{
  return new Promise(done=>{
    try{
      const child=execFile(executable,['models'],{windowsHide:true,timeout:timeoutMs,maxBuffer:1<<20},(err,stdout)=>{
        const ids=String(stdout??'').split('\n').map(l=>l.split('\t')[0]!.trim()).filter(x=>AGY_MODEL_ID.test(x));
        done(err||!ids.length?null:ids);
      });
      if(background)child.unref();
    }catch{done(null);}
  });
}
/** Last good `agy models` list. With a v2 cache, startup uses it at once and refreshes it in the background for next time;
 * without one (or with a pre-Claude v1 cache), it waits for the listing (at most timeoutMs) and falls back to any v1 cache if offline. */
export async function agyCatalog(executable:string,cacheFile:string,timeoutMs=15000,list=listAgy):Promise<{ids:string[]|null;claudeKnown?:boolean;note?:string}>{
  const readCache=()=>{
    try{
      const cached=JSON.parse(readFileSync(cacheFile,'utf8'));
      const at=typeof cached?.at==='string'?Date.parse(cached.at):NaN;
      if(!Number.isFinite(at)||at>Date.now()+60_000||!Array.isArray(cached?.ids)||!cached.ids.length||
        !cached.ids.every((id:unknown)=>typeof id==='string'&&AGY_MODEL_ID.test(id)))return;
      const ids=cached.ids as string[];
      return {v:cached.v,at,ids,hasClaude:ids.some(id=>id.startsWith('claude-'))};
    }catch{/* Missing or invalid cache. */}
  };
  const cached=readCache();
  const save=(ids:string[])=>{
    const hasClaude=ids.some(id=>id.startsWith('claude-'));
    if(!hasClaude){
      const current=readCache();
      if((cached?.v===2&&cached.hasClaude)||(current?.v===2&&current.hasClaude))return;
    }
    const tmp=`${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
    try{mkdirSync(dirname(cacheFile),{recursive:true});writeFileSync(tmp,JSON.stringify({v:2,at:new Date().toISOString(),ids,hasClaude}));renameSync(tmp,cacheFile);}
    catch{try{unlinkSync(tmp);}catch{/* optional */}}
  };
  if(cached?.ids?.length&&cached.v===2){
    // Re-list in the background at most every few hours, unref'd so a short CLI run is not held open by agy.
    if(Date.now()-cached.at>=REFRESH_HOURS*3600000)void list(executable,timeoutMs*4,true).then(ids=>{if(ids)save(ids);});
    return {ids:cached.ids,claudeKnown:cached.hasClaude};
  }
  const ids=await list(executable,timeoutMs);
  if(ids){save(ids);return {ids,claudeKnown:ids.some(id=>id.startsWith('claude-'))};}
  if(cached)return {ids:cached.ids,claudeKnown:cached.hasClaude,note:cached.hasClaude?'agy model list unavailable; using cached model list'
    :'agy model list unavailable; using cached Gemini list (Claude entries kept as written)'};
  return {ids:null,claudeKnown:false,note:'agy model list unavailable; agy family entries were not expanded'};
}

/** Expand family keys and drop retired exact keys in one grant. Values (quota pool names) carry over. Pure. */
export function expandGrantModels(kind:string,models:Record<string,string>,lists:ModelLists):{models:Record<string,string>;notes:string[]}{
  const out:Record<string,string>={},notes:string[]=[];
  const entries=Object.entries(models);
  const exact=new Set(entries.filter(([key])=>!isFamily(key)).map(([key])=>key));
  const addExpansion=(id:string,pool:string)=>{if(!exact.has(id))out[id]=pool;};
  const efforts=(key:string,preferred:string|undefined,offered:string[])=>{
    if(!preferred)return offered;
    const effort=closest(preferred,offered);
    if(effort)return [effort];
    notes.push(`${key}: no effort at or below ${preferred}; entry skipped`);
    return [];
  };
  for(const [key,pool] of [...entries.filter(([key])=>exact.has(key)),...entries.filter(([key])=>!exact.has(key))]){
    if(kind==='pi'&&key.startsWith('openai-codex/')){
      const rest=key.slice('openai-codex/'.length);
      const fam=/^([a-z]+)@latest(?::([a-z]+))?$/.exec(rest);
      if(!lists.openai){if(!fam)out[key]=pool;else notes.push(`${key}: OpenAI list unavailable; entry skipped`);continue;}
      if(fam){
        const hits=Object.keys(lists.openai).map(id=>({id,v:new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${esc(fam[1]!)}$`).exec(id)?.[1]})).filter(h=>h.v)
          .sort((a,b)=>newer(b.v!,a.v!));
        if(!hits.length){notes.push(`${key}: no "${fam[1]}" model is listed; entry skipped`);continue;}
        const id=hits[0]!.id,offered=lists.openai[id]!;
        for(const e of efforts(key,fam[2],offered))addExpansion(`openai-codex/${id}:${e}`,pool);
        continue;
      }
      const [id,effort]=rest.split(':');
      if(!lists.openai[id!]){notes.push(`${key}: model no longer listed; dropped`);continue;}
      if(effort&&!lists.openai[id!]!.includes(effort)){notes.push(`${key}: effort not offered; dropped`);continue;}
      out[key]=pool;continue;
    }
    if(kind==='agy'&&(key.startsWith('gemini-')||key.startsWith('claude-'))){
      const isClaude=key.startsWith('claude-');
      const fam=isClaude
        ?new RegExp(`^claude-(sonnet|opus)@latest(?:-(${EFFORTS.join('|')}))?$`).exec(key)
        :new RegExp(`^gemini-([a-z]+)@latest(?:-(${EFFORTS.join('|')}))?$`).exec(key);
      const allowed=isClaude?AGY_CLAUDE_EFFORTS:EFFORTS;
      if(isClaude&&!fam&&/-(?:off|minimal|xhigh|max)$/.test(key)){notes.push(`${key}: effort not offered; dropped`);continue;}
      const agyList=lists.agy&&(!isClaude||lists.agyClaudeKnown!==false)?lists.agy:null;
      if(!agyList){if(!fam)out[key]=pool;else notes.push(`${key}: agy list unavailable; entry skipped`);continue;}
      if(fam){
        const groups=new Map<string,Set<string>>();
        const re=isClaude
          ?new RegExp(`^claude-${esc(fam[1]!)}-(\\d+(?:[-.]\\d+)*)-(${allowed.join('|')})$`)
          :new RegExp(`^gemini-(\\d+(?:\\.\\d+)*)-${esc(fam[1]!)}-(${EFFORTS.join('|')})$`);
        for(const id of agyList){
          const m=re.exec(id);
          if(m){const set=groups.get(m[1]!)??new Set();set.add(m[2]!);groups.set(m[1]!,set);}
        }
        const best=[...groups.keys()].sort((a,b)=>newer(b,a))[0];
        if(!best){notes.push(`${key}: no "${fam[1]}" model is listed; entry skipped`);continue;}
        const offered=allowed.filter(e=>groups.get(best)!.has(e));
        for(const e of efforts(key,fam[2],offered))
          addExpansion(isClaude?`claude-${fam[1]}-${best}-${e}`:`gemini-${best}-${fam[1]}-${e}`,pool);
        continue;
      }
      if(!agyList.includes(key)){notes.push(`${key}: model no longer listed; dropped`);continue;}
      out[key]=pool;continue;
    }
    out[key]=pool;
  }
  return {models:out,notes};
}

type Grant={models?:Record<string,string>};
type Route={route?:unknown;grant?:Grant};
const routeKind=(route:unknown)=>typeof route!=='string'?'':route.startsWith('pi-')?'pi':route.startsWith('agy-')?'agy':'';
const isFamily=(key:string)=>key.includes('@latest');

/** Applied to a freshly parsed host file before validation: the agy worker grant and every pi-/agy- route grant are
 * expanded in place. A route left with no model is removed (and said so) instead of stopping Mira; the worker grant
 * keeps its exact entries if nothing else is left. Returns plain-language notes for the service log. */
export async function expandHostModels(config:{workerGrant?:Grant;agentRoutes?:Route[]},
  {agyExecutable,agyCacheFile,lists}:{agyExecutable?:string;agyCacheFile:string;lists?:ModelLists}):Promise<string[]>{
  const routes=Array.isArray(config.agentRoutes)?config.agentRoutes:[];
  const grants=[...(config.workerGrant?.models?[{kind:'agy',name:'workerGrant',grant:config.workerGrant,route:undefined as Route|undefined}]:[]),
    ...routes.filter(r=>r?.grant?.models&&routeKind(r.route)).map(r=>({kind:routeKind(r.route),name:String(r.route),grant:r.grant!,route:r as Route|undefined}))];
  const notes:string[]=[];
  let found=lists;
  if(!found){
    found={openai:null,agy:null};
    if(grants.some(g=>g.kind==='pi'&&Object.keys(g.grant.models!).some(k=>k.startsWith('openai-codex/')))){
      try{found.openai=openaiCatalog();}catch(error){notes.push(`OpenAI model list unavailable (${(error as Error).message}); OpenAI entries kept as written`);}
    }
    if(grants.some(g=>g.kind==='agy')&&agyExecutable){
      const agy=await agyCatalog(agyExecutable,agyCacheFile);found.agy=agy.ids;found.agyClaudeKnown=agy.claudeKnown;if(agy.note)notes.push(agy.note);
    }
  }
  const removed=new Set<Route>();
  for(const g of grants){
    const before=g.grant.models!;
    const {models,notes:n}=expandGrantModels(g.kind,before,found);
    notes.push(...n.map(x=>`${g.name}: ${x}`));
    if(Object.keys(models).length){g.grant.models=models;continue;}
    if(g.route){removed.add(g.route);notes.push(`${g.name}: no listed model left; route turned off until the grant is updated`);continue;}
    const exact=Object.fromEntries(Object.entries(before).filter(([k])=>!isFamily(k)));
    if(Object.keys(exact).length){g.grant.models=exact;notes.push(`${g.name}: no listed model left; exact entries kept as written`);}
  }
  // Removing every route would also refuse the review policy; keep them as written instead and let the calls report.
  if(removed.size&&removed.size<routes.length)config.agentRoutes=routes.filter(r=>!removed.has(r));
  else if(removed.size)notes.push('every agent route lost its models; routes kept as written');
  return notes;
}

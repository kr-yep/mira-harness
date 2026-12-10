import {existsSync,realpathSync,readFileSync,writeFileSync,renameSync,copyFileSync} from 'node:fs';
import {dirname,isAbsolute,resolve,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {readHostJson,loadMainHost,openRouterLimitMicros} from '../src/runtime/host/main-host.mjs';
import {openaiCatalog,agyCatalog} from '../src/runtime/delegation/model-families.ts';
import {openrouterModels,openrouterToolModels} from '../src/runtime/providers/openrouter-main.ts';

/** The fields that make up a Main route; everything else is shared by all routes. */
// thinking and mainModel belong to the Main too: an agy or Claude Main requires thinking to equal its CLI effort (found 2026-12-07).
const MAIN_KEYS=['grant','localMain','claudeCliMain','agyCliMain','thinking','mainModel'];
/** Candidates written on 2026-11-26 had no memory section, so switching dropped Mira's memory (found 2026-12-02).
 * Before a switch the target takes every shared setting from the running config and keeps only its own Main fields.
 * The previous target file is kept next to it. Returns whether the target changed. */
export function syncCandidate(fromPath,toPath,now=Date.now){
  const from=JSON.parse(readFileSync(fromPath,'utf8')),to=JSON.parse(readFileSync(toPath,'utf8'));
  const next={};
  for(const [key,value] of Object.entries(from))if(!MAIN_KEYS.includes(key))next[key]=value;
  for(const key of MAIN_KEYS)if(to[key]!==undefined)next[key]=to[key];
  if(isDeepStrictEqual(next,to))return false;
  copyFileSync(toPath,toPath+'.before-sync-'+now());
  const temp=toPath+'.tmp-'+process.pid;writeFileSync(temp,JSON.stringify(next,null,1));renameSync(temp,toPath);
  return true;
}

/** Operator-owned Main selector (owner 2026-11-18). A route is selectable only through an owner-approved candidate
 * host configuration listed in the launcher profile; this module never edits grants, budgets or credentials itself.
 * Switching only repoints the launcher profile at the candidate configuration: both name the same state folder and conversation, and nothing stored is rewritten. */
export const MAIN_ROUTES=Object.freeze({
  local:{provider:'local-openai',label:'本機模型'},
  openai:{provider:'openai-codex',label:'OpenAI'},
  claude:{provider:'claude-cli',label:'Claude'},
  agy:{provider:'agy-cli',label:'Gemini'},
  // Paid per call under the owner's monthly cap (owner 2026-12-07: 「現在接」).
  openrouter:{provider:'openrouter',label:'OpenRouter（付費）'}});
const MAX_USED_PERCENT=80;
// The same ceiling as the runtime gate: the owner sets the reserve with quotaReservePercent (default 20).
const ceilingOf=config=>100-(config?.quotaReservePercent??20);

export function readMainRoutes(profile){
  const routes=profile.mainRoutes;if(routes===undefined)return {};
  if(!routes||typeof routes!=='object'||Array.isArray(routes))throw Error('invalid-main-routes');
  for(const [id,entry] of Object.entries(routes)){
    if(!Object.hasOwn(MAIN_ROUTES,id)||!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).some(key=>key!=='config')||
      typeof entry.config!=='string'||!isAbsolute(entry.config))throw Error('invalid-main-routes');
  }
  return routes;
}
function requireSameConfigDirectory(from,target){
  if(realpathSync(dirname(from))!==realpathSync(dirname(target)))throw Error('候選設定必須與目前設定在同一資料夾。');
}
export function syncAllCandidates(fromPath,profile,now=Date.now){
  const from=resolve(fromPath),synced=[],unchanged=[],missing=[];
  for(const [id,entry] of Object.entries(readMainRoutes(profile))){
    const target=resolve(entry.config);
    if(target===from)continue;
    if(!existsSync(target)){missing.push(id);continue;}
    requireSameConfigDirectory(from,target);
    (syncCandidate(from,target,now)?synced:unchanged).push(id);
  }
  return {synced,unchanged,missing};
}
const providerOf=async path=>{const config=await readHostJson(path);return {config,provider:config.grant?.provider};};
/** "Available" must mean "will start": load the candidate with the real host loader (start-time invariants included) without touching state. */
async function defaultValidate(path){
  const host=await loadMainHost(path);
  try{return {provider:host.options.grant.provider};}finally{await host.options.providerUsage?.close?.();}
}

/** Which model and effort the owner can pick for a Main route (owner 2026-12-07: 「讓人家自己選…做在可選擇的視窗」).
 * Newest listed version of each family: Gemini from `agy models` (Main config's own agy, cached in the state folder),
 * OpenAI from the pi-ai catalog Mira itself loads (a model only Pi's store knows could not start as Main). Claude and the
 * local model keep the model their candidate names. */
const FAMILY_NOTES={hydrogen:'快，日常工作',neon:'較深入，速度中等',carbon:'最深入，最慢',sol:'寫程式、除錯',astra:'推理最強，最耗額度',terra:'一般用途',luna:'輕量'};
const EFFORT_ORDER=['low','medium','high','xhigh','max'];
const versionCmp=(a,b)=>{const x=a.split('.').map(Number),y=b.split('.').map(Number);
  for(let i=0;i<Math.max(x.length,y.length);i++)if((x[i]??0)!==(y[i]??0))return (x[i]??0)-(y[i]??0);return 0;};
function newestPerFamily(entries){
  const best=new Map();
  for(const e of entries){const old=best.get(e.family);if(!old||versionCmp(e.version,old.version)>0)best.set(e.family,e);}
  return [...best.values()].sort((a,b)=>Object.keys(FAMILY_NOTES).indexOf(a.family)-Object.keys(FAMILY_NOTES).indexOf(b.family));
}
const title=family=>family[0].toUpperCase()+family.slice(1);
export async function mainModelChoices(routeId,config,{lists}={}){
  if(routeId==='agy'){
    const executable=config.agyCliMain?.executable??config.workerGrant?.executable;
    const ids=lists?.agy??(executable&&config.directory?(await agyCatalog(executable,join(config.directory,'agy-models.json'))).ids:null)??[];
    const groups=new Map();
    for(const id of ids){const m=/^gemini-(\d+(?:\.\d+)*)-([a-z]+)-(low|medium|high|xhigh)$/.exec(id);if(!m)continue;
      const base=`gemini-${m[1]}-${m[2]}`;const g=groups.get(base)??{model:base,family:m[2],version:m[1],efforts:new Set()};g.efforts.add(m[3]);groups.set(base,g);}
    return newestPerFamily([...groups.values()]).map(g=>({model:g.model,label:`${title(g.family)} ${g.version}`,note:FAMILY_NOTES[g.family]??'',
      efforts:EFFORT_ORDER.filter(e=>g.efforts.has(e))}));
  }
  if(routeId==='openai'){
    const catalog=lists?.openai??openaiCatalog(null);
    const entries=Object.entries(catalog).flatMap(([id,efforts])=>{const m=/^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(id);
      return m?[{model:id,family:m[2],version:m[1],efforts:EFFORT_ORDER.filter(e=>efforts.includes(e))}]:[];});
    return newestPerFamily(entries).map(e=>({model:e.model,label:`${title(e.family)} ${e.version}`,note:FAMILY_NOTES[e.family]??'',efforts:e.efforts}));
  }
  if(routeId==='openrouter'){
    // Every chat model Pi knows on OpenRouter whose endpoint takes tools; grouped by vendor, with its price.
    const tools=lists&&'openrouterTools' in lists?lists.openrouterTools:config.directory?await openrouterToolModels(join(config.directory,'openrouter-models.json')):null;
    const models=lists?.openrouter??openrouterModels();
    return models.filter(m=>!tools||tools.has(m.id)).map(m=>({model:m.id,group:vendorOf(m.id),label:String(m.name??m.id).replace(/^[^:]*:\s*/,''),
      note:priceNote(m.cost),efforts:routerEfforts(m)})).sort((a,b)=>a.group.localeCompare(b.group)||a.label.localeCompare(b.label));
  }
  return [];
}
const vendorOf=id=>{const v=id.replace(/^~/,'').split('/')[0]??id;return v[0].toUpperCase()+v.slice(1);};
const usd=n=>n>=1?String(Number(n.toFixed(2))):String(Number(n.toPrecision(2)));
function priceNote(cost){
  if(!cost)return '';
  if(!cost.input&&!cost.output)return '免費';
  return '每百萬 token：輸入 '+usd(cost.input)+'、輸出 '+usd(cost.output)+' 美元';
}
function routerEfforts(model){
  if(!model.reasoning)return ['off'];
  const map=model.thinkingLevelMap;
  const offered=map?EFFORT_ORDER.filter(e=>map[e]!==null&&map[e]!==undefined):['low','medium','high'];
  return offered.length?offered:['medium'];
}
/** The model a Main config runs now, in the choices' terms (agy ids carry the effort). */
export function currentMainModel(routeId,config){
  const model=config.mainModel??config.grant?.model??null;
  if(routeId==='agy'&&typeof model==='string')return {model:model.replace(/-(low|medium|high|xhigh)$/,''),effort:config.agyCliMain?.effort??config.thinking};
  return {model,effort:config.thinking};
}
/** Writes a picked model and effort into a Main config, keeping the fields the host loader requires to agree. */
export function applyMainModel(config,routeId,{model,effort}){
  if(routeId==='agy'){
    const id=`${model}-${effort}`;
    config.grant={...config.grant,model:id};config.agyCliMain={...config.agyCliMain,model:id,effort};config.thinking=effort;
    if(config.mainModel!==undefined)config.mainModel=id;
  }else if(routeId==='openai'||routeId==='openrouter'){
    config.grant={...config.grant,model};config.thinking=effort;if(config.mainModel!==undefined)config.mainModel=model;
  }else throw Error('這個主模型不能選型號。');
  return config;
}
async function checkChoice(routeId,config,choice,lists){
  const offered=(await mainModelChoices(routeId,config,{lists})).find(c=>c.model===choice.model);
  if(!offered)throw Error('這個型號不在目前的清單裡：'+choice.model);
  if(!offered.efforts.includes(choice.effort))throw Error(`${offered.label} 沒有「${choice.effort}」這個思考強度。`);
}
function writeJson(path,value){const temp=path+'.tmp-'+process.pid;writeFileSync(temp,JSON.stringify(value,null,1));renameSync(temp,path);}

/** Observation only: reads no model. Each reader returns the windows of its own account route or throws. */
export async function mainRouteStatus(profile,{observe=defaultObserve,modelService,validate=defaultValidate}={}){
  const routes=readMainRoutes(profile),current=(await providerOf(profile.config)).provider;
  const rows=[];
  for(const [id,meta] of Object.entries(MAIN_ROUTES)){
    const entry=routes[id];
    if(meta.provider===current){rows.push({id,label:meta.label,state:'current',reason:'目前使用中。'});continue;}
    if(!entry){rows.push({id,label:meta.label,state:'unconfigured',reason:'設定檔沒有這條路線的已核准候選設定。'});continue;}
    if(!existsSync(entry.config)){rows.push({id,label:meta.label,state:'unavailable',reason:'已核准的候選設定檔不存在。'});continue;}
    let target;try{target=await providerOf(entry.config);}catch(error){rows.push({id,label:meta.label,state:'unavailable',reason:'候選設定無法載入：'+error.message});continue;}
    if(target.provider!==meta.provider){rows.push({id,label:meta.label,state:'unavailable',reason:'候選設定的供應商與路線不符。'});continue;}
    if(target.provider===current){rows.push({id,label:meta.label,state:'current',reason:'目前使用中。'});continue;}
    try{await validate(entry.config);}catch(error){rows.push({id,label:meta.label,state:'unavailable',reason:'候選設定無法啟動：'+error.message});continue;}
    try{
      const gate=await observe(id,target.config,{modelService});
      rows.push({id,label:meta.label,state:gate.ok?'available':'blocked',reason:gate.reason,...(gate.windows?{windows:gate.windows}:{})});
    }catch(error){rows.push({id,label:meta.label,state:'blocked',reason:'無法確認：'+error.message});}
  }
  return rows;
}
async function defaultObserve(id,config,{modelService}){
  if(id==='local'){
    // Starting the host with Qwen as Main starts Qwen too (switchHost), so a stopped Qwen is no reason to refuse (2026-12-02).
    const state=await modelService?.();
    return {ok:true,reason:state?.state==='running'?'本機模型已經開著。':'切換時會叫醒本機模型，大約十幾秒。'};
  }
  const usage=await import('../src/usage/provider-usage.mjs');
  if(id==='openrouter'){
    const {readPiOpenRouterCredential}=await import('../src/runtime/providers/pi-openrouter-auth.ts');
    const o=await usage.readOpenRouterUsage({authorize:signal=>readPiOpenRouterCredential(config.piCli,signal)});
    if(o.state!=='observed')return {ok:false,reason:'讀不到 OpenRouter 金鑰，可能沒登入，先不切。'};
    const left=o.credits?.keyLimitRemainingUsd,cap=openRouterLimitMicros(config)/1_000_000;
    if(typeof left==='number'&&left<0.05)return {ok:false,reason:'OpenRouter 金鑰的額度用完了。'};
    return {ok:true,reason:'付費：每次呼叫照用量收費，Mira 每月最多花 '+cap+' 美元'+(typeof left==='number'?'；金鑰還剩 '+usd(left)+' 美元':'')+'。'};
  }
  // The runtime observes Antigravity quota through the host's agy worker configuration, so observe through the same executable.
  if(id==='agy')return judge(await usage.readAgyUsage({executable:config.workerGrant?.executable,cwd:config.workerGrant?.cwd}),ceilingOf(config));
  const observation=id==='claude'
    ?await usage.readClaudeCliUsage({executable:config.claudeCliMain?.executable,prefixArgs:[]})
    :await usage.readPiOpenAIUsage({piCli:config.piCli,codexUsageCli:config.codexUsageCli});
  return judge(observation,ceilingOf(config));
}
/** Same rule as the runtime reserve gate: every window below the ceiling, none unknown. */
export function judge(observation,maxUsedPercent=MAX_USED_PERCENT){
  if(!observation||observation.state!=='observed')return {ok:false,reason:'現在讀不到這家的額度，可能沒登入，先不切。'};
  const windows=(observation.windows??[]).filter(w=>!w.disabled).map(w=>({id:w.id,label:w.label,usedPercent:w.usedPercent}));
  if(!windows.length)return {ok:false,reason:'這家沒有回報額度，先不切。'};
  const bad=windows.find(w=>!Number.isFinite(w.usedPercent)||w.usedPercent>=maxUsedPercent);
  const name=w=>({five_hour:'5 小時',seven_day:'每週',primary:'5 小時',secondary:'每週'})[w.id]??w.label??w.id;
  return bad?{ok:false,reason:Number.isFinite(bad.usedPercent)?`${name(bad)}額度已用 ${Math.round(bad.usedPercent)}%，碰到保留給你的 ${100-maxUsedPercent}%。`:`${name(bad)}額度讀不到，先不切。`,windows}
    :{ok:true,reason:'額度還夠。',windows};
}

/** Stops the host (only after the caller's confirmation), applies the approved transition, repoints the launcher profile.
 * No retry: any refusal leaves the host stopped or unchanged and says why. */
export async function switchMainRoute(profilePath,profile,routeId,{manage,hostArgs,confirmStop=async()=>false,observe=defaultObserve,modelService,
  validate=defaultValidate,now=Date.now,choice,lists}={}){
  if(choice&&MAIN_ROUTES[routeId]&&(await providerOf(profile.config)).provider===MAIN_ROUTES[routeId].provider)
    return retuneMain(profile,routeId,choice,{manage,hostArgs,confirmStop,validate,now,lists});
  const routes=readMainRoutes(profile),entry=routes[routeId];
  if(!entry)throw Error('這條路線沒有已核准的候選設定。');
  // A picked model is written into the candidate first (kept next to it) and put back if the switch is refused.
  let candidateBackup;
  if(choice){
    const candidate=JSON.parse(readFileSync(entry.config,'utf8'));
    await checkChoice(routeId,candidate,choice,lists);
    candidateBackup=entry.config+'.before-model-'+now();copyFileSync(entry.config,candidateBackup);
    writeJson(entry.config,applyMainModel(candidate,routeId,choice));
  }
  try{return {...await switchCandidate(profilePath,profile,routeId,entry,{manage,hostArgs,confirmStop,observe,modelService,validate,now}),
    ...(candidateBackup?{restore:[{from:candidateBackup,to:entry.config}]}:{})};}
  catch(error){if(candidateBackup)copyFileSync(candidateBackup,entry.config);throw error;}
}
/** Same Main, another model or effort: stop the host, rewrite the running config (kept next to it), check it starts. */
async function retuneMain(profile,routeId,choice,{manage,hostArgs,confirmStop,validate,now,lists}){
  const path=resolve(profile.config),config=JSON.parse(readFileSync(path,'utf8'));
  await checkChoice(routeId,config,choice,lists);
  const was=currentMainModel(routeId,config);
  if(was.model===choice.model&&was.effort===choice.effort)throw Error('目前已經是這個型號和思考強度。');
  const status=await manage('status',hostArgs);
  if(status.state==='running'){
    if(!await confirmStop(status))throw Error('已取消；沒有停止主機也沒有切換。');
    const stopped=await manage('stop',hostArgs);
    if(!['stopped','offline'].includes(stopped.state)||stopped.replacementRunning)throw Error('尚未確認主機停止，沒有切換。');
  }else if(!['offline','stopped'].includes(status.state))throw Error('主機仍在轉換狀態；請先查看狀態，沒有切換。');
  const backup=path+'.before-model-'+now();copyFileSync(path,backup);
  writeJson(path,applyMainModel(config,routeId,choice));
  try{await validate(path);}catch(error){copyFileSync(backup,path);throw Error('不能切換：新的設定無法啟動：'+error.message);}
  return {route:routeId,retuned:choice,restore:[{from:backup,to:path}],hostState:'stopped',note:'主機已停止；啟動後即使用新的型號。'};
}
async function switchCandidate(profilePath,profile,routeId,entry,{manage,hostArgs,confirmStop,observe,modelService,validate,now}){
  const routes=readMainRoutes(profile);
  requireSameConfigDirectory(resolve(profile.config),resolve(entry.config));
  const current=await providerOf(profile.config),target=await providerOf(entry.config);
  if(target.provider!==MAIN_ROUTES[routeId].provider)throw Error('候選設定的供應商與路線不符。');
  if(target.provider===current.provider)throw Error('目前已是這條路線。');
  syncCandidate(resolve(profile.config),resolve(entry.config),now);
  try{await validate(entry.config);}catch(error){throw Error('不能切換：候選設定無法啟動：'+error.message);}
  const gate=await observe(routeId,target.config,{modelService});
  if(!gate.ok)throw Error('不能切換：'+gate.reason);
  const status=await manage('status',hostArgs);
  if(status.state==='running'){
    if(!await confirmStop(status))throw Error('已取消；沒有停止主機也沒有切換。');
    const stopped=await manage('stop',hostArgs);
    if(!['stopped','offline'].includes(stopped.state)||stopped.replacementRunning)throw Error('尚未確認主機停止，沒有切換。');
  }else if(!['offline','stopped'].includes(status.state))throw Error('主機仍在轉換狀態；請先查看狀態，沒有切換。');
  if(current.config.directory!==target.config.directory||current.config.workId!==target.config.workId)throw Error('候選設定必須使用同一個狀態資料夾與工作編號。');
  const receipt={state:'repointed'};
  // Repoint the operator profile atomically; the previous profile is kept next to it.
  const backup=profilePath+'.before-main-'+now();
  try{
    copyFileSync(profilePath,backup);
    const next={...JSON.parse(readFileSync(profilePath,'utf8')),config:entry.config},temp=profilePath+'.tmp-'+process.pid;
    writeFileSync(temp,JSON.stringify(next,null,2));renameSync(temp,profilePath);
  }catch(error){
    throw Error('啟動設定檔沒有更新（'+error.message+'）。主機維持停止；請修正檔案權限後重新執行同一個切換指令。');
  }
  return {route:routeId,from:current.provider,to:target.provider,receipt,profileBackup:backup,hostState:'stopped',note:'主機已停止；用 1 或 2 啟動後即使用新的 Main。'};
}

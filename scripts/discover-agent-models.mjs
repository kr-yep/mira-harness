#!/usr/bin/env node
// Read-only native catalogs and independent login observations. No model inference or grant changes.
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {claudeAdvisorConnection} from './claude-advisor-transport.mjs';
import {nativeModelCatalog,parseAgyModels} from './native-model-catalog.mjs';

const PRIVATE_CONTEXT_PROVIDERS=['openai-codex','anthropic'];
const valid=id=>typeof id==='string'&&/^[a-z][a-z0-9.\-]{0,100}$/.test(id);
const efforts=['off','minimal','low','medium','high','xhigh','max'];
const run=(cmd,argv)=>{const r=spawnSync(cmd,argv,{encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024,windowsHide:true});
 return {ok:r.status===0,stdout:r.stdout??''};};
/** Model-map proposal for an explicitly authorized initial configuration, never a grant mutation.
 * Claude stays native; Codex uses the existing Pi execution adapter. Quota is evaluated at selection/send time. */
export function delegateModelOptions(discovery,{requireAll=false}={}){
 if(requireAll&&['codex','claude','agy'].some(p=>discovery.coverage?.[p]!==true))throw Error('delegate-catalog-incomplete');
 const configured=discovery.configuredRouteModels??discovery.routes;
 const expand=(route,provider,accept)=>Object.fromEntries((configured[route]??[]).filter(accept).flatMap(id=>{
  const levels=discovery.routeEfforts[route]?.[id]??[];
  return (levels.length?levels.map(e=>id+':'+e):[id]).map(key=>[key,provider]);
 }));
 const options={agy:Object.fromEntries((configured.agy??[]).map(id=>[id,'gemini'])),
  'pi-agent':expand('pi-agent','openai',id=>id.startsWith('openai-codex/')),
  'claude-agent':expand('claude-agent','anthropic',()=>true)};
 if(requireAll&&Object.values(options).some(models=>!Object.keys(models).length))throw Error('delegate-catalog-no-compatible-models');
 return options;
}
export async function discoverAgentModels({piCli,claude,codex,agy,apply},{execute=run,
 nativeReadiness=executable=>claudeAdvisorConnection(executable).readiness(),readNativeModels=nativeModelCatalog}={}){
 if(apply!==undefined)throw Error('discovery-is-read-only-use-explicit-host-configuration');
 if(!piCli)throw Error('pi-cli-required');
 const pi=argv=>execute(process.execPath,[resolve(piCli),...argv]);
 const listed=await pi(['--list-models']);if(!listed.ok)throw Error('pi-list-models-failed');
 const catalog=listed.stdout.split(/\r?\n/).map(line=>line.trim().split(/\s+/)).filter(c=>c.length>=2&&PRIVATE_CONTEXT_PROVIDERS.includes(c[0])&&valid(c[1]))
  .map(([provider,model])=>({provider,model}));
 const ready={};
 for(const provider of PRIVATE_CONTEXT_PROVIDERS){const r=await pi(['auth','check','--provider',provider,'--json','--no-refresh']);
  let status='unknown';try{if(r.ok&&JSON.parse(r.stdout).status==='ready')status='ready';}catch{}ready[provider]=status;}
 const native=async(kind,executable)=>{
  if(!executable)return {configured:false,state:'unconfigured',models:[]};
  try{return {configured:true,...await readNativeModels(kind,resolve(executable))};}
  catch{return {configured:true,state:'unavailable',models:[],reason:'native-catalog-unavailable'};}
 };
 const [codexCli,claudeCatalog]=await Promise.all([native('codex',codex),native('claude',claude)]);
 const codexIds=new Set(codexCli.models.map(m=>m.model??m.id).filter(valid));
 const piAgent=catalog.filter(m=>ready[m.provider]==='ready'&&!/fable/i.test(m.model)&&
  (m.provider!=='openai-codex'||!codex||codexIds.has(m.model))).map(m=>m.provider+'/'+m.model);
 let nativeReady=false;if(claude)try{nativeReady=(await nativeReadiness(resolve(claude))).ready===true;}catch{}
 const exactAnthropic=new Set(catalog.filter(m=>m.provider==='anthropic').map(m=>m.model));
 const normalizedClaude=[],unresolvedAliases=[];
 for(const row of claudeCatalog.models){
  let id=typeof row.value==='string'&&row.value.startsWith('claude-')&&valid(row.value)?row.value:null;
  if(!id){const label=/\b(Opus|Sonnet|Haiku|Fable)\s+(\d+(?:\.\d+)+)\b/i.exec([row.displayName,row.description].filter(v=>typeof v==='string').join(' '));
   const candidate=label?'claude-'+label[1].toLowerCase()+'-'+label[2].replaceAll('.','-'):null;
   // An alias is not pinned from a guessed ID: require the exact provider catalog entry as independent corroboration.
   if(candidate&&exactAnthropic.has(candidate))id=candidate;
  }
  if(!id){unresolvedAliases.push(row.value);continue;}
  if(normalizedClaude.some(m=>m.id===id))continue;
  normalizedClaude.push({id,sourceValue:row.value,efforts:Array.isArray(row.supportedEffortLevels)?row.supportedEffortLevels.filter(e=>efforts.includes(e)):[],
   policyAllowed:!/fable/i.test(id)||id==='claude-fable-5-2'});
 }
 const claudeCli={...claudeCatalog,loginReady:nativeReady,authType:nativeReady?'claude.ai':'unavailable',normalizedModels:normalizedClaude,unresolvedAliases};
 let agyCli={configured:!!agy,state:agy?'unavailable':'unconfigured',models:[]};
 if(agy)try{const listed=await execute(resolve(agy),['models']);if(!listed.ok)throw Error();
  agyCli={configured:true,state:'observed',source:'native-agy-models',models:parseAgyModels(listed.stdout)};
 }catch{agyCli.reason='agy-catalog-unavailable';}
 const agyModels=agyCli.models.filter(m=>m.provider==='google').map(m=>m.id);
 const claudeAgent=nativeReady?normalizedClaude.filter(m=>m.policyAllowed).map(m=>m.id):[];
 const codexEfforts=Object.fromEntries(codexCli.models.filter(m=>valid(m.model??m.id)).map(m=>[m.model??m.id,
  (m.supportedReasoningEfforts??[]).map(r=>r.reasoningEffort).filter(e=>efforts.includes(e))]));
 const result={schema:'mira-agent-model-discovery-3',observedAt:new Date().toISOString(),providers:ready,
  catalogs:{codex:codexCli,claude:claudeCli,agy:agyCli},claudeCli,
  coverage:{codex:!!codex&&codexCli.state==='observed',claude:!!claude&&claudeCatalog.state==='observed',agy:!!agy&&agyCli.state==='observed'},
  evidence:'native-catalogs-and-route-login-only',modelAvailability:'unverified',quota:'not-queried',grantChanges:false,inferenceCalls:0,
  routeEfforts:{'pi-agent':Object.fromEntries(Object.entries(codexEfforts).map(([id,value])=>['openai-codex/'+id,value])),
   'claude-agent':Object.fromEntries(normalizedClaude.filter(m=>m.policyAllowed).map(m=>[m.id,m.efforts]))},
  excluded:{fable:normalizedClaude.filter(m=>!m.policyAllowed).map(m=>m.id),agyNonGoogle:agyCli.models.filter(m=>m.provider!=='google').map(m=>m.id),
   unsupportedEfforts:'Runtime adapters do not advertise unsupported or recursively delegating effort levels; catalogs retain the original metadata.'},
  configuredRouteModels:{agy:agyModels,'pi-agent':catalog.filter(m=>m.provider==='openai-codex'&&codexIds.has(m.model)).map(m=>m.provider+'/'+m.model),
   'claude-agent':normalizedClaude.filter(m=>m.policyAllowed).map(m=>m.id)},
  routes:{agy:agyModels,'pi-agent':piAgent,'pi-review':piAgent,'claude-agent':claudeAgent,'claude-review':claudeAgent}};
 return {...result,workerModelOptions:delegateModelOptions(result)};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),flag=name=>{const i=args.indexOf(name);return i>=0?args[i+1]:undefined;};
 try{const result=await discoverAgentModels({piCli:flag('--pi-cli')??process.env.MIRA_PI_CLI,
  claude:flag('--claude')??process.env.MIRA_CLAUDE_CLI,codex:flag('--codex')??process.env.MIRA_CODEX_CLI,
  agy:flag('--agy')??process.env.MIRA_AGY_CLI,apply:args.includes('--apply')?true:undefined});
  delegateModelOptions(result,{requireAll:args.includes('--require-all')});console.log(JSON.stringify(result,null,2));}
 catch(error){console.error(error.message);process.exitCode=2;}
}

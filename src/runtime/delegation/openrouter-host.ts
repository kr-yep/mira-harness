import {readPiOpenRouterCredential} from '../providers/pi-openrouter-auth.ts';
import type {OpenRouterGrant,OpenRouterWorkerOptions} from './openrouter-worker.ts';
import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {assertMemoryLocation} from '../context/context-memory.ts';
import type {OpenRouterAvailability} from './openrouter-worker.ts';

export type OpenRouterHostConfig={grant:OpenRouterGrant;availabilityFile?:string;billing:
  {creditsOnly:true;evidence:string}|{mode:'zero-priced-only';evidence:string}};

/** Host-owned control data only. Loading never logs in, opens a month, buys credits or infers.
 * The evidence documents an inspected account billing configuration, not a model assertion.
 * Packet policy is deliberately supplied by the host; a config boolean cannot approve arbitrary context. */
export function createOpenRouterHostWorker(config:OpenRouterHostConfig,o:{piCli:string;
  approvePacket:OpenRouterWorkerOptions['approvePacket'];
  credentialReader?:(piCli:string,signal?:AbortSignal)=>Promise<string>;
  fetchImpl?:typeof fetch;now?:()=>number;prepare?:OpenRouterWorkerOptions['prepare'];
  workspaceRoots?:string[];
}):{grant:OpenRouterGrant;options:Omit<OpenRouterWorkerOptions,'budget'|'quota'>}{
  if(!config||!config.grant||!config.billing||
    !('creditsOnly' in config.billing&&config.billing.creditsOnly===true||'mode' in config.billing&&config.billing.mode==='zero-priced-only')||
    typeof config.billing.evidence!=='string'||!config.billing.evidence.trim()||config.billing.evidence.length>200||
    /[\u0000-\u001f\u007f]/.test(config.billing.evidence)||typeof o.piCli!=='string'||!o.piCli.trim()||
    typeof o.approvePacket!=='function')throw Error('invalid-openrouter-host-config');
  const grant=structuredClone(config.grant);
  const creditsOnly='creditsOnly' in config.billing&&config.billing.creditsOnly===true;
  if(!creditsOnly&&(!grant.routes||!Object.values(grant.routes).length||
    Object.values(grant.routes).some(route=>!route.modelId.endsWith(':free')||route.maxRequestMicros!==0)))
    throw Error('zero-priced-host-requires-free-routes');
  const reader=o.credentialReader??readPiOpenRouterCredential;
  const availabilityFile=config.availabilityFile;
  if(availabilityFile!==undefined){
    if(typeof availabilityFile!=='string'||!isAbsolute(availabilityFile))throw Error('invalid-openrouter-availability-path');
    assertMemoryLocation(availabilityFile);for(const root of o.workspaceRoots??[])assertMemoryLocation(availabilityFile,root);
  }
  return {grant,options:{approvePacket:o.approvePacket,fetchImpl:o.fetchImpl,now:o.now,prepare:o.prepare,
    ...(availabilityFile?{availability:()=>readOpenRouterAvailability(availabilityFile,o.workspaceRoots??[],o.now??Date.now)}:{}),
    async authorize(signal){
      signal.throwIfAborted();const apiKey=await reader(o.piCli,signal);signal.throwIfAborted();
      if(typeof apiKey!=='string'||!apiKey.trim()||/[\r\n]/.test(apiKey))throw Error('pi-openrouter-credential-unavailable');
      return {apiKey,creditsOnly};
    }}};
}

const availabilityReasons=new Set(['account-data-policy','billing-unverified','provider-unavailable','owner-policy-blocked',
  'availability-unverified','host-verified','account-policy-verified','billing-verified','provider-available']);
/** The host observation is data, not authority to change routes, billing or privacy settings. */
export function readOpenRouterAvailability(path:string,workspaceRoots:string[]=[],now:()=>number=Date.now):OpenRouterAvailability{
  const unknown:OpenRouterAvailability={state:'blocked',reason:'availability-unverified',evidence:'host-observation-unavailable',observedAt:0};
  try{
    assertMemoryLocation(path);for(const root of workspaceRoots)assertMemoryLocation(path,root);
    const stat=lstatSync(path),canonical=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>16384||canonical(realpathSync(path))!==canonical(resolve(path)))return unknown;
    const value=JSON.parse(readFileSync(path,'utf8'));
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['state','reason','evidence','observedAt'].includes(key))||
      !['blocked','available'].includes(value.state)||!availabilityReasons.has(value.reason)||
      typeof value.evidence!=='string'||!value.evidence.trim()||value.evidence.length>200||/[\u0000-\u001f\u007f]/.test(value.evidence)||
      !Number.isSafeInteger(value.observedAt)||value.observedAt<0||value.observedAt>now())return unknown;
    // Time alone never promotes a blocked observation; only a later explicit host write does.
    return {state:value.state,reason:value.reason,evidence:value.evidence,observedAt:value.observedAt};
  }catch{return unknown;}
}

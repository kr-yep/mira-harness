import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,writeFileSync,existsSync,mkdirSync,renameSync,appendFileSync,openSync,closeSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {dirname,join,resolve,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireHostControl} from '../src/runtime/host/host-control.mjs';

const run=promisify(execFile);
const FORBIDDEN_LLAMA_FLAGS=new Set(['--host','-h','--port','--api-key','--api-key-file','--webui','--model','-m','--alias','-a']);
const psQuote=value=>"'"+String(value).replaceAll("'","''")+"'";
const canonicalPath=path=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path);

/** The refusal that means another launcher runs a verified local server (the idle host matches it exactly). */
export const OTHER_LAUNCHER='本機模型由其他啟動流程管理；未接管服務。';

const drivers=new Map();
export const LOCAL_MODEL_BACKENDS=['wsl-docker','windows-llama','external'];

export function registerLocalModelBackend(name,driver){
  if(typeof name!=='string'||!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)||typeof driver!=='function')
    throw Error('invalid-local-model-backend');
  drivers.set(name,driver);
}

export function localModelProfile(p){
  return p?.localModelService??p?.qwenService??null;
}

export function resolveBackendName(s){
  return s?.backend??'wsl-docker';
}

export function readLoopbackLocalModelConfig(p,{requireApiKeyFile=true}={}){
  const config=JSON.parse(readFileSync(p.config,'utf8')),c=config.localMain;
  if(config.grant?.provider!=='local-openai'||typeof config.grant?.model!=='string'||!config.grant.model.trim())
    throw Error('unexpected-local-model');
  let url;
  try{url=new URL(c?.baseUrl);}catch{throw Error('unexpected-local-model');}
  const path=url.pathname.replace(/\/+$/,'');
  const port=Number(url.port);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!Number.isInteger(port)||port<1||port>65535||path!=='/v1')
    throw Error('unexpected-local-model');
  if(typeof c.server?.servedModel!=='string'||!/^[a-z0-9][a-z0-9._:/-]{0,120}$/i.test(c.server.servedModel))
    throw Error('unexpected-local-model');
  const kind=typeof c.server?.kind==='string'?c.server.kind:null;
  const keyFile=c.server?.apiKeyFile;
  if(keyFile===undefined){
    if(requireApiKeyFile)throw Error('unexpected-local-model');
    return {baseUrl:`http://127.0.0.1:${port}/v1`,host:'127.0.0.1',port,servedModel:c.server.servedModel,kind,apiKeyFile:null,apiKey:null};
  }
  if(typeof keyFile!=='string'||!isAbsolute(keyFile))throw Error('unexpected-local-model');
  const apiKey=readFileSync(keyFile,'utf8').trim();
  if(!apiKey)throw Error('empty-local-model-key');
  return {baseUrl:`http://127.0.0.1:${port}/v1`,host:'127.0.0.1',port,servedModel:c.server.servedModel,kind,apiKeyFile:keyFile,apiKey};
}

export async function localModelReady(p,{requireApiKeyFile=false}={}){
  const service=localModelProfile(p);
  if(service&&resolveBackendName(service)==='wsl-docker')return (await import('./qwen-service.mjs')).qwenReady(p);
  const c=readLoopbackLocalModelConfig(p,{requireApiKeyFile});
  const headers=c.apiKey?{Authorization:'Bearer '+c.apiKey}:{};
  const r=await fetch(c.baseUrl+'/models',{headers,redirect:'error',signal:AbortSignal.timeout(5000)});
  if(r.status===401||r.status===403)throw Object.assign(Error('本機模型驗證失敗，請核對主機 API 金鑰檔。'),{permanent:true});
  if(!r.ok)throw Error('local-model-not-ready');
  const list=(await r.json()).data;
  if(!Array.isArray(list)||(!list.some(m=>m.id===c.servedModel)&&!(c.kind==='openai-compatible'&&list.length>0)))
    throw Error('local-model-not-ready');
}

export function validateWindowsLlamaArgs(args){
  if(args===undefined)return;
  if(!Array.isArray(args)||args.some(a=>typeof a!=='string'||!a.trim()))throw Error('invalid-windows-llama-args');
  for(const arg of args){
    const eq=arg.indexOf('='),flag=(eq>=0?arg.slice(0,eq):arg).trim().toLowerCase();
    if(FORBIDDEN_LLAMA_FLAGS.has(flag))throw Error('invalid-windows-llama-args');
  }
}

export function buildWindowsLlamaArgs(s,modelCfg){
  validateWindowsLlamaArgs(s.args);
  return [
    '--model',s.model,
    '--alias',modelCfg.servedModel,
    '--host','127.0.0.1',
    '--port',String(modelCfg.port),
    '--offline',
    '--no-webui',
    ...(s.mmproj?['--mmproj',s.mmproj]:[]),
    ...(s.draftModel?['-md',s.draftModel]:[]),
    ...(s.args??[]),
  ];
}

function validateWindowsLlamaProfile(s){
  if(!s||typeof s.stateFile!=='string'||!isAbsolute(s.stateFile)||
    typeof s.executable!=='string'||!isAbsolute(s.executable)||
    typeof s.model!=='string'||!isAbsolute(s.model)||
    (s.draftModel!==undefined&&(typeof s.draftModel!=='string'||!isAbsolute(s.draftModel)))||
    (s.mmproj!==undefined&&(typeof s.mmproj!=='string'||!isAbsolute(s.mmproj)))||
    (s.prewarmFiles!==undefined&&(!Array.isArray(s.prewarmFiles)||s.prewarmFiles.some(f=>typeof f!=='string'||!f.trim()||!isAbsolute(f))))||
    (s.requireFirewallBlock!==undefined&&typeof s.requireFirewallBlock!=='boolean'))
    throw Error('invalid-local-model-profile');
  validateWindowsLlamaArgs(s.args);
}

function miraLauncherExe(){
  if(process.platform!=='win32')return null;
  const exe=fileURLToPath(new URL('../target/release/Mira.exe',import.meta.url));
  return existsSync(exe)?exe:null;
}

/** Sequentially read targeted files into the OS page cache without retaining extra heap memory. */
async function defaultPrewarmFiles(files){
  const exe=miraLauncherExe();
  if(exe&&files.length){
    await run(exe,['--prewarm',...files],{windowsHide:true,timeout:120000,maxBuffer:65536});
    return;
  }
  const buf=Buffer.allocUnsafe(8*1024*1024);
  for(const file of files){
    const fh=await open(file,'r');
    try{
      let pos=0;
      while(true){
        const {bytesRead}=await fh.read(buf,0,buf.length,pos);
        if(bytesRead===0)break;
        pos+=bytesRead;
      }
    }finally{await fh.close();}
  }
}

function createReceiptStore(stateFile,now){
  const read=()=>existsSync(stateFile)?JSON.parse(readFileSync(stateFile,'utf8')):null;
  const save=value=>{
    const record={...value,at:new Date(now()).toISOString()},bytes=JSON.stringify(record,null,2)+'\n';
    appendFileSync(stateFile+'.events.jsonl',JSON.stringify(record)+'\n');
    const temp=stateFile+'.'+randomUUID()+'.tmp';
    writeFileSync(temp,bytes,{flag:'wx'});renameSync(temp,stateFile);
    return record;
  };
  return {read,save};
}

async function runPowerShell(script,{execute=run}={}){
  return execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:15000,maxBuffer:1024*1024});
}

async function nativeProcessStartTime(exe,pid){
  const {stdout}=await run(exe,['--proc-start-time',String(pid)],{windowsHide:true,timeout:5000,maxBuffer:4096});
  return String(stdout).trim();
}

async function defaultInspectProcess(pid,startedAt,deps={}){
  if(!Number.isSafeInteger(pid)||pid<=0||typeof startedAt!=='string')return false;
  try{
    const exe=!deps.execute&&miraLauncherExe();
    if(exe)return await nativeProcessStartTime(exe,pid)===startedAt;
    const out=await runPowerShell(`$p=Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString('o')`,deps);
    return String(out.stdout).trim()===startedAt;
  }catch{return false;}
}

async function defaultStopProcess(pid,startedAt,deps={}){
  if(!Number.isSafeInteger(pid)||pid<=0||typeof startedAt!=='string')return;
  const exe=!deps.execute&&miraLauncherExe();
  if(exe){
    await run(exe,['--proc-stop',String(pid),startedAt],{windowsHide:true,timeout:10000,maxBuffer:4096});
    return;
  }
  await runPowerShell(`$p=Get-Process -Id ${pid} -ErrorAction Stop; if($p.StartTime.ToUniversalTime().ToString('o') -eq ${psQuote(startedAt)}){ Stop-Process -Id ${pid} -Force -ErrorAction Stop }`,deps);
}

async function defaultCheckFirewall(executable,deps={}){
  const want=canonicalPath(executable);
  const out=await runPowerShell("Get-NetFirewallRule -Direction Outbound -Action Block -Enabled True -ErrorAction SilentlyContinue | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | ForEach-Object { $_.Program } | ConvertTo-Json -Compress",deps);
  const raw=String(out.stdout).trim();
  if(!raw)return false;
  const parsed=JSON.parse(raw);
  const items=(Array.isArray(parsed)?parsed:[parsed]).filter(v=>typeof v==='string'&&v.trim());
  return items.some(program=>{
    try{return canonicalPath(program.replace(/%([^%]+)%/g,(_,k)=>process.env[k]??''))===want;}
    catch{return false;}
  });
}

async function defaultLaunchProcess({executable,args,env,apiKeyFile,logBase}){
  mkdirSync(dirname(logBase),{recursive:true});
  const suffix=randomUUID();
  if(process.platform==='win32'){
    const launchArgs=[...args,...(apiKeyFile?['--api-key-file',apiKeyFile]:[])];
    const log=logBase+'-'+suffix+'.log';
    const payload=Buffer.from(JSON.stringify({executable,args:launchArgs,cwd:dirname(executable),log})).toString('base64');
    const broker=fileURLToPath(new URL('./windows-host-broker.ps1',import.meta.url));
    const ps=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const brokerOut=await run(ps,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',broker,'-Payload',payload],{windowsHide:true,timeout:60000,maxBuffer:65536});
    const receipt=JSON.parse(String(brokerOut.stdout));
    if(!Number.isSafeInteger(receipt?.pid)||receipt.pid<=0||receipt.independent!==true)
      throw Error('windows-llama-launch-unconfirmed');
    const exe=miraLauncherExe();
    if(exe)return {pid:receipt.pid,startedAt:await nativeProcessStartTime(exe,receipt.pid)};
    const out=await runPowerShell(`$p=Get-Process -Id ${receipt.pid} -ErrorAction Stop; @{pid=$p.Id;startedAt=$p.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`);
    const value=JSON.parse(String(out.stdout));
    if(!Number.isSafeInteger(value.pid)||value.pid<=0||typeof value.startedAt!=='string')
      throw Error('windows-llama-launch-unconfirmed');
    return value;
  }
  const outFd=openSync(logBase+'-'+suffix+'.stdout.log','a');
  const errFd=openSync(logBase+'-'+suffix+'.stderr.log','a');
  let child;
  try{
    child=spawn(executable,args,{detached:true,windowsHide:true,stdio:['ignore',outFd,errFd],env:{...process.env,...env}});
    if(!Number.isSafeInteger(child.pid)||child.pid<=0)throw Error('windows-llama-launch-unconfirmed');
    child.unref();
  }finally{
    closeSync(outFd);closeSync(errFd);
  }
  return {pid:child.pid,startedAt:new Date().toISOString()};
}

export async function manageWindowsLlama(action,p,{
  probe=localModelReady,
  acquire=acquireHostControl,
  pause=delay,
  now=Date.now,
  inspectProcess=defaultInspectProcess,
  launchProcess=defaultLaunchProcess,
  stopProcess=defaultStopProcess,
  checkFirewall=defaultCheckFirewall,
  prewarmFiles=defaultPrewarmFiles,
}={}){
  const s=localModelProfile(p);
  validateWindowsLlamaProfile(s);
  const {read,save}=createReceiptStore(s.stateFile,now);
  if(action==='status'){
    const prior=read();
    const alive=!!(prior?.pid&&prior?.startedAt&&await inspectProcess(prior.pid,prior.startedAt));
    return {state:alive?'running':prior?'exited':'absent',backend:'windows-llama',...(alive?{pid:prior.pid}:{})};
  }
  if(!['start','stop'].includes(action))throw Error('invalid-local-model-action');
  if(action==='start'){
    const modelCfg=readLoopbackLocalModelConfig(p,{requireApiKeyFile:true});
    for(const file of [s.executable,s.model,s.draftModel,s.mmproj,...(s.prewarmFiles??[])].filter(Boolean))
      if(!existsSync(file))throw Error('本機模型必要檔案不存在：'+file);
    mkdirSync(dirname(s.stateFile),{recursive:true});
    let lease;
    try{lease=await acquire(s.stateFile+'.lease');}catch{throw Error('本機模型服務正在切換；請查看狀態，不重複執行。服務紀錄：'+s.stateFile);}
    try{
      const prior=read();
      const alive=!!(prior?.pid&&prior?.startedAt&&await inspectProcess(prior.pid,prior.startedAt));
      if(alive&&(!prior||prior.phase==='closed'))throw Error(OTHER_LAUNCHER);
      let pid=prior?.pid,startedAt=prior?.startedAt;
      const reused=alive;
      if(!reused){
        let running=false;
        try{await probe(p);running=true;}catch(err){if(err?.permanent)running=true;}
        if(running)throw Error(OTHER_LAUNCHER);
        if(s.requireFirewallBlock===true){
          const blocked=await checkFirewall(s.executable);
          if(!blocked)throw Error('Windows 防火牆尚未設定此 llama-server 的出站封鎖規則，未啟動服務。');
        }
        if(s.prewarmFiles?.length)await prewarmFiles(s.prewarmFiles);
        const args=buildWindowsLlamaArgs(s,modelCfg);
        const launched=await launchProcess({executable:s.executable,args,env:{LLAMA_API_KEY:modelCfg.apiKey},apiKeyFile:modelCfg.apiKeyFile,logBase:join(dirname(s.stateFile),'windows-llama')});
        pid=launched.pid;startedAt=launched.startedAt;
      }
      const receipt={phase:'starting',backend:'windows-llama',pid,startedAt,executable:s.executable,model:s.model};
      save(receipt);
      const deadline=now()+10*60*1000;
      while(true){
        try{await probe(p);break;}catch(error){if(error.permanent)throw error;if(now()>=deadline)throw Error('本機模型尚未就緒；保留現場，請查看狀態或停止服務。');}
        if(!(await inspectProcess(pid,startedAt)))throw Error('本機 llama-server 已提前結束，請查看啟動紀錄。');
        await pause(5000);
      }
      save({...receipt,phase:'ready'});
      return {state:'ready',reused,backend:'windows-llama',pid};
    }finally{await lease.close();}
  }
  mkdirSync(dirname(s.stateFile),{recursive:true});
  let lease;
  try{lease=await acquire(s.stateFile+'.lease');}catch{throw Error('本機模型服務正在切換；請查看狀態，不重複執行。服務紀錄：'+s.stateFile);}
  try{
    const prior=read();
    if(!prior||prior.phase==='closed')return {state:'not-owned',backend:'windows-llama'};
    save({...prior,phase:'restoring'});
    if(prior.pid&&prior.startedAt&&await inspectProcess(prior.pid,prior.startedAt))
      await stopProcess(prior.pid,prior.startedAt);
    save({...prior,phase:'closed'});
    return {state:'stopped',backend:'windows-llama'};
  }finally{await lease.close();}
}

export async function manageExternalModel(action,p,{probe=localModelReady}={}){
  if(!['status','start','stop'].includes(action))throw Error('invalid-local-model-action');
  if(action==='stop')return {state:'not-owned',backend:'external'};
  if(action==='status'){
    try{readLoopbackLocalModelConfig(p,{requireApiKeyFile:false});await probe(p);return {state:'running',backend:'external'};}
    catch{return {state:'offline',backend:'external'};}
  }
  readLoopbackLocalModelConfig(p,{requireApiKeyFile:false});
  try{await probe(p);return {state:'ready',reused:true,backend:'external'};}
  catch(error){if(error?.permanent)throw error;throw Error('外部本機模型端點尚未就緒，請先啟動模型伺服器。');}
}

registerLocalModelBackend('windows-llama',manageWindowsLlama);
registerLocalModelBackend('external',manageExternalModel);

export async function manageLocalModelService(action,p,deps={}){
  const s=localModelProfile(p);
  if(!s)return {state:'externally-managed'};
  const backend=resolveBackendName(s);
  let driver=drivers.get(backend);
  if(!driver&&backend==='wsl-docker'){await import('./qwen-service.mjs');driver=drivers.get(backend);}
  if(!driver)throw Error('unsupported-local-model-backend: '+backend);
  return driver(action,p,deps);
}

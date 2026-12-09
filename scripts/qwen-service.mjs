import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,writeFileSync,existsSync,mkdirSync,renameSync,appendFileSync} from 'node:fs';
import {dirname,join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireHostControl} from '../src/runtime/host/host-control.mjs';
import {OTHER_LAUNCHER,localModelProfile,localModelReady,manageLocalModelService,registerLocalModelBackend,resolveBackendName} from './local-model-service.mjs';
const run=promisify(execFile);

// Host-owned service lifecycle only. No model prompts or qualification imports.
export function validateQwenTopology(containers,network){
  const [model,proxy]=containers;
  if(!model||!proxy||!network.Internal||network.Name!=='qwen-vllm-internal'||
    Object.keys(model.NetworkSettings.Networks).join()!=='qwen-vllm-internal'||
    model.HostConfig.Privileged||Object.keys(model.HostConfig.PortBindings??{}).length)
    throw Error('Qwen 的隔離網路不符，未啟動任何服務。');
  const ports=Object.values(proxy.HostConfig.PortBindings??{}).flat();
  if(!ports.length||ports.some(p=>p.HostIp!=='127.0.0.1'||p.HostPort!=='18020')||
    !proxy.NetworkSettings.Networks['qwen-vllm-internal'])throw Error('Qwen 代理不是指定的本機入口。');
}
function isDockerSocketPermissionError(error){
  const details=`${error?.stderr??''}\n${error?.message??''}`;
  return /docker\.sock/i.test(details)&&/permission denied/i.test(details);
}
async function manageWslDocker(action,p,{execute=run,probe=ready,keeper=keepAlive,acquire=acquireHostControl,pause=delay,now=Date.now}={}){
  const s=localModelProfile(p);
  if(!s)return {state:'externally-managed'};
  if(s.distribution!=='Ubuntu-24.04'||typeof s.stateFile!=='string'||!isAbsolute(s.stateFile)||
    (s.createScript!==undefined&&(typeof s.createScript!=='string'||!/^[A-Za-z]:[\\/]/.test(s.createScript)||!/\.sh$/.test(s.createScript))))
    throw Error('invalid-qwen-service-profile');
  let useRoot=false;
  const wsl=async(tail,options)=>{
    const distribution=['-d',s.distribution];
    try{return await execute('wsl.exe',useRoot?[...distribution,'-u','root',...tail]:[...distribution,...tail],options);}
    catch(error){
      if(useRoot||!isDockerSocketPermissionError(error))throw error;
      useRoot=true;
      return execute('wsl.exe',[...distribution,'-u','root',...tail],options);
    }
  };
  const command=(...args)=>wsl(['--','docker',...args],
    {windowsHide:true,timeout:90000,maxBuffer:1024*1024});
  const docker=async(...args)=>JSON.parse((await command(...args)).stdout);
  const names=['qwen-vllm','qwen-vllm-proxy','home-vlm-vlm-1'];
  // Any of the three may be absent: `delegate --stop-local` removes the Qwen pair and Gemma was retired (owner 2026-11-22).
  // List first, inspect only what exists, and keep the [model, proxy, gemma] positions with null for an absent one.
  const inventory=async(retry=true)=>{
    const present=new Set(String((await command('ps','-a','--format','{{.Names}}')).stdout).split(/\s+/).filter(Boolean));
    const found=names.filter(n=>present.has(n));let inspected=[];
    // Re-list once if a container disappeared, but propagate a failed permission retry.
    const usedRoot=useRoot;
    if(found.length)try{inspected=await docker('inspect',...found);}catch(error){
      if(retry&&useRoot===usedRoot&&!isDockerSocketPermissionError(error))return inventory(false);
      throw error;
    }
    return names.map(n=>inspected.find(c=>c.Name==='/'+n)??null);
  };
  const on=c=>!!c?.State.Running;
  if(action==='status'){const current=await inventory();return {state:current[0]?.State.Status??'absent',
    services:current.filter(Boolean).map(c=>({name:c.Name,state:c.State.Status,health:c.State.Health?.Status}))};}
  if(!['start','stop'].includes(action))throw Error('invalid-qwen-service-action');
  if(action==='start')modelConfig(p);
  mkdirSync(dirname(s.stateFile),{recursive:true});
  // Reuse the kernel-owned host lease: closing the console/crashing releases it.
  // No persistent lock directory and no PID-based lock deletion.
  const lock=s.stateFile+'.lease';let lease;
  try{lease=await acquire(lock);}catch{throw Error('Qwen 服務正在切換；請查看狀態，不重複執行。服務紀錄：'+s.stateFile);}
  try{
    // Decisions must use an inventory obtained AFTER the lease, not a pre-lock snapshot.
    let current=await inventory();
    let prior=existsSync(s.stateFile)?JSON.parse(readFileSync(s.stateFile,'utf8')):null;
    const save=value=>{const record={...value,at:new Date(now()).toISOString()},bytes=JSON.stringify(record,null,2)+'\n';
      appendFileSync(s.stateFile+'.events.jsonl',JSON.stringify(record)+'\n');
      const temp=s.stateFile+'.'+randomUUID()+'.tmp';writeFileSync(temp,bytes,{flag:'wx'});renameSync(temp,s.stateFile);};
    const ids=current.map(c=>c?.Id??null);
    // A create attempt that ended before recording its pair (crash, timeout, failed check) left a `creating` receipt: the
    // pair present now is the one it made, so it stays owned and can be stopped.
    if(prior?.phase==='creating')prior={...prior,ids};
    else if(prior&&prior.phase!=='closed'){
      // The receipt's own Qwen pair no longer exists at all (removed, possibly recreated by another launcher), so there is
      // nothing of it to stop or resume. Close it with the reason rather than refusing every later start. A partly replaced
      // pair, or one running now, still refuses below. Gemma is not carried over (owner: no automatic Gemma restoration).
      const gone=prior.ids.slice(0,2).every(id=>id&&!ids.includes(id));
      if(gone&&!on(current[0])&&!on(current[1])){
        const record={...prior,phase:'closed',restoreGemma:false,closedReason:current[0]||current[1]?'owned-containers-replaced':'owned-containers-gone'};
        save(record);prior=record;
      }
    }
    // Gemma counts only while the receipt recorded it and it still exists.
    if(prior&&prior.phase!=='closed'&&(prior.ids[0]!==ids[0]||prior.ids[1]!==ids[1]||(prior.ids[2]&&ids[2]&&prior.ids[2]!==ids[2])))
      throw Error('容器已更換，未變更其他服務。');
    if(action==='start'&&prior?.phase==='restoring')throw Error('上次恢復尚未確認，請先執行停止以完成服務恢復。');
    if(action==='stop'){
      if(!prior||prior.phase==='closed')return {state:'not-owned'};
      save({...prior,phase:'restoring'});
      const owned=[current[1],current[0]].filter(Boolean).map(c=>c.Name.slice(1));
      if(owned.length)await command('stop','--time','30',...owned);
      const restore=!!prior.restoreGemma&&!!current[2];
      if(restore)await command('start','home-vlm-vlm-1');
      const gemmaKeeper=restore?await keeper('home-vlm-vlm-1',s,prior.gemmaKeeper,{useRoot}):undefined;
      save({...prior,phase:'closed',gemmaKeeper});return {state:'stopped',gemmaRestored:restore};
    }
    let created=false;
    if(!current[0]&&!current[1]){
      // No pair to start: create it with the same launcher delegate uses, so both paths serve the same window and limits.
      if(!s.createScript)throw Error('Qwen 容器不存在，設定也沒有建立腳本；未啟動任何服務。');
      if(on(current[2]))throw Error('Gemma 正在執行；不自動建立 Qwen，請先停止 Gemma。');
      if(!existsSync(s.createScript))throw Error('Qwen 建立腳本不存在：'+s.createScript);
      const script=s.createScript.replace(/\\/g,'/').replace(/^([A-Za-z]):\//,(_,d)=>'/mnt/'+d.toLowerCase()+'/');
      // Record the attempt first: if the script dies midway, the next stop can still stop what it left running.
      save({phase:'creating',ids:null,restoreGemma:false});
      console.log('Qwen 容器不存在，正在建立；不會重開 Windows。');
      try{await wsl(['--exec','bash',script,'plain'],{windowsHide:true,timeout:900000,maxBuffer:1024*1024});}
      catch(error){save({phase:'creating',ids:null,restoreGemma:false,failed:String(error?.message??error).slice(0,300)});throw error;}
      current=await inventory();created=true;
      if(!current[0]||!current[1])throw Error('Qwen 建立腳本結束後仍找不到容器；保留現場，請查看服務紀錄。');
      if(on(current[2]))throw Error('建立期間 Gemma 被啟動；Qwen 與 Gemma 不同時執行，請停止服務後核對。');
    }else if(!current[0]||!current[1])throw Error('Qwen 容器只剩一半；未刪除或重建，請先核對。');
    validateQwenTopology(current,(await docker('network','inspect','qwen-vllm-internal'))[0]);
    const reused=!created&&on(current[0])&&on(current[1]);
    if(reused&&on(current[2]))throw Error('Qwen 與 Gemma 同時執行；未繼續使用或變更服務，請先核對。');
    if(reused&&(!prior||prior.phase==='closed'))throw Error(OTHER_LAUNCHER);
    if(!reused&&!created&&(on(current[0])||on(current[1])))
      throw Error('Qwen 啟動狀態未完整確認，請查看服務紀錄，不自動重試。');
    // A stopped, still-identical owned service can resume after a crash/reboot.
    // This reconciles container lifecycle only; it never retries a model request.
    const receipt={phase:'starting',ids:current.map(c=>c?.Id??null),
      restoreGemma:on(current[2])||!!(prior&&prior.phase!=='closed'&&prior.restoreGemma&&current[2])};save(receipt);
    if(!reused&&!created){
      if(on(current[2]))await command('stop','--time','30','home-vlm-vlm-1');
      await command('start','qwen-vllm');await command('start','qwen-vllm-proxy');
    }
    const keeperReceipt=await keeper('qwen-vllm',s,prior?.keeper,{useRoot});save({...receipt,keeper:keeperReceipt});
    if(!reused)console.log('Qwen 正在載入；不會重開 Windows。');
    const deadline=now()+10*60*1000;
    while(true){
      try{await probe(p);break;}catch(error){if(error.permanent)throw error;if(now()>=deadline)throw Error('Qwen 尚未就緒；保留現場，請查看狀態或停止服務。');}
      const state=await inventory();if(!on(state[0])||!on(state[1]))throw Error('Qwen 容器已停止；保留服務紀錄，沒有重新啟動。');
      await pause(5000);
    }
    save({...receipt,phase:'ready',keeper:keeperReceipt});return {state:'ready',reused};
  }finally{await lease.close();}
}
/** Readiness probe of the configured local model (exported for the idle host's reuse of another launcher's model). */
export async function qwenReady(p){
  if(resolveBackendName(localModelProfile(p))!=='wsl-docker')return localModelReady(p);
  return ready(p);
}
export {OTHER_LAUNCHER,localModelProfile};
registerLocalModelBackend('wsl-docker',manageWslDocker);
export async function manageQwenService(action,p,deps){
  return manageLocalModelService(action,p,deps);
}
async function ready(p){
  const c=modelConfig(p);
  const key=readFileSync(c.server.apiKeyFile,'utf8').trim();
  const r=await fetch(c.baseUrl+'/models',{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(5000)});
  if(r.status===401||r.status===403)throw Object.assign(Error('Qwen 驗證失敗，請核對主機 API 金鑰檔。'),{permanent:true});
  if(!r.ok||!(await r.json()).data?.some(m=>m.id===c.server.servedModel))throw Error('qwen-not-ready');
}
function modelConfig(p){
  const config=JSON.parse(readFileSync(p.config,'utf8')),c=config.localMain;
  if(config.grant?.provider!=='local-openai'||!['Qwen3.8-27B','Qwen4-35B-A3B','Cyber-Frost-35B'].includes(config.grant.model)||
    c?.baseUrl!=='http://127.0.0.1:18020/v1'||typeof c.server?.servedModel!=='string'||!/^[a-z0-9][a-z0-9._-]{0,100}$/.test(c.server.servedModel)||
    !isAbsolute(c.server.apiKeyFile))throw Error('unexpected-local-model');
  if(!readFileSync(c.server.apiKeyFile,'utf8').trim())throw Error('empty-local-model-key');
  return c;
}
export async function keepAlive(container,s,prior,{useRoot=false,execute=run}={}){
  // Docker runs inside WSL; keep an attached wait process alive after the menu closes.
  const quote=value=>"'"+value.replaceAll("'","''")+"'";
  if(prior?.container===container&&Number.isSafeInteger(prior.pid)&&prior.pid>0&&typeof prior.startedAt==='string'){
    try{const observed=await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$p=Get-Process -Id ${prior.pid} -ErrorAction Stop; @{name=$p.ProcessName;startedAt=$p.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`],{windowsHide:true,timeout:10000});
      const value=JSON.parse(observed.stdout);if(value.name==='wsl'&&value.startedAt===prior.startedAt)return prior;
    }catch{}
  }
  const log=join(dirname(s.stateFile),container+'-wait');
  const suffix=randomUUID();
  const ps=`$p=Start-Process -FilePath wsl.exe -ArgumentList @('-d',${quote(s.distribution)},${useRoot?"'-u','root',":''}'--','docker','wait',${quote(container)}) -WindowStyle Hidden -PassThru -RedirectStandardOutput ${quote(log+'-'+suffix+'.stdout.log')} -RedirectStandardError ${quote(log+'-'+suffix+'.stderr.log')}; @{pid=$p.Id;startedAt=$p.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`;
  const result=await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:15000});
  const value=JSON.parse(result.stdout);if(!Number.isSafeInteger(value.pid)||value.pid<=0||typeof value.startedAt!=='string')throw Error('qwen-keepalive-unconfirmed');return {...value,container};
}

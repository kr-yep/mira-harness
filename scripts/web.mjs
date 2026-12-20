import {writeFileSync,realpathSync,readFileSync,renameSync,existsSync} from 'node:fs';
import {resolve,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes,randomUUID} from 'node:crypto';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {serveMainWeb,validateExternalOrigin} from '../src/runtime/host/web-service.ts';
import {openServiceHost} from './service.mjs';
import {manageKeepAwake,validateKeepAwake} from '../src/runtime/host/keep-awake.mjs';
import {acquireHostControl,hostControlToken} from '../src/runtime/host/host-control.mjs';
import {openModelIdle} from './model-idle-host.mjs';
import {startSearxngKeepAlive} from './searxng-service.mjs';
import {webMainRoutes} from './web-main-routes.mjs';
import {localConversationNamer} from '../src/runtime/main/conversation-namer.ts';

/** The local model that writes conversation titles: this config's, or the local route's when Main is a cloud model.
 * With a cloud Main the local model is usually stopped, so titles stay first-sentence until it runs again. */
export function hostReserve(configPath){
  try{const value=JSON.parse(readFileSync(configPath,'utf8')).quotaReservePercent;return typeof value==='number'?value:20;}catch{return 20;}
}
export function saveHostReserve(configPath,profilePath,percent,quotaReserve){
  if(typeof percent!=='number'||!Number.isInteger(percent)||percent<0||percent>=100)throw Error('invalid-reserve-percent');
  const targets=new Set([resolve(configPath)]);
  if(profilePath){
    try{
      const routes=JSON.parse(readFileSync(profilePath,'utf8'))?.mainRoutes??{};
      for(const entry of Object.values(routes))if(typeof entry?.config==='string'&&existsSync(entry.config))targets.add(resolve(entry.config));
    }catch{}
  }
  for(const file of targets){
    const current=JSON.parse(readFileSync(file,'utf8'));
    current.quotaReservePercent=percent;
    const temp=`${file}.${randomUUID()}.tmp`;
    writeFileSync(temp,JSON.stringify(current,null,2)+'\n');
    renameSync(temp,file);
  }
  quotaReserve?.setMaxUsedPercent(100-percent);
  return percent;
}
export function namerEndpoint(configPath,profilePath){
  const read=path=>{try{return JSON.parse(readFileSync(path,'utf8'));}catch{return undefined;}};
  const candidates=[read(configPath)];
  if(profilePath){const local=read(profilePath)?.mainRoutes?.local?.config;if(local)candidates.push(read(local));}
  const local=candidates.map(config=>config?.localMain).find(main=>main?.baseUrl&&(main?.server?.apiKeyFile||main?.server?.kind==='openai-compatible'));
  return local?{baseUrl:local.baseUrl,model:local.server?.servedModel??local.model,
    ...(local.server?.apiKeyFile?{apiKeyFile:local.server.apiKeyFile}:{}),
    ...(local.server?.kind==='openai-compatible'?{openaiCompatible:true}:{})}:undefined;
}

export function createWebAccess(path,workspaceRoot){
  path=resolve(path);const canonical=value=>process.platform==='win32'?value.toLowerCase():value;
  if(canonical(realpathSync(dirname(path)))!==canonical(dirname(path)))throw Error('unsafe-access-directory');
  for(const workspace of Array.isArray(workspaceRoot)?workspaceRoot:workspaceRoot?[workspaceRoot]:[]){const root=canonical(realpathSync(workspace)),target=canonical(path);
    if(target===root||target.startsWith(root+sep))throw Error('web-access-must-be-outside-workspace');}
  writeFileSync(path,JSON.stringify({code:randomBytes(32).toString('base64url')},null,2)+'\n',{flag:'wx',mode:0o600});
  return path;
}
export async function runWebCli(args=process.argv.slice(2)){
  const edge=args.includes('--edge');
  if(edge)args=args.toSpliced(args.indexOf('--edge'),1);
  if(!args.length||args.includes('--help')){
    console.log('Optional --edge enables Rust tools and routing on a configured workspace.');
    console.log('Mira web --config <host.json> --access-file <access.json> [--port 8787] [--external-origin https://host.tailnet.ts.net [--allow-local-origin]] [--keep-awake system|working|service] [--init-access]\n首次以 --init-access 建立配對碼檔；再去掉該選項啟動。僅監聽 127.0.0.1；遠端需另設私人 HTTPS 代理。防休眠預設沿用系統。');return;
  }
  const values=new Map();let init=false,allowLocalOrigin=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--init-access'){init=true;continue;}
    if(args[i]==='--allow-local-origin'){
      if(allowLocalOrigin)throw Error('invalid-arguments');
      allowLocalOrigin=true;continue;
    }
    if(!['--config','--access-file','--port','--external-origin','--keep-awake','--model-profile'].includes(args[i])||!args[i+1]||values.has(args[i]))throw Error('invalid-arguments');
    values.set(args[i],args[++i]);
  }
  if(allowLocalOrigin&&!values.has('--external-origin'))throw Error('allow-local-origin-requires-external-origin');
  if(!values.has('--config')||!values.has('--access-file'))throw Error('config-and-access-file-required');
  const externalOrigin=values.has('--external-origin')?validateExternalOrigin(values.get('--external-origin')):undefined;
  const keepAwake=validateKeepAwake(values.get('--keep-awake')??'system');
  const path=resolve(values.get('--access-file')),host=await loadMainHost(values.get('--config'));
  if(init){console.log('配對碼已保存於 '+createWebAccess(path,host.workspaceRoots)+'；請由主機私下開啟使用。');return;}
  const access=await readHostJson(path,host.workspaceRoots);
  const accessMode=access.mode??'paired';
  if(!['paired','private-network'].includes(accessMode))throw Error('invalid-web-access-mode');
  let session,web,power,control,model,searxng;
  let stop,stopping=false;const stopped=new Promise(resolve=>stop=()=>{stopping=true;resolve();});
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    if(edge){
      if(!host.workspaceRoots.length)throw Error('edge-workspace-required');
      process.env.MIRA_EDGE='1';
      process.env.MIRA_EDGE_FLOW='1';
      const worker=host.options.localWorker?.connection.config;
      if(worker){
        const {connectEdgeGpu}=await import('./edge-gpu.mjs');
        globalThis.__miraEdgeGpu=await connectEdgeGpu(worker.baseUrl,{apiKeyFile:worker.server?.apiKeyFile});
      }
    }
    control=await acquireHostControl(host.options.directory,{token:hostControlToken(access.code),stop,
      status:()=>({state:stopping?'stopping':web?'running':'starting',kind:'web',origin:web?.origin,accessMode,power:power?.status(),
        ...(allowLocalOrigin&&web?.localOrigin?{localOrigin:web.localOrigin}:{})})});
    session=await openServiceHost(values.get('--config'),control);
    power=await manageKeepAwake(keepAwake,session.service);
    searxng=startSearxngKeepAlive(host.options.webTools);
    if(values.has('--model-profile'))model=openModelIdle(values.get('--model-profile'),values.get('--config'),session.service);
    if(stopping)return;
    const recovery=await session.service.recover();
    if(stopping)return;
    web=await serveMainWeb({...session,externalOrigin,...(allowLocalOrigin?{allowLocalOrigin:true}:{}),
      localSessionFile:externalOrigin?undefined:path+'.local-sessions.json',
      defaultPermissionMode:host.permissions?.defaultMode,
      powerStatus:power.status,accessCode:access.code,accessMode,reservePercent:hostReserve(values.get('--config')),
      setReservePercent:percent=>saveHostReserve(values.get('--config'),values.get('--model-profile'),percent,session.quotaReserve),
      ...(values.has('--model-profile')?{mainRoutes:webMainRoutes(values.get('--model-profile'),{mode:externalOrigin?'remote':'local',
        directory:host.options.directory,busy:()=>session.service.activeWorkCount>0||session.service.localWorkersRunning>0})}:{}),port:values.has('--port')?Number(values.get('--port')):8787});
    console.log('Mira 網頁：'+web.origin+(accessMode==='private-network'?'；私人網路直接連接，不需配對碼。':externalOrigin?'；遠端首次使用需配對。':'；由 Mira 控制台選 1 自動開啟聊天。')+'Ctrl+C 停止主機。');
    if(process.connected&&process.send)process.send({miraHost:'ready',instanceId:control.instanceId,origin:web.origin},()=>{if(process.connected)process.disconnect();});
    const endpoint=namerEndpoint(values.get('--config'),values.get('--model-profile'));
    if(endpoint)try{session.service.attachNamer(localConversationNamer(endpoint));}catch{/* titles stay first-sentence */}
    if(recovery.needsInspection.length)console.log(`${recovery.needsInspection.length} 筆中斷輸入待主機核對，沒有重送。`);
    if(!stopping)session.service.wake();await stopped;
  }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
    if(edge){
      await globalThis.__miraEdgeGpu?.close();
      delete globalThis.__miraEdgeGpu;
      delete process.env.MIRA_EDGE;
      delete process.env.MIRA_EDGE_FLOW;
    }
    try{await web?.close();}finally{searxng?.close();model?.close();try{await session?.service.close();}finally{try{await power?.close();}finally{await control?.close();}}}}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))runWebCli().catch(error=>{
  console.error(error.message);process.exitCode=1;
  if(process.connected&&process.send)process.send({miraHost:'failed',error:error.message},()=>{if(process.connected)process.disconnect();});
});

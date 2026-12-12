import {existsSync,readFileSync} from 'node:fs';
import {resolve,isAbsolute,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import {validateExternalOrigin} from '../src/runtime/host/web-service.ts';
import {readHostJson} from '../src/runtime/host/main-host.mjs';
import {manageLocalModelService,localModelProfile} from './local-model-service.mjs';
import {mainRouteStatus,switchMainRoute,syncAllCandidates,MAIN_ROUTES} from './main-route.mjs';

// Operator-owned launcher: never changes grants, credentials, Serve or power policy.
export function readProfile(path){
  const p=JSON.parse(readFileSync(path,'utf8'));
  for(const key of ['config','accessFile','tailscaleExe']){
    if(typeof p[key]!=='string'||!isAbsolute(p[key])||!existsSync(p[key]))throw Error('找不到必要檔案：'+key);
  }
  if(p.browser!==undefined&&(typeof p.browser!=='string'||!isAbsolute(p.browser)||!existsSync(p.browser)))throw Error('找不到必要檔案：browser');
  validateExternalOrigin(p.externalOrigin);
  if(!Number.isInteger(p.port)||p.port<1||p.port>65535)throw Error('無效的本機連接埠。');
  // Not enumerable: the path travels to the host as --model-profile but never into a copied or saved profile.
  Object.defineProperty(p,'profilePath',{value:resolve(path)});
  return p;
}
/** Whether the profile's current host config runs local Qwen as the Main. */
export function localMain(p){
  try{return JSON.parse(readFileSync(p.config,'utf8')).grant?.provider==='local-openai';}catch{return true;}
}
// With a Qwen service in the profile, the host may release the model when idle and start it again (2026-11-28).
export const hostArgs=p=>['--config',p.config,'--access-file',p.accessFile,...(localModelProfile(p)&&p.profilePath?['--model-profile',p.profilePath]:[])];
/** The host manager. The profile is read once so a malformed profile is reported before anything is started. */
export async function selectHostManager(p){
  const configPath=resolve(p.config),config=await readHostJson(configPath);
  const relative=value=>{if(typeof value!=='string'||!value.trim())throw Error('host-path-required');return resolve(dirname(configPath),value);};
  const entries=config.projects??[];
  if(!Array.isArray(entries))throw Error('invalid-host-projects');
  const roots=[...new Set([config,...entries].filter(item=>item?.workspace).map(item=>relative(item.workspace.root)))];
  await readHostJson(configPath,roots);
  return (await import('./host.mjs')).manageHost;
}
function tailscaleJson(p,args){
  const r=spawnSync(p.tailscaleExe,args,{encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:1024*1024});
  if(r.error||r.status!==0)throw Error('Tailscale 查詢失敗；請先從 Tailscale 程式確認登入與連線。');
  try{return JSON.parse(r.stdout);}catch{throw Error('無法解析 Tailscale 狀態。');}
}
export function verifyPrivateServe(p,status,serve,{requireOnline=true}={}){
  const url=new URL(p.externalOrigin),dns=url.hostname;
  const online=status.BackendState==='Running'&&status.Self?.Online===true;
  const selfDns=status.Self?.DNSName?.replace(/\.$/,'');
  if(requireOnline&&(!online||selfDns!==dns))
    throw Error('Tailscale 尚未連線，或主機名稱與設定不符。');
  if(!requireOnline&&selfDns&&selfDns!==dns)throw Error('Tailscale 主機名稱與設定不符。');
  if(!requireOnline&&status.BackendState!=='Running'&&(!serve||!Object.keys(serve).length))
    return {privateServeConfigured:false,origin:p.externalOrigin,tailscaleOnline:false};
  const port=url.port||'443';
  const proxy=serve.Web?.[`${dns}:${port}`]?.Handlers?.['/']?.Proxy;
  if(serve.TCP?.[port]?.HTTPS!==true||proxy!==`http://127.0.0.1:${p.port}`)
    throw Error('私人 Serve 的 HTTPS／代理設定不符；本工具不會覆蓋 Serve 設定。');
  const publicFunnel=value=>value&&typeof value==='object'&&(Object.values(value.AllowFunnel??{}).some(v=>v===true)||Object.values(value).some(publicFunnel));
  if(publicFunnel(serve))throw Error('偵測到公開 Funnel；請先由主機管理者核對。');
  return {privateServeConfigured:true,origin:p.externalOrigin,tailscaleOnline:online};
}
function isTailscaleOnline(p){
  try{
    const status=tailscaleJson(p,['status','--json']);
    return status.BackendState==='Running'&&status.Self?.Online===true&&
      status.Self?.DNSName?.replace(/\.$/,'')===new URL(p.externalOrigin).hostname;
  }catch{return false;}
}
export async function switchHost(p,remote,manage,preflight=()=>verifyPrivateServe(p,
  tailscaleJson(p,['status','--json']),tailscaleJson(p,['serve','status','--json']),{requireOnline:false}),model=manageLocalModelService){
  if(remote)preflight(); // Validate before stopping the existing local service.
  manage??=await selectHostManager(p);
  const args=hostArgs(p),origin=remote?p.externalOrigin:`http://127.0.0.1:${p.port}`,mode=remote?'service':'system';
  let current=await manage('status',args);
  if(current.state==='running'&&current.origin===origin&&
    (current.power?.mode!==mode||current.power.state!==(remote?'requested':'system')))
    throw Error('同一網址的主機仍在執行，但電源狀態不符；沒有停止現有工作，請查看狀態。');
  // Qwen is started only when it is the Main; a cloud Main leaves the graphics card free (2026-12-02).
  if(localModelProfile(p)&&localMain(p)){
    if(!['offline','running'].includes(current.state))throw Error('Mira 狀態未確認，未切換 GPU 服務。');
    await model('start',p);
  }
  if(current.state==='running'&&current.origin===origin&&current.power?.mode===mode&&
    current.power.state===(remote?'requested':'system'))return current;
  if(current.state!=='offline'){
    if(current.state!=='running')throw Error('主機仍在轉換狀態；請先查看狀態，勿重複啟動。');
    const stopped=await manage('stop',args);
    if(!['stopped','offline'].includes(stopped.state)||stopped.replacementRunning)throw Error('尚未確認原主機停止，沒有啟動替代程序。');
  }
  const started=await manage('start',[...args,'--port',String(p.port),'--keep-awake',mode,
    ...(remote?['--external-origin',origin,'--allow-local-origin']:[])]);
  if(started.state!=='running')throw Error('未取得啟動成功回條；請查看狀態與 host.log，勿連續重試。');
  current=await manage('status',args);
  if(current.state!=='running'||current.origin!==origin||current.power?.mode!==mode||
    current.power.state!==(remote?'requested':'system'))throw Error('主機狀態與要求不符；請查看狀態，不將本次啟動視為成功。');
  return current;
}
function showMainRoutes(rows){
  const names={current:'目前使用',available:'可選',blocked:'暫時不可選',unavailable:'不可選',unconfigured:'尚未設定'};
  for(const row of rows)console.log(`${row.id.padEnd(8)}${row.label}｜${names[row.state]??row.state}｜${row.reason}`);
}
function show(status){
  console.log(JSON.stringify(status,null,2));
  if(status.state==='running'){
    console.log(status.localOrigin&&status.localOrigin!==status.origin
      ?`本機網址：${status.localOrigin}\n私人網址（Tailscale 連上即自動可用，不需重開 Mira）：${status.origin}`
      :`網址：${status.origin}`);
    console.log('選 6 開啟目前網頁；'+(status.accessMode==='private-network'?'私人網路直接連接，不需配對碼。':'遠端首次使用需配對。')+'關閉此選單不會停止背景 Mira。');
  }
}
export async function stopHost(p,manage,model=manageLocalModelService){
  const status=await manage('stop',hostArgs(p));
  if(['offline','stopped'].includes(status.state)&&!status.replacementRunning)
    return {...status,modelService:await model('stop',p)};
  return status;
}
async function hostStatus(p,manage){
  const status=await manage('status',hostArgs(p));if(!localModelProfile(p))return status;
  try{return {...status,modelService:await manageLocalModelService('status',p)};}
  catch{return {...status,modelService:{state:'unavailable',message:'無法讀取本機模型服務狀態。'}};}
}
/** The launcher owns the access file; browsers receive only a short-lived, single-use ticket. */
export async function localLaunchUrl(p,status,request=fetch,readAccess=readHostJson){
  const origin=`http://127.0.0.1:${p.port}`;
  if(status.state!=='running'||status.origin!==origin)throw Error('請先啟動本機模式，才能自動開啟聊天。');
  const access=await readAccess(p.accessFile);
  if(typeof access.code!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(access.code))throw Error('本機存取設定無效。');
  let response;
  try{response=await request(origin+'/api/local-launch',{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
    headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({code:access.code})});}
  catch{throw Error('無法建立本機連線，請確認 Mira 已啟動。');}
  if(!response.ok)throw Error('無法自動開啟聊天；請確認主機已更新並重新啟動。');
  const value=await response.json();
  if(typeof value.ticket!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(value.ticket))throw Error('本機啟動回條無效。');
  return origin+'/#launch='+value.ticket;
}
export function launchBrowser(url,browser,spawnFn=spawn){
  return new Promise((done,reject)=>{
    const child=spawnFn(browser||'explorer.exe',[url],{shell:false,stdio:'ignore'});
    child.once('error',()=>reject(Error('無法開啟預設瀏覽器。')));child.once('spawn',()=>{child.unref();done();});
  });
}
export async function openLocalChat(p,status,{launch=launchBrowser,local=localLaunchUrl,tailscaleOnline=true}={}){
  const url=await chatUrl(p,status,local,{tailscaleOnline});
  await launch(url,p.browser);
  if(url===p.externalOrigin){
    console.log(`已開啟私人網址：${p.externalOrigin}。`+(status.localOrigin?`也可使用本機網址：${status.localOrigin}。`:'')+
      (status.accessMode==='private-network'?'已關閉配對碼。':'首次使用需配對。'));
  }else if(status.origin===p.externalOrigin){
    console.log(`Tailscale 目前離線，已開啟本機網址：${status.localOrigin}。Tailscale 重新連線後，${p.externalOrigin} 會自動恢復連線，不需重開 Mira。`);
  }else{
    console.log(`已開啟本機聊天（${status.origin}），不需輸入配對碼。`);
  }
}
export async function chatUrl(p,status,local=localLaunchUrl,{tailscaleOnline=true}={}){
  if(status.state!=='running')throw Error('Mira 尚未啟動。');
  if(status.origin===p.externalOrigin){
    validateExternalOrigin(p.externalOrigin);
    if(!tailscaleOnline&&status.localOrigin===`http://127.0.0.1:${p.port}`){
      return status.accessMode==='private-network'?status.localOrigin:local(p,{...status,origin:status.localOrigin});
    }
    return p.externalOrigin;
  }
  return local(p,status);
}
async function main(){
  const [path,flag,...extra]=process.argv.slice(2);
  const mainArgs=flag==='--main'&&extra.length>=1&&extra.length<=2&&Object.hasOwn(MAIN_ROUTES,extra[0])&&(extra[1]===undefined||extra[1]==='--stop-host');
  if(!path||(extra.length&&!mainArgs)||(flag&&!['--check','--local','--remote','--status','--stop','--open','--main-status','--main','--sync-routes'].includes(flag))||(flag==='--main'&&!mainArgs))
    throw Error('Usage: manual-host.mjs PROFILE [--check|--local|--remote|--status|--stop|--open|--main-status|--sync-routes|--main local|openai|claude|agy|openrouter [--stop-host]]');
  const p=readProfile(resolve(path));
  if(flag==='--sync-routes'){
    const result=syncAllCandidates(resolve(p.config),p);
    console.log(JSON.stringify(result,null,2));return;
  }
  const modelService=localModelProfile(p)?()=>manageLocalModelService('status',p):undefined;
  if(flag==='--main-status'){showMainRoutes(await mainRouteStatus(p,{modelService}));return;}
  const privateNetwork=(await readHostJson(p.accessFile)).mode==='private-network';
  const manage=await selectHostManager(p);
  if(flag==='--check'){
    console.log(JSON.stringify(verifyPrivateServe(p,tailscaleJson(p,['status','--json']),tailscaleJson(p,['serve','status','--json']))));
    show(await manage('status',hostArgs(p)));return;
  }
  if(flag==='--main'){
    const result=await switchMainRoute(resolve(path),p,extra[0],{manage,hostArgs:hostArgs(p),confirmStop:async()=>extra[1]==='--stop-host',modelService});
    console.log(JSON.stringify(result,null,2));return;
  }
  if(flag){
    if(flag==='--status'){show(await hostStatus(p,manage));return;}
    if(flag==='--stop'){show(await stopHost(p,manage));return;}
    if(flag==='--open'){await openLocalChat(p,await manage('status',hostArgs(p)),{tailscaleOnline:isTailscaleOnline(p)});return;}
    const status=await switchHost(p,flag==='--remote',manage);show(status);
    await openLocalChat(p,status,{tailscaleOnline:isTailscaleOnline(p)});return;
  }
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
    console.log('\nMira 手動控制台（沿用原帳本、工作範圍及額度）\n私人連線選 2；已啟動時選 6 開啟網頁。只需要本機網址時選 1。\n切換模式會正常停止目前的 Mira 工作，再啟動；沒有自動續額或開機排程。');
    while(true){
      const action=(await rl.question('\n1 改用本機 HTTP 網頁（沿用系統休眠，中斷私人網頁登入）\n2 啟動本機與私人網頁（Tailscale 離線仍可用本機，服務期間防休眠）\n3 查看主機與模型服務狀態'+(privateNetwork?'':'\n4 用記事本開啟配對碼檔（遠端／備用）')+'\n5 停止 Mira 與其本機模型服務\n6 開啟目前的網頁（不切換模式）\n7 切換 Main 模型（本機／OpenAI／Claude／agy／OpenRouter；會先停止 Mira）\n0 關閉控制台，保持背景服務\n請輸入數字：')).trim();
      try{
        if(action==='0')break;
        if(action==='1'||action==='2'){
          const status=await switchHost(p,action==='2',manage);show(status);
          await openLocalChat(p,status,{tailscaleOnline:isTailscaleOnline(p)});
        }
        else if(action==='3')show(await hostStatus(p,manage));
        else if(action==='4'){
          if(privateNetwork){console.log('已關閉配對碼；連上私人網路後直接開啟網頁。');continue;}
          const child=spawn('notepad.exe',[p.accessFile],{shell:false,stdio:'ignore'});
          child.on('error',()=>console.error('無法開啟記事本；請手動開啟：'+p.accessFile));child.unref();
          console.log('只複製 code 的值到 Mira 配對欄位，請勿修改檔案或分享配對碼。');
        }else if(action==='5')show(await stopHost(p,manage));
        else if(action==='6')await openLocalChat(p,await manage('status',hostArgs(p)),{tailscaleOnline:isTailscaleOnline(p)});
        else if(action==='7'){
          const rows=await mainRouteStatus(p,{modelService});showMainRoutes(rows);
          const id=(await rl.question('輸入要切換的路線（local／openai／claude／agy／openrouter），直接按 Enter 取消：')).trim();
          if(!id)continue;
          const result=await switchMainRoute(resolve(path),p,id,{manage,hostArgs:hostArgs(p),modelService,
            confirmStop:async()=>(await rl.question('切換會正常停止目前的 Mira 工作與主機。輸入 yes 確認：')).trim()==='yes'});
          console.log(JSON.stringify(result,null,2));
          Object.assign(p,readProfile(resolve(path)));
        }
        else console.log('請輸入選單中的數字。');
      }catch(error){console.error('未完成：'+error.message+'\n可用 3 查看狀態；本工具沒有強制結束程序或自動重試。');}
    }
  }finally{rl.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});

import {existsSync,lstatSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {artifactPath} from '../src/runtime/artifacts/artifact-file.ts';
import {callUsage,validateCallWindow} from '../src/runtime/usage/call-window.ts';

/** Configuration diagnostics only. Does not open Main, initialize a ledger, run checks or infer. */
export async function diagnoseHost(configPath,{checkLogin=false,now=Date.now(),loader=loadMainHost}={}){
  const checks=[];
  const add=(id,state,message)=>checks.push({id,state,message});
  let config,options,host;
  try{config=await readHostJson(configPath);host=await loader(configPath);({options}=host);}
  catch{add('configuration','blocked','無法載入主機設定，請核對路徑、模型目錄與設定格式。');
    return {state:'blocked',checks,inferenceCalls:0,ledgerModified:false,loginChecked:false};}
  const file=(path)=>{try{return lstatSync(path).isFile();}catch{return false;}};
  const localMain=options.grant.provider==='local-openai';
  if(localMain)
    add('pi-cli','not-applicable','本機 Main 不依賴 Pi；其他路線另行核對。');
  else {
    const piAvailable=typeof config.piCli==='string'&&file(resolve(dirname(configPath),config.piCli));
    add('pi-cli',piAvailable?'passed':'blocked',piAvailable?'找到 Pi 執行檔。':'找不到設定中的 Pi 執行檔。');
  }
  const scopes=[{label:'',options},...(host.projects??[]).map(project=>({label:'project:'+project.id+':',options:host.resolveProject(project)}))];
  for(const selected of scopes){
  const missing=selected.options.sources.filter(source=>!file(source.path)).map(source=>source.id);
  add(selected.label+'sources',missing.length?'blocked':'passed',missing.length?'來源檔缺少或不是檔案：'+missing.join('、'):'已設定來源檔存在。');
  if(selected.options.workspace){
    const scope=selected.options.workspace;let bad=[];
    try{
      const maxFiles=scope.filePolicy?.maxFiles??128;
      if(!Number.isInteger(maxFiles)||maxFiles<1||maxFiles>1024||
        scope.execution!=='trusted-local'||!Array.isArray(scope.files)||!scope.files.length||scope.files.length>maxFiles||
        !Array.isArray(scope.writablePaths)||(!scope.writablePaths.length&&!scope.filePolicy?.writableRoots?.length)||scope.writablePaths.some(p=>!scope.files.includes(p))||
        !Array.isArray(scope.checks)||!scope.checks.length)throw Error('invalid-scope');
      for(const path of scope.files){const target=artifactPath(scope.root,path);
        if(!file(target)&&!scope.writablePaths.includes(path))bad.push(path);}
      for(const profile of scope.checks)if(!file(profile.executable))bad.push('檢查程式 '+profile.id);
      add(selected.label+'workspace',bad.length?'blocked':'passed',bad.length?'工作範圍缺少必要檔案：'+bad.join('、'):'工作範圍的必要檔案與檢查執行檔存在；尚未執行檢查。');
    }catch{add(selected.label+'workspace','blocked','工作範圍或路徑無效，請核對 files、writablePaths 與 checks。');}
  }else add(selected.label+'workspace','unconfigured','尚未提供程式／文件寫回範圍，Main 只能使用其他已設定能力。');
  }
  const grants=[['main',options.grant,'main.sqlite','calls','grants'],
    ['agy',options.workerGrant,'agy.sqlite','agy_attempts','agy_grants']];
  for(const [name,grant,filename,table,grantTable] of grants){
    if(!grant){add(name+'-grant','unconfigured','未設定此路線。');continue;}
    let db;
    try{
      validateCallWindow(grant.window);
      if(!Number.isSafeInteger(grant.maxCalls)||grant.maxCalls<1||!Number.isSafeInteger(grant.expiresAt))throw Error('invalid-grant');
      if(now>=grant.expiresAt){add(name+'-grant','blocked','授權已到期；不會續期或重開舊授權。');}
      else add(name+'-grant','passed',grant.window==='utc-day'?'每日計次授權尚未到期。':'累計次數授權尚未到期。');
      const path=join(options.directory,filename);
      if(!existsSync(path)){add(name+'-ledger','uninitialized','尚未建立帳本；本次檢查不會建立。');continue;}
      db=new DatabaseSync(path,{readOnly:true});
      const old=db.prepare(`SELECT policy FROM ${grantTable} WHERE id=?`).get(grant.id);
      // Worker adapters canonicalize paths and policy fields; their exact policy check remains at startup.
      if(name==='main'&&old&&old.policy!==JSON.stringify(grant))add(name+'-policy','blocked','設定與已保存的授權不同，不可覆寫舊上限或期限。');
      const hasWindows=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='call_windows'").get();
      const usage=hasWindows||!grant.window?callUsage(db,table,grant,now):{
        remainingCalls:Math.max(0,grant.maxCalls-Number(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE grantId=?`).get(grant.id)?.n))};
      add(name+'-calls',usage.remainingCalls>0?'passed':'blocked',usage.clockRegressed?'主機日期倒退，請核對時間。':`本機剩餘 ${usage.remainingCalls} 次；這不是供應商餘額。`);
      const held=name==='main'?db.prepare("SELECT count(*) AS n FROM calls WHERE state IN ('pending','unconfirmed')").get().n:
        db.prepare("SELECT count(*) AS n FROM agy_attempts WHERE state IN ('running','unconfirmed','quota-exhausted','rate-limited')").get().n;
      add(name+'-holds',held?'needs-inspection':'passed',held?'存在執行中、未知或供應商限制紀錄；需由正常主機核對相關資源池。':'未見執行中、未知或供應商限制紀錄。');
    }catch{add(name+'-ledger','blocked','無法核對授權或既有帳本；保留原檔，請主機檢查。');}
    finally{db?.close();}
  }
  if(localMain){
    add('login','not-applicable','本機 Main 不需帳號登入；本次未連線推論服務，服務健康未核對。');
  }else if(checkLogin){
    try{
      await options.authorize();
      add('login','passed',options.grant.provider==='anthropic'
        ?'Pi Anthropic OAuth 核對通過；未取得供應商額度或重置時間，不能據此判定 429 已解除。'
        :'Pi 訂閱登入與被動用量准入檢查通過；實際送出前仍會再檢查。');
      if(options.grant.provider==='anthropic')add('provider-quota','not-observed','此 Anthropic 連線只核對 OAuth，未觀察供應商剩餘額度、速率限制或恢復時間。');
    }
    catch{add('login','blocked','主機授權核對未通過，請依所選路線確認登入與額度；不會改用付費 API。');}
  }else add('login','not-checked','未查詢帳號；加上 --check-login 可做一次被動核對，不呼叫模型。');
  return {state:checks.some(c=>c.state==='blocked')?'blocked':'configuration-inspected',checks,
    inferenceCalls:0,ledgerModified:false,loginChecked:checkLogin&&!localMain,
    limitation:'不是啟動成功、全產品就緒或跨裝置驗收。工作設定與供應商限制仍由正常入口再次核對。'};
}

export async function runDoctorCli(args=process.argv.slice(2)){
  if(!args.length||args.includes('--help')){console.log('Mira doctor --config <host.json> [--check-login]\n只檢查設定與既有帳本，不啟動模型或修改額度。');return;}
  let config,checkLogin=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--check-login'&&!checkLogin){checkLogin=true;continue;}
    if(args[i]==='--config'&&!config&&args[i+1]){config=resolve(args[++i]);continue;}
    throw Error('invalid-doctor-arguments');
  }
  if(!config)throw Error('config-required');
  const result=await diagnoseHost(config,{checkLogin});console.log(JSON.stringify(result,null,2));
  if(result.state==='blocked')process.exitCode=1;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))runDoctorCli().catch(()=>{console.error('主機檢查未完成，請核對指令與設定。');process.exitCode=1;});

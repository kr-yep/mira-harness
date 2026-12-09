import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {getSupportedThinkingLevels} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {acquireHostControl} from '../src/runtime/host/host-control.mjs';

const guidance='可用 /status 看狀態、/resume 看接續指引、/amend 更正目標。未知呼叫須由可信主機 /reconcile 核對；不會重送舊請求。';
export function unresolvedCallRows(s){
 const authoritative=s?.unresolvedCalls;
 if(Array.isArray(authoritative)){
  const ids=new Set();let valid=true;
  for(const row of authoritative){
   if(!row||typeof row!=='object'||Array.isArray(row)||
      typeof row.id!=='string'||!row.id.trim()||
      !['pending','unconfirmed'].includes(row.state)||ids.has(row.id)){
    valid=false;break;
   }
   ids.add(row.id);
  }
  if(valid)return authoritative;
 }
 // Older or malformed hosts retain the historical conservative view.
 // Without even that history, fail closed rather than inventing zero.
 if(!Array.isArray(s?.calls))throw Error('main-call-history-unavailable');
 return s.calls.filter(row=>row&&['pending','unconfirmed'].includes(row.state));
}
const unresolvedCount=s=>unresolvedCallRows(s).length;
const unresolved=s=>unresolvedCount(s)>0;
function showStatus(s){return `工作版本 ${s.binding.revision}\n`+
 (s.active?`原要求：${s.active.message}\n正式收尾：${s.active.finished?'有':'尚未'}\n`:'目前無輸入。\n')+
 ['calls','workers','publications','checks'].map(k=>`${k}: ${s[k].map((r,i)=>`${i+1}. ${r.state}`).join('、')||'無'}`).join('\n')+'\n'+'待核對 Main 請求：'+unresolvedCount(s)+'\n'+guidance;}

/** One terminal turn. No command is registered as a model tool. */
export async function handleLine(session,line){
 const text=line.trim(),out=session.output??console.log;
 if(!text)return;
 try{
  if(text==='/exit')return 'exit';
  if(text==='/help'){out(guidance+' /reopen 重新連線（不執行模型）；/exit 離開。');return;}
  if(text==='/reopen'){
   session.main=await session.reopen(session.main);out('已重新連線；請 /status 確認狀態。');return;
  }
  if(text==='/status'||text==='/resume'){
   out(showStatus(await session.main.status()));
   if(text==='/resume')out('不自動重送。未正式收尾可 /amend 後說明更正部分；未知執行先請主機核對。');return;
  }
  if(text==='/reconcile'){
   if(!session.loadRecovery){out('尚未設定主機核對檔。請可信主機檢查程序、傳輸回條與額度證據，設定 recoveryFile；不接受聊天文字作為解除授權。');return;}
   const item=await session.loadRecovery();
   if(!item.id)throw Error('主機核對檔須固定目標 id，避免重複套用到另一呼叫');
   session.main.reconcile(item.target,item.decision,item.id);
   out('主機核對已記錄；保留原嘗試、結果及計次。未重送任何請求。請 /status，必要時 /amend 後重述目標。');return;
  }
  if(text==='/amend'){
   await session.main.amend();
   session.main=await session.reopen(session.main);
   out(session.main.status().continuity.excludedRevisions.length
     ?'已建立新版本。受記憶或規範更新影響的舊內容已隔離，請補充目標與必要限制。未知執行紀錄保留。'
     :session.main.status().continuity.redactedTurns?'已建立新版本，舊記憶原話已隔離，其餘原文會接續；有缺少的條件時 Mira 會再確認。'
     :'已建立新版本，先前已受理要求會接續。請說明要更正的部分；未知執行紀錄保留，未自動重送。');return;
  }
  if(text.startsWith('/')){out('不認得此指令。'+guidance);return;}
  session.lastInput=line;
  const status=await session.main.status();
  if(unresolved(status)||(status.active&&!status.active.finished)){
   out('尚有未完成要求或待核對呼叫；已保留本次文字，未送出。'+guidance);return;
  }
  session.lastRequest={id:randomUUID(),message:line};
  const result=await session.main.run(session.lastRequest.id,line,session.signal);
  out(`Mira [${result.state}]：${result.message}`);
  if(result.state!=='answered')out(guidance);
 }catch(error){out(`本輪未完成：${error instanceof Error?error.message:String(error)}\n輸入仍保留，互動未結束。${guidance} 若重新開啟失敗可 /reopen。`);}
}

/** Pinned trusted control file, outside the writable project, no links or oversized input. */
export async function loadRecoveryFile(path,root){return readHostJson(path,root);}

export async function runCli(args=process.argv.slice(2)){
 if(args.includes('--help')||!args.length){
  console.log('Mira main: --config <host.json> [--message <text> --request <stable-id>] [--amend] [--models]\n'+guidance);return;
 }
 const values=new Map();let amend=false,showModels=false;
 for(let i=0;i<args.length;i++){if(args[i]==='--amend'){amend=true;continue;}
  if(args[i]==='--models'){showModels=true;continue;}
  if(!['--config','--message','--request'].includes(args[i])||!args[i+1]||values.has(args[i]))throw Error('invalid-arguments');
  values.set(args[i],args[++i]);}
 if(!values.has('--config'))throw Error('config-required');
 const {options,recoveryPath}=await loadMainHost(values.get('--config'));
 if(showModels){console.log(JSON.stringify({provider:options.grant.provider,
  // Pi's Codex adapter omits reasoning when off, which can select a server default.
  models:options.grant.provider==='local-openai'?{[options.grant.model]:['none']}:
    Object.fromEntries(options.models.getModels('openai-codex').map(model=>[model.id,getSupportedThinkingLevels(model).filter(e=>e!=='off')])),
  note:'Configured catalog only; host admission is checked before each call.'},null,2));return;}
 const controller=new AbortController(),stop=()=>{controller.abort();void options.providerUsage?.close();};
 const closed=new WeakSet();
 const close=async main=>{if(!closed.has(main)){await main.close();closed.add(main);}};
 const lease=await acquireHostControl(options.directory);let first;
 try{first=await openMain(options);}catch(error){await lease.close();throw error;}
 const session={main:first,signal:controller.signal,output:console.log,
  reopen:async old=>{await close(old);return openMain(options);},
  loadRecovery:recoveryPath?()=>loadRecoveryFile(recoveryPath,options.workspace?.root):undefined};
 process.on('SIGINT',stop);
 try{
  if(amend){await session.main.amend();session.main=await session.reopen(session.main);}
  if(values.has('--message'))console.log(JSON.stringify(await session.main.run(values.get('--request')??randomUUID(),values.get('--message'),controller.signal),null,2));
  else{
   const input=createInterface({input:process.stdin,output:process.stdout});
   console.log('Mira main 已開啟。'+guidance);
   try{while(!controller.signal.aborted){let message;
    try{message=await input.question('你：',{signal:controller.signal});}catch{break;}
    if(await handleLine(session,message)==='exit')break;
   }}finally{input.close();}
  }
 }finally{process.removeListener('SIGINT',stop);const quotaClose=options.providerUsage?.close();
  try{await close(session.main);}finally{try{await quotaClose;}finally{await lease.close();}}}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 runCli().catch(error=>{console.error(error.message);process.exitCode=1;});
}

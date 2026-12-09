import {mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {MainService} from '../src/runtime/main/main-service.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {personalMemoryKey} from '../src/runtime/context/context-memory.ts';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {hostApprovalGate} from '../src/runtime/host/approval-gate.ts';
import {acquireHostControl,hostEndpoint} from '../src/runtime/host/host-control.mjs';

const help='/status 狀態、/history 紀錄、/stop 停止、/resume 啟動未送出的排隊訊息、/amend 更正版本、/recover 補回已完成結果、/reconcile 主機核對、/exit 結束服務。';
export async function openServiceHost(configPath,control,{loader=loadMainHost}={}){
  const host=await loader(configPath),{options}=host;
  if(!/^[\w-]{1,80}$/.test(options.workId))throw Error('invalid-work-id');
  if(control&&control.endpoint!==hostEndpoint(options.directory))throw Error('host-control-directory-mismatch');
  const lease=control??await acquireHostControl(options.directory);let service;
  try{
  mkdirSync(options.directory,{recursive:true});
  service=new MainService({inboxFile:join(options.directory,'service.sqlite'),maxActiveWorks:1,
    ...(host.inputFileIntake?{inputFiles:host.inputFileIntake}:{}),
    projects:host.projects,
    openWork:(workId,input)=>{if(!service.inbox.hasConversationWork(workId))throw Error('work-not-allowed');
      const selected=service.inbox.conversationForWork(workId).project,scoped=host.resolveProject(selected);
      const origin=service.inbox.routeSource(workId);
      const routeContext={resolve:sourceWorkId=>{
        const source=host.resolveProject(service.inbox.conversationForWork(sourceWorkId).project);
        const inherited=service.inbox.routeSource(sourceWorkId);
        return {project:source.project,
          ...(inherited?.contextId?{inbound:{id:inherited.contextId,sourceWorkId:inherited.sourceWorkId,requestId:inherited.requestId}}:{}),memory:source.memory};
      },...(origin?.contextId?{inbound:{id:origin.contextId,sourceWorkId:origin.sourceWorkId,requestId:origin.requestId}}:{})};
      return openMain({...scoped,...(input?{inputFiles:input.inputFiles,historyInputFilePolicy:host.inputFileIntake.policy}:{}),workId,approvalGate:hostApprovalGate,
        conversationModes:()=>service.inbox.modesForWork(workId),projectRouting:service.routingForWork(workId),routeContext,isolatedConversationStorage:workId!==options.workId,historyCatalog:()=>{
        const currentPersonalKey=personalMemoryKey(scoped.memory);
        const ids=[];let before;
        do{const page=service.inbox.conversations(before);
          for(const item of page.items){
            if(item.project?.id===selected?.id){ids.push(item.workId);continue;}
            if(currentPersonalKey===undefined)continue;
            try{if(personalMemoryKey(host.resolveProject(item.project).memory)===currentPersonalKey)ids.push(item.workId);}
            catch{/* A stored project may no longer be configured. */}
          }
          before=page.nextBefore;
        }while(before!==null);
        return ids;
      }});}});
  service.inbox.registerConversation('chat-'+options.workId,options.workId);
  if(!control||options.providerUsage){const close=service.close.bind(service);let closing;service.close=()=>closing??=(async()=>{
    const quotaClose=options.providerUsage?.close();
    try{await close();}finally{try{await quotaClose;}finally{if(!control)await lease.close();}}
  })();}
  return {service,workId:options.workId,conversationId:'chat-'+options.workId,conversations:true,quotaReserve:options.quotaReserve,
    loadRecovery:host.recoveryPath?()=>readHostJson(host.recoveryPath,host.workspaceRoots):undefined};
  }catch(error){try{await options.providerUsage?.close();}finally{try{await service?.close();}finally{if(!control)await lease.close();}}throw error;}
}
function renderEvents(session){
  if(session.service.inputFilePolicy().enabled){
    const pending=(session.eventView??Promise.resolve()).then(async()=>{
      const out=session.output??console.log;let events;
      do{events=await session.service.events(session.conversationId,session.cursor??0);
        for(const event of events){session.cursor=event.sequence;
          if((event.kind==='settled'||event.kind==='source-invalidated')&&event.data.outcome)out(`Mira [${event.data.state}]：${event.data.outcome.message}`);
          if(event.kind==='routed')out(`Mira [routed]：已轉接至對話 ${event.data.route.conversationId}，工作尚未完成。`);
        }
      }while(events.length===100);
    });session.eventView=pending.catch(()=>{});return pending;
  }
  const out=session.output??console.log;let events;
  do{
    events=session.service.inbox.events(session.conversationId,session.cursor??0);
    for(const event of events){session.cursor=event.sequence;
      if(event.kind==='settled')out(`Mira [${event.data.state}]：${event.data.outcome.message}`);
      if(event.kind==='routed')out(`Mira [routed]：已轉接至對話 ${event.data.route.conversationId}，工作尚未完成。`);
    }
  }while(events.length===100);
}
export async function handleServiceLine(session,line){
  const text=line.trim(),out=session.output??console.log;if(!text)return;
  try{
    if(text==='/exit')return 'exit';
    if(text==='/help'){out(help);return;}
    if(text==='/status'){
      const status=await session.service.status(session.workId),items=session.service.inbox.list(session.workId);
      out(`工作版本 ${status.main.binding.revision}；排隊${status.paused?'暫停':'啟用'}；執行中 ${status.running.length}。\n`+
        `最近 ${items.length} 筆：`+items.map(item=>item.state).join('、'));return;
    }
    if(text==='/history'){
      const items=(await session.service.inputs(session.workId,50)).reverse();
      out(items.map(item=>`你：${item.message}\nMira [${item.state}]：${item.outcome?.message??'尚未交付'}`).join('\n\n')||'目前沒有紀錄。');return;
    }
    if(text==='/stop'){await session.service.stopWork(session.workId);await renderEvents(session);out('已停止本機執行並暫停排隊；原要求和未知回條保留。');return;}
    if(text==='/resume'){session.service.resumeWork(session.workId);out('已允許未送出的排隊訊息執行；未知舊請求不重送。');return;}
    if(text==='/amend'){
      const status=await session.service.status(session.workId);
      await session.service.amend(session.workId,status.main.binding.revision);
      const next=await session.service.status(session.workId);
      out(next.main.continuity.excludedRevisions.length
        ?'已更正工作版本；受記憶或規範更新影響的舊內容已隔離，請補充目標與必要限制。未知呼叫仍須核對。'
        :next.main.continuity.redactedTurns?'已更正工作版本，舊記憶原話已隔離，其餘原文會接續；有缺少的條件時 Mira 會再確認。'
        :'已更正工作版本，先前已受理要求會接續；請說明要更正的部分。未知呼叫仍須核對。');return;
    }
    if(text==='/recover'){
      const result=await session.service.recover();await renderEvents(session);
      out(`補回 ${result.recovered.length} 筆正式成果；${result.requeued.length} 筆已確認的新接續階段回到佇列；${result.needsInspection.length} 筆仍需主機核對。本次核對未送出模型請求。`);return;
    }
    if(text==='/reconcile'){
      if(!session.loadRecovery){out('尚未設定主機 recoveryFile；請主機依執行與回條證據建立核對檔。');return;}
      const item=await session.loadRecovery();if(!item.id)throw Error('recovery-target-required');
      await session.service.reconcile(session.workId,item.target,item.id,item.decision);
      await renderEvents(session);out('核對已保存，未重送或重置計次；可查看狀態後更正或繼續新工作。');return;
    }
    if(text.startsWith('/')){out('不認得此指令。'+help);return;}
    // Preserve the retry key and exact original line until the host confirms durable acceptance.
    session.pendingInputs??=new Map();
    if(!session.pendingInputs.has(line))session.pendingInputs.set(line,randomUUID());
    const item=await session.service.submit(session.conversationId,session.pendingInputs.get(line),session.workId,line);
    session.pendingInputs.delete(line);out(`已保存 [${item.state}]，可繼續輸入或使用 /stop。`);
  }catch(error){out(`本次未完成：${error instanceof Error?error.message:String(error)}。${help}`);}
}
export function observeService(session){
  // Render each committed result promptly, even while other input is still executing.
  const show=()=>{const result=renderEvents(session);if(result)void result.catch(()=>session.output?.('紀錄尚待核對，原工作未重送。'));};
  const unsubscribe=session.service.subscribe(show);
  try{show();}catch(error){unsubscribe();throw error;}
  return unsubscribe;
}
export async function runServiceCli(args=process.argv.slice(2)){
  if(!args.length||args.includes('--help')){console.log('Mira service --config <host.json> [--conversation <existing-id>] [--message <text> --request <stable-id>] [--status | --list-conversations]\n'+help);return;}
  const values=new Map();let statusOnly=false,listOnly=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--status'){statusOnly=true;continue;}
    if(args[i]==='--list-conversations'){listOnly=true;continue;}
    if(!['--config','--message','--request','--conversation'].includes(args[i])||!args[i+1]||values.has(args[i]))throw Error('invalid-arguments');
    values.set(args[i],args[++i]);
  }
  if(!values.has('--config'))throw Error('config-required');
  if((statusOnly||listOnly)&&values.has('--message'))throw Error('status-cannot-submit');
  const session={...await openServiceHost(values.get('--config')),cursor:0,output:console.log};
  let terminal,unsubscribe,stopping=false;
  const stop=()=>{
    stopping=true;terminal?.close();
    void session.service.stopWork(session.workId).catch(()=>console.error('停止狀態需要核對；請重開後查看 /status。'));
  };
  process.on('SIGINT',stop);
  try{
    if(listOnly){
      let before;do{const page=session.service.inbox.conversations(before);for(const item of page.items)console.log(JSON.stringify(item));
        before=page.nextBefore;}while(before!==null);return;
    }
    if(values.has('--conversation')){
      const selected=session.service.inbox.conversation(values.get('--conversation'));
      session.workId=selected.workId;session.conversationId=selected.id;
    }
    if(statusOnly){console.log(JSON.stringify({...await session.service.status(session.workId),
      inputs:session.service.inbox.list(session.workId)},null,2));return;}
    const recovery=await session.service.recover();
    if(stopping)return;
    if(recovery.needsInspection.length)console.log(`${recovery.needsInspection.length} 筆未確認輸入保留，請 /status 或 /reconcile。`);
    if(values.has('--message')){
      const item=await session.service.submit(session.conversationId,values.get('--request')??randomUUID(),session.workId,values.get('--message'));
      await session.service.waitForIdle();console.log(JSON.stringify(session.service.inbox.get(item.id),null,2));return;
    }
    unsubscribe=observeService(session);session.service.wake();
    terminal=createInterface({input:process.stdin,output:process.stdout,terminal:!!process.stdin.isTTY});
    terminal.on('SIGINT',stop);
    console.log('Mira service 已開啟。此程序是執行主機；/exit 會停止它。'+help);
    terminal.setPrompt('你：');terminal.prompt();
    for await(const line of terminal){if(await handleServiceLine(session,line)==='exit')break;terminal.prompt();}
  }finally{process.removeListener('SIGINT',stop);unsubscribe?.();terminal?.close();await session.service.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  runServiceCli().catch(error=>{console.error(error.message);process.exitCode=1;});
}

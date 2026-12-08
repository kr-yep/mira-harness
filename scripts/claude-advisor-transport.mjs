import {spawn,execFile} from 'node:child_process';
import {isAbsolute,join} from 'node:path';
import {statSync} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {finalClaudeStreamResult} from './claude-advisor-events.mjs';
import {CLAUDE_ADVISOR_MODEL,claudeAdvisorProfile,parseClaudeAdvisorResult,captureClaudeAdvisorOutput} from './claude-advisor-result.mjs';
import {OwnedAgyProcess} from '../src/runtime/delegation/agy-local-process.ts';

export {CLAUDE_ADVISOR_MODEL,claudeAdvisorProfile};

/** Only desktop/runtime essentials and the owner's native Claude config location cross this boundary. */
export function claudeAdvisorEnvironment(source=process.env) {
  const names=new Set(['systemroot','windir','comspec','path','pathext','temp','tmp','userprofile','home',
    'appdata','localappdata','programdata','programfiles','programfiles(x86)','lang','lc_all','tz','claude_config_dir']);
  return Object.fromEntries(Object.entries(source).filter(([key,value])=>names.has(key.toLowerCase())&&typeof value==='string'));
}

export function claudeAdvisorArguments(model=CLAUDE_ADVISOR_MODEL,thinking=claudeAdvisorProfile(model).thinking,{stream=false}={}) {
  if(thinking!==claudeAdvisorProfile(model).thinking)throw Error('invalid-advisor-effort');
  // Content-classifier fallback is independent of --fallback-model. Refuse
  // instead of changing models; this never weakens the provider's safety checks.
  const settings=JSON.stringify({switchModelsOnFlag:false,availableModels:[model],fallbackModel:[]});
  return ['--print','--output-format',stream?'stream-json':'json',...(stream?['--verbose','--include-partial-messages']:[]),'--model',model,'--effort',thinking,'--settings',settings,
    '--safe-mode','--restricted','--tools','','--disallowedTools','mcp__*',
    '--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--no-session-persistence','--max-turns','1'];
}

export function claudeAdvisorExecutable(value) {
  if(typeof value!=='string'||!isAbsolute(value)||/\.(cmd|bat|ps1)$/i.test(value))throw Error('advisor-native-claude-cli-required');
  try {if(!statSync(value).isFile())throw Error();}
  catch {throw Error('advisor-native-claude-cli-required');}
  return value;
}

const OUTPUT_LIMIT=2*1024*1024;
const errorCode=error=>typeof error?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:null;
/** StartTime is an OS observation, never a relabelled Date.now(). Unknown stays null. */
function creationTime(pid) {
  if(!pid||process.platform!=='win32')return Promise.resolve(null);
  const executable=join(process.env.SystemRoot??'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise(resolve=>execFile(executable,['-NoProfile','-NonInteractive','-Command',
    `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().ToString('o')`],
    {windowsHide:true,timeout:1500,maxBuffer:1024},(error,stdout)=>{
      const value=stdout?.trim();resolve(!error&&/^\d{4}-\d\d-\d\dT/.test(value)?value:null);
    }));
}

/** Model-free child fixtures may call this primitive directly. It never starts a retry. */
export function executeClaudeAdvisorNative(executable,args,{input,signal,cwd,timeoutMs,env,onEvent,heartbeatMs=30000}) {
  if(signal?.aborted)return Promise.resolve({stdout:'',stderr:'',exitCode:null,nativeExecution:{route:'claude-cli',cause:'user-abort',pid:null,processCreateTimeUtc:null,spawnObservedAt:null,closed:true,localState:'not-spawned'}});
  return new Promise(resolve=>{
    const started=Date.now(),child=spawn(executable,args,{cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
    const owned=new OwnedAgyProcess(child),identity=creationTime(child.pid);
    const out=[],err=[];let retained=0,stdoutBytes=0,stderrBytes=0,settled=false,closed=false,exitCode=null,exitSignal=null;
    let cause=null,processErrorCode=null,stopPromise=null,stopReceipt=null,stopRequestedAt=null;
    let observationErrors=0;
    const emit=event=>{try{onEvent?.(event);}catch{observationErrors++;}};
    const decoders={stdout:new StringDecoder('utf8'),stderr:new StringDecoder('utf8')};
    const textEvent=(stream,text)=>{for(let i=0;i<text.length;i+=4096)emit({type:'output',stream,text:text.slice(i,i+4096)});};
    emit({type:'process-start',pid:child.pid??null,timeoutMs,deadlineAt:started+timeoutMs});
    const heartbeat=typeof onEvent==='function'?setInterval(()=>emit({type:'heartbeat',elapsedMs:Date.now()-started,
      stdoutBytes,stderrBytes,localState:owned.status().state}),heartbeatMs):null;
    const finish=async()=>{
      if(settled)return;settled=true;clearTimeout(timer);clearInterval(heartbeat);signal?.removeEventListener('abort',abort);
      for(const stream of ['stdout','stderr'])textEvent(stream,decoders[stream].end());
      if(stopPromise)stopReceipt=await stopPromise;
      const local=stopReceipt??owned.status();
      emit({type:'process-end',cause:cause??'process-exit',closed,exitCode,exitSignal,processErrorCode,
        elapsedMs:Date.now()-started,stdoutBytes,stderrBytes,observationErrors});
      resolve({stdout:Buffer.concat(out).toString('utf8'),stderr:Buffer.concat(err).toString('utf8'),exitCode,
        nativeExecution:{route:'claude-cli',cause:cause??'process-exit',pid:child.pid??null,
          processCreateTimeUtc:await identity,processCreateTimeEvidence:process.platform==='win32'?'OS StartTime when observable':'unavailable',
          spawnObservedAt:started,closed,closeObservedAt:closed?Date.now():null,exitCode,exitSignal,
          timeoutMs,deadlineAt:started+timeoutMs,stopRequestedAt,processErrorCode,
          stdoutBytes,stderrBytes,outputLimitBytes:OUTPUT_LIMIT,observationErrors,localState:local.state,localExecution:local}});
    };
    const stop=why=>{
      if(cause||closed)return;cause=why;stopRequestedAt=Date.now();
      emit({type:'stop-requested',cause:why,stdoutBytes,stderrBytes});
      stopPromise=owned.stop();void stopPromise.then(receipt=>{stopReceipt=receipt;void finish();});
    };
    const abort=()=>stop('user-abort');
    const timer=setTimeout(()=>stop('caller-timeout'),timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    const collect=(dest,kind)=>chunk=>{
      if(kind==='stdout')stdoutBytes+=chunk.length;else stderrBytes+=chunk.length;
      const keep=Math.min(chunk.length,Math.max(0,OUTPUT_LIMIT-retained));
      if(keep){const part=chunk.subarray(0,keep);dest.push(part);retained+=keep;textEvent(kind,decoders[kind].write(part));}
      if(stdoutBytes+stderrBytes>OUTPUT_LIMIT)stop('output-limit');
    };
    child.stdout.on('data',collect(out,'stdout'));child.stderr.on('data',collect(err,'stderr'));
    child.once('error',error=>{processErrorCode=errorCode(error);stop('process-error');});
    child.stdin.on('error',error=>{processErrorCode=errorCode(error);stop('input-error');});
    child.once('close',(code,sig)=>{closed=true;exitCode=code;exitSignal=sig;void finish();});
    if(signal?.aborted)abort();else child.stdin.end(input??'');
  });
}

/** This is a native CLI route; authentication tokens are never extracted from the CLI. */
export function claudeAdvisorConnection(executable,{cwd,execute,environment=process.env,beforeSend,onEvent,model=CLAUDE_ADVISOR_MODEL,thinking=claudeAdvisorProfile(model).thinking}={}) {
  const profile=claudeAdvisorProfile(model);
  if(thinking!==profile.thinking)throw Error('invalid-advisor-effort');
  let observationErrors=0;
  const emit=event=>{try{onEvent?.(event);}catch{observationErrors++;}};
  const invoke=async(args,options={})=>{
    const cli=claudeAdvisorExecutable(executable);
    const request={cwd,timeoutMs:20000,env:claudeAdvisorEnvironment(environment),...options};
    return execute?execute(args,request):executeClaudeAdvisorNative(cli,args,request);
  };
  const readiness=async (signal,timeoutMs=20000)=>{
    try {
      const result=await invoke(['auth','status','--json'],{signal,timeoutMs});
      const evidence=result.nativeExecution?{nativeExecution:{...result.nativeExecution,stage:'readiness'}}:{};
      if(result.nativeExecution?.cause!=='process-exit'&&result.nativeExecution)return {provider:'anthropic',model,transport:'claude-cli',ready:false,authType:'unavailable',...evidence};
      const value=JSON.parse(result.stdout);
      const ready=result.exitCode===0&&value?.loggedIn===true&&value.authMethod==='claude.ai'&&value.apiProvider==='firstParty';
      return {provider:'anthropic',model,transport:'claude-cli',ready,
        authType:ready?'claude.ai':'unavailable',...evidence};
    }catch {return {provider:'anthropic',model,transport:'claude-cli',ready:false,authType:'unavailable'};}
  };
  return {readiness,run:async input=>{
    const started=Date.now();let sent=false;
    const base=()=>({wallMs:Date.now()-started,stdout:'',stderr:'',exitCode:null});
    try {
      if(input.model!==model||input.thinking!==thinking||input.previous||input.conversationId)
        return {...base(),state:'not-started',reason:'advisor-cli-request-not-granted'};
      if(!profile.enabled)return {...base(),state:'not-started',reason:'advisor-cli-model-held'};
      if(!Number.isInteger(input.timeoutMs)||input.timeoutMs<1||input.timeoutMs>1800000)return {...base(),state:'not-started',reason:'advisor-cli-invalid-deadline'};
      const signal=input.signal,deadlineAt=started+input.timeoutMs;
      if(signal?.aborted)return {...base(),state:'not-started',reason:'advisor-cli-user-abort',nativeExecution:{route:'claude-cli',cause:'user-abort',pid:null,closed:true}};
      emit({type:'readiness-start'});
      const auth=await readiness(signal,Math.min(20000,input.timeoutMs));
      emit({type:'readiness-end',ready:auth.ready}); // never forward raw auth stdout/stderr
      if(!auth.ready)return {...base(),state:'not-started',reason:signal?.aborted?'advisor-cli-user-abort':auth.nativeExecution&&auth.nativeExecution.cause!=='process-exit'?'advisor-cli-'+auth.nativeExecution.cause:'advisor-cli-subscription-unavailable',...(auth.nativeExecution?{nativeExecution:auth.nativeExecution}:{})};
      signal?.throwIfAborted();
      if(beforeSend?.(input)!==undefined)throw Error('advisor-cli-presend-rejected');
      if(Date.now()>=deadlineAt)return {...base(),state:'not-started',reason:'advisor-cli-caller-timeout',nativeExecution:{route:'claude-cli',cause:'caller-timeout',pid:null,closed:true}};
      sent=true;
      const stream=typeof onEvent==='function';
      const result=await invoke(claudeAdvisorArguments(model,thinking,{stream}),{input:input.prompt,signal,
        timeoutMs:Math.max(1,deadlineAt-Date.now()),...(stream?{onEvent:emit}:{})});
      const execution=result.nativeExecution?{...result.nativeExecution,
        observationErrors:(result.nativeExecution.observationErrors??0)+observationErrors}:undefined;
      const parseOptions={stderr:result.stderr,exitCode:result.exitCode,wallMs:Date.now()-started,preserveRaw:true,expectedModel:model};
      const parsed=stream?{...parseClaudeAdvisorResult(finalClaudeStreamResult(result.stdout)??'',{...parseOptions,preserveRaw:false}),
        ...captureClaudeAdvisorOutput(result.stdout,result.stderr)}:parseClaudeAdvisorResult(result.stdout,parseOptions);
      emit({type:'validation',state:parsed.state,reason:parsed.reason??null,
        reportedModels:parsed.reportedModels??(parsed.reportedModel?[parsed.reportedModel]:[]),
        validationIssues:parsed.validationIssues??[],safetyStops:parsed.safetyStops??0});
      if(execution)execution.observationErrors=(result.nativeExecution.observationErrors??0)+observationErrors;
      if(execution&&execution.cause!=='process-exit')return {...parsed,state:'unconfirmed',reason:'advisor-cli-'+execution.cause,nativeExecution:execution};
      const validation=parsed.state==='completed'?'result-validated':parsed.reason==='parse_error'?'malformed-result':'result-validation';
      return {...parsed,nativeExecution:{...(execution??{route:'claude-cli',pid:null,processCreateTimeUtc:null}),cause:parsed.exitCode!==0?'process-exit':validation,validationReason:parsed.reason??null}};
    }catch(error){return {...base(),state:sent?'unconfirmed':'not-started',
      reason:input.signal?.aborted?'advisor-cli-user-abort':sent?'advisor-cli-process-error':'advisor-cli-presend-rejected',
      nativeExecution:{route:'claude-cli',cause:input.signal?.aborted?'user-abort':sent?'process-error':'presend-rejected',pid:null,processErrorCode:errorCode(error)}};}
  }};
}

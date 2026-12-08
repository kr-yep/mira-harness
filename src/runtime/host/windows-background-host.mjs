import {execFile} from 'node:child_process';
import {join,dirname,isAbsolute,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';

/** Starts a helper that must outlive the host (the page's Main switch stops the host it was started from).
 * Uses the same broker as the host launch; resolves once the broker says the process was created, without waiting for it. */
export async function launchWindowsIndependent({args,cwd,log,launch=promisify(execFile)}) {
  const payload=Buffer.from(JSON.stringify({executable:process.execPath,args,cwd,log})).toString('base64');
  const result=await launch(join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('../../../scripts/windows-host-broker.ps1',import.meta.url)),'-Payload',payload],
    {windowsHide:true,timeout:60000,maxBuffer:4096});
  let receipt;try{receipt=JSON.parse(result.stdout);}catch{return {state:'startup-unconfirmed'};}
  return Number.isSafeInteger(receipt?.pid)&&receipt.independent===true?{state:'started',pid:receipt.pid}:{state:'startup-unconfirmed'};
}
/** Windows daemon launch only. Worker sandboxes retain their original Job containment. */
export async function launchWindowsBackgroundHost({args,cwd,log,status,launch=promisify(execFile),now=Date.now,pause=delay,probe=pid=>process.kill(pid,0)}) {
  const payload=Buffer.from(JSON.stringify({executable:process.execPath,args,cwd,log})).toString('base64');
  let output,receipt;
  try {
    const result=await launch(join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('../../../scripts/windows-host-broker.ps1',import.meta.url)),'-Payload',payload],
      {windowsHide:true,timeout:60000,maxBuffer:4096});
    output=result.stdout;
  } catch(error) {
    // Timeout may be after CreateProcess. Do not infer that nothing started or retry.
    if(error.code==='ENOENT')throw Error('host-start-failed:windows-launcher-unavailable');
    // Only a structured PRE-create receipt proves launch did not happen. Never echo raw stderr.
    if(!error.killed&&!error.signal){
      let failure;try{failure=JSON.parse(error.stderr?.trim());}catch{}
      if(failure?.kind==='windows-host-launch-failed'&&failure.phase==='pre-create'&&
        /^(?:host-background-create-failed:\d+|host-broker-create-failed:\d+|host-broker-preparation-failed|host-log-open-failed|unsafe-host-log|host-command-too-long|invalid-host-launch|host-launch-preparation-failed)$/.test(failure.reason))
        throw Error('host-start-failed:'+failure.reason);
    }
    return {state:'startup-unconfirmed',log};
  }
  try{receipt=JSON.parse(output);}catch{return {state:'startup-unconfirmed',log};}
  if(receipt?.state==='startup-unconfirmed')return {state:'startup-unconfirmed',log,
    ...(typeof receipt.launchReceipt==='string'&&isAbsolute(receipt.launchReceipt)&&dirname(receipt.launchReceipt)===dirname(log)&&
      /^\.host-launch-[a-f0-9-]{36}\.json$/.test(basename(receipt.launchReceipt))?{launchReceipt:receipt.launchReceipt}:{})};
  if(!receipt||typeof receipt!=='object'||!Number.isSafeInteger(receipt.pid)||receipt.pid<=0||receipt.independent!==true)
    return {state:'startup-unconfirmed',log};
  // Runtime admission can take longer while the machine is busy. Observe the
  // original launch for a minute; expiry remains unknown and never retries it.
  const deadline=now()+60000;
  while(now()<deadline){
    let current;
    try{current=await status();}catch(error){
      if(['ECONNRESET','EPIPE'].includes(error.code)||['host-control-timeout','host-control-response-incomplete'].includes(error.message)){
        await pause(100);continue;
      }
      throw error;
    }
    if(current.state!=='offline'){
      if(current.pid===receipt.pid&&current.state==='running')return {...current,log};
    }
    if(current.pid!==receipt.pid){
      // A competing lease does not prove this child has attempted acquisition yet.
      // Keep observing it before reporting failure: otherwise a caller can stop the
      // winner while our delayed child is still able to acquire the released lease.
      // PID liveness is not identity and never authorizes a stop/replay; only the authenticated pipe establishes readiness.
      try{probe(receipt.pid);}catch(error){if(error.code==='ESRCH')throw Error(current.state==='offline'?'host-start-failed; see '+log:'host-already-running-or-unavailable');}
    }
    await pause(100);
  }
  return {state:'startup-unconfirmed',pid:receipt.pid,log};
}

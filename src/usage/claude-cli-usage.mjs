import {spawn,execFile} from 'node:child_process';
import {isAbsolute} from 'node:path';

function stopUsageProcess(child){
  // Only this owned, still-running child; no broad process-name or stale-PID kill.
  if(process.platform==='win32'&&child.pid&&child.exitCode===null){
    execFile('C:/Windows/System32/taskkill.exe',['/PID',String(child.pid),'/T','/F'],
      {windowsHide:true,timeout:3000},error=>{if(error&&child.exitCode===null)child.kill();});
  }else child.kill();
}

/** Native CLI control channel only: no user message, model request, tools or transcript scan.
 * The CLI owns credential renewal. get_usage is experimental; unknown schemas fail closed. */
export async function queryClaudeCliUsage({executable,prefixArgs=[],signal,spawnProcess=spawn,terminateProcess=stopUsageProcess,timeoutMs=45000}={}){
  if(!isAbsolute(executable??'')||!Array.isArray(prefixArgs)||prefixArgs.some(x=>typeof x!=='string')||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>45000)
    throw Error('claude-usage-config');
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(executable,[...prefixArgs,'-p','--input-format','stream-json','--output-format','stream-json','--verbose',
      '--safe-mode','--restricted','--no-session-persistence','--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
      '--settings',JSON.stringify({disableAllHooks:true,switchModelsOnFlag:false,fallbackModel:[]})],
      {windowsHide:true,stdio:['pipe','pipe','pipe'],shell:false});
    let buffer='',bytes=0,phase='initialize',answer,failed=false,settled=false;
    let stopRequested=false;
    const stop=()=>{if(stopRequested)return;stopRequested=true;try{terminateProcess(child);}catch{/* Observation stays unavailable. */}};
    const error=()=>{if(settled)return;failed=true;stop();child.stdin?.destroy();child.stdout?.destroy();child.stderr?.destroy();child.unref?.();close();};
    const deadline=setTimeout(error,timeoutMs);
    const close=()=>{if(settled)return;settled=true;clearTimeout(deadline);signal?.removeEventListener('abort',error);
      if(answer!==undefined&&!failed)resolve(answer);else reject(Error('claude-usage-control-unavailable'));};
    child.once('error',()=>{failed=true;close();});child.once('close',close);signal?.addEventListener('abort',error,{once:true});
    if(!child.stdin||!child.stdout||!child.stderr){error();close();return;}
    const send=(id,request)=>child.stdin.write(JSON.stringify({type:'control_request',request_id:id,request})+'\n');
    const pipeError=()=>{if(phase!=='closing'||answer===undefined)error();};
    child.stdin.on('error',pipeError);child.stdout.on('error',pipeError);child.stderr.on('error',pipeError);
    child.stderr.on('data',chunk=>{bytes+=Buffer.byteLength(chunk);if(bytes>262144)error();});
    child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{
      if(failed)return;bytes+=Buffer.byteLength(chunk);if(bytes>262144){error();return;}buffer+=chunk;
      let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(!line.trim())continue;
        let p;try{p=JSON.parse(line);}catch{error();return;}
        if(p.type==='assistant'||p.type==='result'||p.type==='control_request'){error();return;}
        if(p.type!=='control_response')continue;
        const r=p.response;if(r?.subtype!=='success'){error();return;}
        if(phase==='initialize'&&r.request_id==='usage-init'){phase='usage';send('usage-read',{subtype:'get_usage',skip_behaviors:true});}
        else if(phase==='usage'&&r.request_id==='usage-read'){phase='closing';answer=r.response;child.stdin.end();stop();}
        else {error();return;}
      }
    });
    if(signal?.aborted){error();return;}send('usage-init',{subtype:'initialize',hooks:{}});
  });
}

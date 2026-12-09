import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);

/**
 * Read only the installed Pi credential selected by the caller. Keep stdout in memory.
 * @param {string} piCli
 * @param {string} provider
 * @param {{model?:string,noRefresh?:boolean,signal?:AbortSignal,execute?:(args:string[],signal?:AbortSignal)=>Promise<{stdout:string}>}} [options]
 */
export async function runPiAuthCheck(piCli,provider,{model,noRefresh=true,signal,execute}={}){
  const args=['auth','check','--provider',provider,...(model===undefined?[]:['--model',model]),'--json','--credentials'];
  if(noRefresh)args.push('--no-refresh');
  const {stdout}=await (execute?execute(args,signal):exec(process.execPath,[piCli,...args],{
    windowsHide:true,timeout:20000,maxBuffer:65536,signal,env:{...process.env,PI_TELEMETRY:'0'}
  }));
  const result=JSON.parse(stdout);signal?.throwIfAborted();
  if(result?.status!=='ready'||result.provider!==provider||typeof result.credentials!=='string')throw Error('pi-auth-check-unavailable');
  return result;
}

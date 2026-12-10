import {spawn} from 'node:child_process';
import {openSync,closeSync,mkdirSync,lstatSync,realpathSync,fstatSync,constants} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {loadMainHost,readHostJson} from '../src/runtime/host/main-host.mjs';
import {hostControlToken,requestHostControl} from '../src/runtime/host/host-control.mjs';
import {validateExternalOrigin} from '../src/runtime/host/web-service.ts';
import {validateKeepAwake} from '../src/runtime/host/keep-awake.mjs';
import {launchWindowsBackgroundHost} from '../src/runtime/host/windows-background-host.mjs';

function argumentsFor(args){
  const values=new Map();
  let allowLocalOrigin=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--allow-local-origin'){
      if(allowLocalOrigin)throw Error('invalid-arguments');
      allowLocalOrigin=true;continue;
    }
    if(!['--config','--access-file','--port','--external-origin','--keep-awake','--model-profile'].includes(args[i])||!args[i+1]||values.has(args[i]))throw Error('invalid-arguments');
    values.set(args[i],args[++i]);
  }
  if(allowLocalOrigin&&!values.has('--external-origin'))throw Error('allow-local-origin-requires-external-origin');
  if(!values.has('--config')||!values.has('--access-file'))throw Error('config-and-access-file-required');
  if(values.has('--external-origin'))validateExternalOrigin(values.get('--external-origin'));
  validateKeepAwake(values.get('--keep-awake')??'system');
  if(values.has('--port')){const port=Number(values.get('--port'));if(!Number.isInteger(port)||port<0||port>65535)throw Error('invalid-web-port');}
  values.set('--config',resolve(values.get('--config')));values.set('--access-file',resolve(values.get('--access-file')));
  if(values.has('--model-profile'))values.set('--model-profile',resolve(values.get('--model-profile')));
  return {values,allowLocalOrigin};
}
async function context(values){
  const {options,workspaceRoots}=await loadMainHost(values.get('--config'));
  const access=await readHostJson(values.get('--access-file'),workspaceRoots);
  return {directory:options.directory,token:hostControlToken(access.code)};
}

export async function manageHost(command,args){
  if(!['start','status','stop'].includes(command))throw Error('invalid-host-command');
  const {values,allowLocalOrigin}=argumentsFor(args),{directory,token}=await context(values);
  const current=await requestHostControl(directory,token);
  if(command==='status')return current;
  if(command==='stop'){
    if(current.state==='offline')return current;
    const transient=error=>['ECONNRESET','EPIPE'].includes(error.code)||['host-control-response-incomplete','host-control-timeout'].includes(error.message);
    let accepted=false;
    try{await requestHostControl(directory,token,'stop',current.instanceId);accepted=true;}catch(error){if(!transient(error))throw error;}
    const deadline=Date.now()+15000;
    while(Date.now()<deadline){
      await delay(100);let next;
      try{next=await requestHostControl(directory,token);}catch(error){if(transient(error))continue;throw error;}
      if(next.state==='offline')return {state:'stopped',instanceId:current.instanceId};
      if(next.instanceId!==current.instanceId)return {state:'stopped',instanceId:current.instanceId,replacementRunning:true};
      if(next.state==='stopping')accepted=true;
    }
    return {state:accepted?'stopping':'stop-unconfirmed',instanceId:current.instanceId,note:'Shutdown is still pending; no process was force-killed.'};
  }
  if(current.state!=='offline')return {...current,alreadyRunning:true};
  mkdirSync(directory,{recursive:true});const log=join(realpathSync(directory),'host.log');
  const stat=lstatSync(log,{throwIfNoEntry:false});
  if(stat&&(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1))throw Error('unsafe-host-log');
  const webArgs=[fileURLToPath(new URL('./web.mjs',import.meta.url)),...[...values].flat(),...(allowLocalOrigin?['--allow-local-origin']:[])];
  if(process.platform==='win32')return launchWindowsBackgroundHost({
    args:webArgs,
    cwd:fileURLToPath(new URL('..',import.meta.url)),log,status:()=>requestHostControl(directory,token),
  });
  const output=openSync(log,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);let child;
  try{const opened=fstatSync(output);if(!opened.isFile()||opened.nlink!==1)throw Error('unsafe-host-log');
    child=spawn(process.execPath,webArgs,
    {cwd:fileURLToPath(new URL('..',import.meta.url)),detached:true,windowsHide:true,stdio:['ignore',output,output,'ipc']});}
  finally{closeSync(output);}
  // The IPC receipt confirms readiness. Timeout is unknown startup, never a reason to spawn a replacement.
  const result=await new Promise((done,reject)=>{
    let settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);child.removeListener('message',message);child.removeListener('exit',exit);
      if(child.connected)child.disconnect();child.unref();error?reject(error):done(value);};
    const timer=setTimeout(()=>finish(null,{state:'startup-unconfirmed',pid:child.pid,log}),15000);
    const message=value=>{if(value?.miraHost==='ready')finish(null,{state:'running',pid:child.pid,instanceId:value.instanceId,origin:value.origin,log});
      else if(value?.miraHost==='failed')finish(Error(value.error));};
    const exit=code=>finish(Error('host-start-failed:'+code+'; see '+log));
    child.on('message',message);child.once('exit',exit);child.on('error',error=>finish(error));
  });
  return result;
}
export async function runHostCli(args=process.argv.slice(2)){
  if(!args.length||args.includes('--help')){console.log('Mira host start|status|stop --config <host.json> --access-file <access.json> [--port 8787] [--external-origin https://host.tailnet.ts.net [--allow-local-origin]] [--keep-awake system|working|service]\nstart 在背景執行；status 唯讀；stop 等待正常結算，不按 PID 強制結束。沒有排程或自動重啟。');return;}
  console.log(JSON.stringify(await manageHost(args[0],args.slice(1)),null,2));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))runHostCli().catch(error=>{console.error(error.message);process.exitCode=1;});

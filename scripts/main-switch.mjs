import {appendFileSync,copyFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readProfile,switchHost,selectHostManager,localMain,hostArgs} from './manual-host.mjs';
import {switchMainRoute} from './main-route.mjs';
import {manageLocalModelService,localModelProfile} from './local-model-service.mjs';

/** Started detached by the web host when the owner picks another Main in the page (2026-12-02).
 * Stops the host, switches the Main, and starts the host again in the same mode. If the new Main does not start,
 * the previous profile is put back and the host starts with the Main it had. Each step is one line in the log. */
export async function runMainSwitch(path,route,mode,log,{manage,start=switchHost,qwen=manageLocalModelService,switchRoute=switchMainRoute,choice}={}){
  const say=entry=>{try{appendFileSync(log,JSON.stringify({at:new Date().toISOString(),route,...entry})+'\n');}catch{/* the log is only for the page */}};
  const remote=mode==='remote';let p=readProfile(path);
  manage??=await selectHostManager(p);
  const wasLocal=localMain(p),modelService=localModelProfile(p)?()=>qwen('status',p):undefined;
  say({state:'switching'});
  let result;
  try{result=await switchRoute(path,p,route,{manage,hostArgs:hostArgs(p),confirmStop:async()=>true,modelService,...(choice?{choice}:{})});}
  catch(error){
    say({state:'refused',error:String(error?.message??error)});
    // A refusal can come before or after the stop; bring the host back with the Main it had.
    const status=await manage('status',hostArgs(p));
    if(status.state==='offline'||status.state==='stopped')await start(p,remote,manage);
    return {state:'refused'};
  }
  p=readProfile(path);
  if(wasLocal&&!localMain(p)&&localModelProfile(p)){try{await qwen('stop',p);}catch{/* the card is released on the next start at the latest */}}
  try{await start(p,remote,manage);say({state:'running'});return {state:'running'};}
  catch(error){
    say({state:'start-failed',error:String(error?.message??error)});
    // Put back what the switch changed: the launcher profile and any Main config a picked model was written into.
    if(result.profileBackup)copyFileSync(result.profileBackup,path);
    for(const {from,to} of result.restore??[])copyFileSync(from,to);
    p=readProfile(path);
    await start(p,remote,manage);say({state:'restored'});return {state:'restored'};
  }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [path,route,mode,log,model,effort]=process.argv.slice(2);
  runMainSwitch(resolve(path),route,mode,resolve(log),model&&effort?{choice:{model,effort}}:{}).catch(error=>{
    try{appendFileSync(resolve(log),JSON.stringify({at:new Date().toISOString(),route,state:'failed',error:String(error?.message??error)})+'\n');}catch{}
    process.exitCode=1;});
}

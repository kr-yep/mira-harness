import {readFileSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {manageLocalModelService,localModelReady,OTHER_LAUNCHER,localModelProfile,resolveBackendName} from './local-model-service.mjs';
import {IdleModelRelease} from '../src/runtime/host/model-idle.ts';

// OTHER_LAUNCHER is the one refusal that means "another launcher runs a verified Qwen": manageLocalModelService throws it
// only after the no-egress topology check passed. Any other refusal (replaced containers, wrong network, lease,
// unconfirmed restore) must surface, never fall back to whatever is running (review 2026-11-29).
export function qwenControl(p,manage=manageLocalModelService,{probe=localModelReady,pause=ms=>new Promise(r=>setTimeout(r,ms)),now=Date.now}={}){
  return {
    // A loopback readiness check only: no lease, no container changes. Used while another launcher owns the model.
    ready:()=>probe(p),
    async start(){
      try{await manage('start',p);}
      catch(error){
        if(error?.message!==OTHER_LAUNCHER)throw error;
        // That launcher may still be loading the model: wait for it to answer, within the service's own 10-minute limit.
        const deadline=now()+10*60_000;
        for(;;){try{await probe(p);return;}catch(failure){if(failure?.permanent||now()>=deadline)throw failure;}await pause(5000);}
      }
    },
    // false: this host's receipt does not own the running model, so it is left running.
    async stop(){return (await manage('stop',p))?.state!=='not-owned';},
  };
}
// Host-owned idle release of the local Qwen Main (owner 2026-11-22: running while Mira is in use, not resident).
// The launcher passes its own profile; only a profile that owns the Qwen service and a local-openai Main enable this.
export function openModelIdle(profilePath,configPath,service,{manage=manageLocalModelService,log=console.log}={}){
  const p=JSON.parse(readFileSync(resolve(profilePath),'utf8'));
  const same=(a,b)=>process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b);
  if(typeof p.config!=='string'||!same(p.config,configPath))throw Error('model-profile-config-mismatch');
  const svc=localModelProfile(p);
  if(!svc||resolveBackendName(svc)==='external'||!svc.stateFile)return undefined;
  const config=JSON.parse(readFileSync(resolve(configPath),'utf8'));
  if(config.grant?.provider!=='local-openai')return undefined;
  const idle=new IdleModelRelease(qwenControl(p,manage),{busy:()=>service.activeWorkCount>0||service.localWorkersRunning>0,
    stateFile:join(dirname(svc.stateFile),'mira-idle-gaps.json'),
    onState:state=>{log(`本機模型：${{running:'執行中',stopping:'正在讓出顯示卡',stopped:'已休息，顯示卡已讓出',starting:'正在叫醒',failed:'狀態異常'}[state]}`);
      service.localModelChanged();}});
  const detach=service.attachLocalModel({ready:()=>idle.activity(),settled:()=>idle.settled(),get state(){return idle.state;}});
  return {idle,close(){detach();idle.close();}};
}

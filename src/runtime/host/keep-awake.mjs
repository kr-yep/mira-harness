import {spawn} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

export function validateKeepAwake(mode){
  if(!['system','working','service'].includes(mode))throw Error('invalid-keep-awake-mode');return mode;
}

/** One host-owned helper; stdin EOF scopes the kernel request to its parent lifetime. No permanent power settings. */
export async function openPowerHelper(){
  if(process.platform!=='win32')throw Error('keep-awake-requires-windows');
  const exe=fileURLToPath(new URL('../../../target/release/Mira.exe',import.meta.url));
  const options={windowsHide:true,stdio:['pipe','pipe','pipe']};
  let child;
  if(existsSync(exe)){
    child=spawn(exe,['--keep-awake'],options);
  }else{
    const executable=join(process.env.SystemRoot??'C:/Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const source=readFileSync(new URL('../../../scripts/keep-awake.ps1',import.meta.url),'utf8');
    child=spawn(executable,['-NoLogo','-NoProfile','-NonInteractive','-Command',source],options);
  }
  let waiter,failure,closed=false,closing=false,tail='';
  const fail=error=>{failure??=error;if(waiter){const pending=waiter;waiter=undefined;clearTimeout(pending.timer);pending.reject(failure);}};
  // Bound retained diagnostics; never copy raw helper output into the browser.
  child.stderr.setEncoding('utf8');child.stderr.on('data',text=>{tail=(tail+text).slice(-2000);});
  child.once('error',()=>fail(Error('power-helper-unavailable')));
  child.stdin.on('error',()=>fail(Error('power-helper-pipe-failed')));
  const exited=new Promise(resolve=>child.once('close',code=>{closed=true;fail(Error('power-helper-exited'));resolve(code);}));
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
    if(waiter&&line===waiter.expected){const pending=waiter;waiter=undefined;clearTimeout(pending.timer);pending.resolve();}
    else if(!closing){fail(Error('power-helper-protocol-error'));child.kill();}
  });
  const expect=expected=>new Promise((resolve,reject)=>{
    if(failure){reject(failure);return;}
    if(waiter){reject(Error('power-helper-busy'));return;}
    const timer=setTimeout(()=>{fail(Error('power-helper-timeout'));child.kill();},10000);
    waiter={expected,resolve,reject,timer};
  });
  const close=async()=>{
    if(closed)return;closing=true;child.stdin.end();
    const timer=setTimeout(()=>child.kill(),3000);
    try{await exited;}finally{clearTimeout(timer);lines.close();}
  };
  try{await expect('ready');}catch(error){await close();throw error;}
  return {pid:child.pid,
    async set(active){if(closing||closed)throw Error('power-helper-closed');const command=active?'on':'off',ack=expect(command);child.stdin.write(command+'\n');await ack;},
    healthy:()=>!failure&&!closed,
    diagnostics:()=>tail,
    close,
  };
}

export async function manageKeepAwake(mode,service,open=openPowerHelper){
  validateKeepAwake(mode);
  if(mode==='system')return {status:()=>({mode,state:'system'}),close:async()=>{}};
  const helper=await open();let desired=false,applied=false,closing=false,error,chain=Promise.resolve();
  const status=()=>({mode,state:error||!helper.healthy()?'unavailable':applied?'requested':'idle'});
  const update=()=>{
    desired=mode==='service'||service.activeWorkCount>0;
    chain=chain.then(async()=>{if(closing||error||desired===applied)return;
      try{const next=desired;await helper.set(next);applied=next;}catch{error=true;await helper.close();}
    });
  };
  const unsubscribe=service.subscribe(update);update();await chain;
  if(error){unsubscribe();await helper.close();throw Error('keep-awake-activation-failed');}
  return {status,flush:()=>chain,close:async()=>{closing=true;unsubscribe();await chain;await helper.close();applied=false;}};
}

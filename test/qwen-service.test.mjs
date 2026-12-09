import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawn} from 'node:child_process';import {once} from 'node:events';
import {keepAlive,manageQwenService} from '../scripts/qwen-service.mjs';
import {acquireHostControl} from '../src/runtime/host/host-control.mjs';
const network={Name:'qwen-vllm-internal',Internal:true};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'mira-qwen-service-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const p={config:join(dir,'host.json'),qwenService:{distribution:'Ubuntu-24.04',stateFile:join(dir,'service.json')}};
 const config={grant:{provider:'local-openai',model:'Qwen3.8-27B'},localMain:{baseUrl:'http://127.0.0.1:18020/v1',server:{servedModel:'qwen3.8-27b',apiKeyFile:join(dir,'key')}}};
 writeFileSync(p.config,JSON.stringify(config));writeFileSync(config.localMain.server.apiKeyFile,'fixture-key');
 const names=['qwen-vllm','qwen-vllm-proxy','home-vlm-vlm-1'];
 const containers=names.map((name,i)=>({Id:'container-'+i,Name:'/'+name,State:{Running:i===2,Status:i===2?'running':'exited'},
  NetworkSettings:{Networks:{'qwen-vllm-internal':{}}},HostConfig:{PortBindings:i===1?{'80/tcp':[{HostIp:'127.0.0.1',HostPort:'18020'}]}:{}}}));
 const calls=[],wslCalls=[],keeperOptions=[],hooks={};let locked=false;
 const execute=async(exe,args)=>{assert.ok(locked,'inventory and mutations must happen under lease');
  assert.equal(exe,'wsl.exe');wslCalls.push(args);hooks.wsl?.(args);
  if(args[2]==='-u'){assert.equal(args[3],'root');args=[...args.slice(0,2),...args.slice(4)];}
  if(args[3]==='bash'){assert.equal(args[2],'--exec','the launcher runs without shell parsing');calls.push(['create',...args.slice(4)]);
   if(hooks.create)return hooks.create();for(const i of [0,1]){Object.assign(containers[i],{gone:false,Id:'created-'+i});
   assert.equal(containers[2].State.Running&&!containers[2].gone,false,'no GPU overlap');containers[i].State.Running=true;containers[i].State.Status='running';}return {stdout:''};}
  const a=args.slice(4);calls.push(a);
  if(a[0]==='ps')return {stdout:containers.filter(c=>!c.gone).map(c=>c.Name.slice(1)).join('\n')+'\n'};
  if(a[0]==='inspect'&&hooks.inspectFail){hooks.inspectFail--;throw Error('Error: No such object');}
  if(a[0]==='inspect'){const want=a.slice(1);assert.ok(want.every(n=>containers.some(c=>!c.gone&&c.Name==='/'+n)),'inspect only existing containers');
   return {stdout:JSON.stringify(containers.filter(c=>want.includes(c.Name.slice(1))))};}
  if(a[0]==='network')return {stdout:JSON.stringify([network])};
  if(a[0]==='start'||a[0]==='stop')for(const name of a.filter(v=>names.includes(v))){const i=names.indexOf(name);
   if(a[0]==='start')assert.ok(i===2?!containers[0].State.Running&&!containers[1].State.Running:!containers[2].State.Running,'no GPU overlap');
   containers[i].State.Running=a[0]==='start';containers[i].State.Status=a[0]==='start'?'running':'exited';}
  return {stdout:''};};
 const dependencies={execute,acquire:async()=>{assert.equal(locked,false);locked=true;return {close:async()=>{locked=false;}};},
  probe:async()=>{assert.ok(containers[0].State.Running&&containers[1].State.Running);},keeper:async(container,_s,prior,options)=>{calls.push(['keeper',container]);keeperOptions.push([container,options]);return {pid:123,container,startedAt:'fixture',prior:prior?.pid};},pause:async()=>{}};
 const save=phase=>writeFileSync(p.qwenService.stateFile,JSON.stringify({phase,ids:containers.map(c=>c.Id),restoreGemma:true}));
 const script=join(dir,'start-vllm.patched.sh');writeFileSync(script,'');
 const withScript={...p,qwenService:{...p.qwenService,createScript:script}};
 const mapped=script.replace(/\\/g,'/').replace(/^([A-Za-z]):\//,(_,d)=>'/mnt/'+d.toLowerCase()+'/');
 const events=()=>readFileSync(p.qwenService.stateFile+'.events.jsonl','utf8').trim().split('\n').map(l=>JSON.parse(l));
 return {dir,p,config,containers,calls,wslCalls,keeperOptions,hooks,dependencies,save,withScript,mapped,events,read:()=>JSON.parse(readFileSync(p.qwenService.stateFile)),setLocked:v=>{locked=v;}};
}
test('owned startup and shutdown stop the other GPU model first and preserve lifecycle events',async t=>{
 const f=fixture(t);assert.equal((await manageQwenService('start',f.p,f.dependencies)).state,'ready');
 assert.deepEqual(f.calls.filter(a=>['start','stop'].includes(a[0])),[['stop','--time','30','home-vlm-vlm-1'],['start','qwen-vllm'],['start','qwen-vllm-proxy']]);
 assert.equal(f.read().restoreGemma,true);assert.equal((await manageQwenService('stop',f.p,f.dependencies)).gemmaRestored,true);
 assert.equal(f.read().phase,'closed');assert.equal(f.containers[2].State.Running,true);
 assert.ok(readFileSync(f.p.qwenService.stateFile+'.events.jsonl','utf8').trim().split('\n').length>=5);
});
test('Gemma becoming running before lease acquisition is observed before any start',async t=>{
 const f=fixture(t);f.containers[2].State.Running=false;
 f.dependencies.acquire=async()=>{f.containers[2].State.Running=true;f.setLocked(true);return {close:async()=>f.setLocked(false)};};
 await manageQwenService('start',f.p,f.dependencies);assert.equal(f.read().restoreGemma,true);
 assert.deepEqual(f.calls.find(a=>a[0]==='stop'),['stop','--time','30','home-vlm-vlm-1']);
});
test('identical stopped containers resume an interrupted owned service without loading Gemma',async t=>{
 const f=fixture(t);f.save('ready');f.containers.forEach(c=>{c.State.Running=false;});
 await manageQwenService('start',f.p,f.dependencies);assert.equal(f.read().restoreGemma,true);
 assert.equal(f.calls.some(a=>a[0]==='start'&&a.includes('home-vlm-vlm-1')),false);
});
test('all three running is refused without mutation; replaced identities and pending restore stay blocked',async t=>{
 const f=fixture(t);f.save('ready');f.containers.forEach(c=>{c.State.Running=true;});
 await assert.rejects(manageQwenService('start',f.p,f.dependencies),/同時執行/);
 assert.equal(f.calls.some(a=>['start','stop','keeper'].includes(a[0])),false);
 f.containers.forEach(c=>{c.State.Running=false;});f.containers[0].Id='replacement';
 await assert.rejects(manageQwenService('start',f.p,f.dependencies),/容器已更換/);
 f.containers[0].Id='container-0';f.save('restoring');
 await assert.rejects(manageQwenService('start',f.p,f.dependencies),/恢復尚未確認/);
});
test('relative ownership paths and cloud Main configuration fail before Docker calls',async t=>{
 const f=fixture(t);
 await assert.rejects(manageQwenService('start',{...f.p,qwenService:{...f.p.qwenService,stateFile:'relative.json'}},f.dependencies),/invalid-qwen/);
 f.config.grant.provider='anthropic';writeFileSync(f.p.config,JSON.stringify(f.config));
 await assert.rejects(manageQwenService('start',f.p,f.dependencies),/unexpected-local-model/);assert.equal(f.calls.length,0);
});
test('contention makes no Docker calls; a failed readiness releases the actual kernel lease',async t=>{
 const f=fixture(t);
 await assert.rejects(manageQwenService('start',f.p,{...f.dependencies,acquire:async()=>{throw Error('busy');}}),/服務紀錄/);assert.equal(f.calls.length,0);
 f.dependencies.acquire=async key=>{const lease=await acquireHostControl(key);f.setLocked(true);return {close:async()=>{f.setLocked(false);await lease.close();}};};
 await assert.rejects(manageQwenService('start',f.p,{...f.dependencies,probe:async()=>{throw Object.assign(Error('cancelled'),{permanent:true});}}),/cancelled/);
 assert.equal(f.read().phase,'starting');const lease=await acquireHostControl(f.p.qwenService.stateFile+'.lease');await lease.close();
 await manageQwenService('stop',f.p,f.dependencies);assert.equal(f.read().phase,'closed');
});
test('closing the launcher during readiness releases ownership lock and the same running service can reopen',async t=>{
 const f=fixture(t);f.save('ready');f.containers[0].State.Running=true;f.containers[1].State.Running=true;f.containers[2].State.Running=false;
 const moduleUrl=new URL('../scripts/qwen-service.mjs',import.meta.url).href;
 const script=`import {manageQwenService} from ${JSON.stringify(moduleUrl)};
 const containers=${JSON.stringify(f.containers)},p=${JSON.stringify(f.p)};
 await manageQwenService('start',p,{execute:async(_e,args)=>({stdout:args[4]==='ps'?containers.map(c=>c.Name.slice(1)).join('\\n'):JSON.stringify(args[4]==='network'?[${JSON.stringify(network)}]:containers)}),
 keeper:async()=>({pid:1,container:'qwen-vllm',startedAt:'fixture'}),probe:async()=>{process.send({waiting:true});await new Promise(()=>{});}});`;
 const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
 let stderr='';child.stderr.on('data',c=>{stderr+=c;});t.after(()=>{if(child.exitCode===null)child.kill();});
 const started=await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw Error(stderr||'child exited');})]);assert.equal(started[0].waiting,true);
 await assert.rejects(manageQwenService('start',f.p,{...f.dependencies,acquire:acquireHostControl}),/服務紀錄/);assert.equal(f.calls.length,0);
 const exited=once(child,'exit');child.kill();await exited;
 f.dependencies.acquire=async key=>{const lease=await acquireHostControl(key);f.setLocked(true);return {close:async()=>{f.setLocked(false);await lease.close();}};};
 const result=await manageQwenService('start',f.p,f.dependencies);assert.equal(result.reused,true);assert.equal(f.read().phase,'ready');
 assert.equal(f.calls.filter(a=>a[0]==='keeper').length,1);assert.equal(f.calls.some(a=>a[0]==='start'),false);
});
test('a stale receipt whose pair is gone is closed with its reason, and a missing pair is created by the shared launcher',async t=>{
 // The 2026-11-26 live state: receipt still "ready" with 11/16 ids, Qwen pair removed by delegate, Gemma retired.
 const f=fixture(t);f.save('ready');f.containers.forEach(c=>{c.gone=true;c.State.Running=false;});
 await assert.rejects(manageQwenService('start',f.p,f.dependencies),/沒有建立腳本/);
 assert.equal(f.calls.some(a=>['start','stop','create','keeper'].includes(a[0])),false);
 const p=f.withScript;
 const result=await manageQwenService('start',p,f.dependencies);assert.deepEqual(result,{state:'ready',reused:false});
 assert.deepEqual(f.calls.find(a=>a[0]==='create'),['create',f.mapped,'plain']);
 assert.equal(f.calls.some(a=>a[0]==='start'||a[0]==='stop'),false,'created pair is not started again; absent Gemma untouched');
 const events=f.events();
 assert.equal(events[0].closedReason,'owned-containers-gone');assert.equal(events[0].restoreGemma,false);
 assert.equal(events[1].phase,'creating');
 assert.deepEqual(f.read().ids,['created-0','created-1',null]);assert.equal(f.read().restoreGemma,false);assert.equal(f.read().phase,'ready');
 // Stopping keeps the pair for the next `docker start` and does not try to restore the absent Gemma.
 assert.deepEqual(await manageQwenService('stop',p,f.dependencies),{state:'stopped',gemmaRestored:false});
 assert.deepEqual(f.calls.filter(a=>a[0]==='stop'),[['stop','--time','30','qwen-vllm-proxy','qwen-vllm']]);
 f.calls.length=0;assert.equal((await manageQwenService('start',p,f.dependencies)).state,'ready');
 assert.deepEqual(f.calls.filter(a=>['start','create'].includes(a[0])),[['start','qwen-vllm'],['start','qwen-vllm-proxy']]);
});
test('status reports absent containers; half a pair or a partly replaced owned pair is refused without mutation',async t=>{
 const f=fixture(t);f.containers.forEach(c=>{c.gone=true;});
 f.setLocked(true);assert.deepEqual(await manageQwenService('status',f.p,f.dependencies),{state:'absent',services:[]});f.setLocked(false);
 const p=f.withScript;
 f.containers[0].gone=false;await assert.rejects(manageQwenService('start',p,f.dependencies),/只剩一半/);
 const g=fixture(t);g.save('ready');g.containers[0].Id='replacement';g.containers[2].gone=true;
 await assert.rejects(manageQwenService('start',g.withScript,g.dependencies),/容器已更換/);
 assert.equal([...f.calls,...g.calls].some(a=>['start','stop','create','keeper'].includes(a[0])),false);
 for(const bad of ['relative.sh','\\\\server\\share\\start.sh','/mnt/c/start.sh','C:/x/start.ps1'])
  await assert.rejects(manageQwenService('start',{...p,qwenService:{...p.qwenService,createScript:bad}},f.dependencies),/invalid-qwen/);
 const h=fixture(t);h.containers.forEach(c=>{c.gone=true;});
 await assert.rejects(manageQwenService('start',{...h.p,qwenService:{...h.p.qwenService,createScript:h.dir+'\\missing.sh'}},h.dependencies),/建立腳本不存在/);
 assert.equal(h.calls.some(a=>a[0]==='create'),false);
});
test('a fully replaced stopped pair closes the stale receipt as replaced and is started as owned; a running one is refused',async t=>{
 const f=fixture(t);f.save('ready');f.containers[2].gone=true;
 f.containers.forEach((c,i)=>{c.Id='delegate-'+i;c.State.Running=false;});
 assert.equal((await manageQwenService('start',f.p,f.dependencies)).state,'ready');
 assert.equal(f.events()[0].closedReason,'owned-containers-replaced');assert.deepEqual(f.read().ids,['delegate-0','delegate-1',null]);
 const g=fixture(t);g.save('ready');g.containers[2].gone=true;
 g.containers.forEach((c,i)=>{c.Id='delegate-'+i;c.State.Running=i<2;});
 await assert.rejects(manageQwenService('start',g.p,g.dependencies),/容器已更換/);
 assert.equal(g.calls.some(a=>['start','stop','create','keeper'].includes(a[0])),false);
});
test('a failed or interrupted create keeps a creating receipt, so stop still stops what it left; Gemma during create is refused',async t=>{
 const f=fixture(t);f.containers.forEach(c=>{c.gone=true;c.State.Running=false;});
 f.hooks.create=()=>{Object.assign(f.containers[0],{gone:false,Id:'half'});f.containers[0].State.Running=true;throw Error('script exited 1');};
 await assert.rejects(manageQwenService('start',f.withScript,f.dependencies),/script exited 1/);
 assert.equal(f.read().phase,'creating');assert.match(f.read().failed,/script exited 1/);
 assert.deepEqual(await manageQwenService('stop',f.withScript,f.dependencies),{state:'stopped',gemmaRestored:false});
 assert.deepEqual(f.calls.filter(a=>a[0]==='stop'),[['stop','--time','30','qwen-vllm']]);assert.equal(f.containers[0].State.Running,false);
 const g=fixture(t);g.containers.forEach(c=>{c.State.Running=false;});g.containers[0].gone=g.containers[1].gone=true;
 g.hooks.create=()=>{for(const i of [0,1])Object.assign(g.containers[i],{gone:false,Id:'made-'+i,State:{Running:true,Status:'running'}});
  g.containers[2].State.Running=true;return {stdout:''};};
 await assert.rejects(manageQwenService('start',g.withScript,g.dependencies),/建立期間 Gemma/);assert.equal(g.read().phase,'creating');
 g.containers[2].State.Running=false;
 assert.equal((await manageQwenService('stop',g.withScript,g.dependencies)).state,'stopped');
 assert.equal(g.containers[0].State.Running||g.containers[1].State.Running,false);
});
test('Gemma reappearing after an owned start without it does not block, and a listing race re-lists once',async t=>{
 const f=fixture(t);f.containers[2].gone=true;f.containers.forEach(c=>{c.State.Running=false;});
 assert.equal((await manageQwenService('start',f.p,f.dependencies)).state,'ready');assert.equal(f.read().ids[2],null);
 Object.assign(f.containers[2],{gone:false,State:{Running:false,Status:'exited'}});
 assert.equal((await manageQwenService('stop',f.p,f.dependencies)).state,'stopped');
 f.hooks.inspectFail=1;assert.equal((await manageQwenService('start',f.p,f.dependencies)).state,'ready');
 f.hooks.inspectFail=2;await assert.rejects(manageQwenService('stop',f.p,f.dependencies),/No such object/);
});

const socketDenied='permission denied while trying to connect to the docker API at unix:///var/run/docker.sock';
const distro=['-d','Ubuntu-24.04'];
const rootDistro=[...distro,'-u','root'];

test('status, start and stop retain root after a Docker socket permission error',async t=>{
 for(const [action,deniedCommand,state,container] of [
  ['status','ps','exited'],['start','network','ready','qwen-vllm'],['stop','stop','stopped','home-vlm-vlm-1'],
 ])await t.test(action,async t=>{
  const f=fixture(t);
  if(action==='status')f.setLocked(true);
  if(action==='stop')f.save('ready');
  f.hooks.wsl=args=>{
   if(args[4]===deniedCommand){
    if(action==='start')throw Error(socketDenied.toUpperCase());
    throw Object.assign(Error('WSL exited 1'),{stderr:socketDenied});
   }
  };
  const result=await manageQwenService(action,f.p,f.dependencies);
  assert.equal(result.state,state);
  if(action==='stop')assert.equal(result.gemmaRestored,true);
  const denied=f.wslCalls.findIndex(args=>args[4]===deniedCommand);
  assert.notEqual(denied,-1);
  const [first,retry,...rest]=f.wslCalls.slice(denied);
  assert.deepEqual(retry,[...rootDistro,...first.slice(2)]);
  assert.ok(rest.length>0);
  for(const args of rest)assert.deepEqual(args.slice(0,4),rootDistro);
  assert.deepEqual(f.keeperOptions,container?[[container,{useRoot:true}]]:[]);
 });
});

test('create uses root after Docker or the launcher reports a socket permission error',async t=>{
 for(const deniedCommand of ['ps','bash'])await t.test(deniedCommand,async t=>{
  const f=fixture(t);
  for(const container of f.containers)container.gone=true;
  const createTail=['--exec','bash',f.mapped,'plain'];
  f.hooks.wsl=args=>{
   if((args[4]==='ps'&&deniedCommand==='ps')||(args[3]==='bash'&&deniedCommand==='bash'))
    throw Object.assign(Error('WSL exited 1'),{stderr:socketDenied});
  };
  assert.deepEqual(await manageQwenService('start',f.withScript,f.dependencies),{state:'ready',reused:false});
  const createCalls=f.wslCalls.filter(args=>args.includes('--exec'));
  assert.deepEqual(createCalls,deniedCommand==='bash'
   ?[[...distro,...createTail],[...rootDistro,...createTail]]
   :[[...rootDistro,...createTail]]);
  const afterCreate=f.wslCalls.slice(f.wslCalls.indexOf(createCalls.at(-1))+1);
  assert.deepEqual(afterCreate.map(args=>args[6]),['ps','inspect','network']);
  for(const args of afterCreate)assert.deepEqual(args.slice(0,4),rootDistro);
  assert.deepEqual(f.events().filter(e=>e.phase==='creating').map(({at,...event})=>event),[
   {phase:'creating',ids:null,restoreGemma:false},
  ]);
  assert.deepEqual(f.keeperOptions,[['qwen-vllm',{useRoot:true}]]);
 });
});

test('keeper builds the exact WSL wait arguments for the selected user',async()=>{
 const s={distribution:'Ubuntu-24.04',stateFile:join(tmpdir(),'service.json')};
 for(const useRoot of [false,true]){
  const execute=async(exe,args)=>{
   assert.equal(exe,'powershell.exe');
   assert.deepEqual(args.slice(0,3),['-NoProfile','-NonInteractive','-Command']);
   assert.equal(args[3].match(/Start-Process -FilePath wsl\.exe -ArgumentList (@\([^)]*\))/)?.[1],useRoot
    ?"@('-d','Ubuntu-24.04','-u','root','--','docker','wait','qwen-vllm')"
    :"@('-d','Ubuntu-24.04','--','docker','wait','qwen-vllm')");
   return {stdout:'{"pid":123,"startedAt":"fixture"}'};
  };
  assert.deepEqual(await keepAlive('qwen-vllm',s,undefined,{useRoot,execute}),{pid:123,startedAt:'fixture',container:'qwen-vllm'});
 }
});

test('unrelated errors propagate and a failed root retry ends the Docker call',async t=>{
 const ps=['--','docker','ps','-a','--format','{{.Names}}'];
 for(const message of ['Docker daemon unavailable at /var/run/docker.sock','permission denied opening the config file']){
  const f=fixture(t);f.setLocked(true);
  const error=Error(message);f.hooks.wsl=()=>{throw error;};
  await assert.rejects(manageQwenService('status',f.p,f.dependencies),error);
  assert.deepEqual(f.wslCalls,[[...distro,...ps]]);
 }
 for(const message of [socketDenied,'Cannot connect to the Docker daemon']){
  const f=fixture(t);f.setLocked(true);
  const inspect=['--','docker','inspect',...f.containers.map(c=>c.Name.slice(1))];
  const rootError=Error(message);
  f.hooks.wsl=args=>{
   if(args[4]==='inspect')throw Error(socketDenied);
   if(args[6]==='inspect')throw rootError;
  };
  await assert.rejects(manageQwenService('status',f.p,f.dependencies),error=>error===rootError);
  assert.deepEqual(f.wslCalls,[[...distro,...ps],[...distro,...inspect],[...rootDistro,...inspect]]);
 }
});

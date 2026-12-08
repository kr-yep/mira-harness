import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync,symlinkSync,existsSync,renameSync,linkSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireHostControl,hostEndpoint,requestHostControl} from '../src/runtime/host/host-control.mjs';
import {manageHost} from '../scripts/host.mjs';
import {launchWindowsBackgroundHost} from '../src/runtime/host/windows-background-host.mjs';

const supported=['win32','linux'].includes(process.platform);
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-host-control-')),config=join(root,'config.json'),access=join(root,'access.json');
  const code='synthetic-host-access-code-abcdefghijklmnopqrstuvwxyz';
  writeFileSync(config,JSON.stringify({directory:'state',workId:'host-test',piCli:'does-not-exist.js',sources:[],
    grant:{id:'expired-test-only',provider:'openai-codex',model:'gpt-6-sol',expiresAt:1,maxCalls:1}}));
  writeFileSync(access,JSON.stringify({code}));
  const args=['--config',config,'--access-file',access,'--port','0'];
  t.after(async()=>{
    const stopped=await manageHost('stop',args);
    assert.ok(['stopped','offline'].includes(stopped.state)&&!stopped.replacementRunning,
      'cleanup unconfirmed; preserve fixture at '+root+': '+JSON.stringify(stopped));
    assert.equal((await manageHost('status',args)).state,'offline','preserve live fixture at '+root);
    rmSync(root,{recursive:true,force:true});
  });
  return {root,config,access,args,code};
}
const cli=(script,args)=>promisify(execFile)(process.execPath,[fileURLToPath(new URL('../scripts/'+script,import.meta.url)),...args],{windowsHide:true});

const jobPython=process.env.MIRA_TEST_PYTHON??'';
test('Windows background host survives kernel closure of the launcher Job',{skip:process.platform!=='win32'||!existsSync(jobPython),timeout:40000},async t=>{
  const f=fixture(t),receipt=join(f.root,'ready.json');
  const result=await promisify(execFile)(jobPython,['-B',fileURLToPath(new URL('./fixtures/host_job_lifetime.py',import.meta.url)),
    process.execPath,fileURLToPath(new URL('./fixtures/host-job-owner.mjs',import.meta.url)),f.config,f.access,receipt,join(f.root,'launcher.log')],
    {windowsHide:true,timeout:32000,maxBuffer:32768,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  const observation=JSON.parse(result.stdout);assert.equal(observation.launcherStopped,true);
  const current=await manageHost('status',f.args);assert.equal(current.state,'running');assert.equal(current.pid,observation.host.pid);
  assert.equal(current.instanceId,observation.host.instanceId);
  const page=await fetch(current.origin);assert.equal(page.status,200);
  const owner=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '$process=Get-CimInstance Win32_Process -Filter "ProcessId='+current.pid+'"; $owner=Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid; '+
    'if($owner.ReturnValue -ne 0){throw "owner-unavailable"}; @{sameUser=($owner.Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)} | ConvertTo-Json -Compress'],
    {windowsHide:true,timeout:5000,maxBuffer:4096});
  assert.equal(JSON.parse(owner.stdout).sameUser,true);
  const tokenResult=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
    fileURLToPath(new URL('./fixtures/host_token_observation.ps1',import.meta.url)),'-TargetProcessId',String(current.pid)],
    {windowsHide:true,timeout:5000,maxBuffer:4096});
  const token=JSON.parse(tokenResult.stdout);assert.equal(token.sameUser,true);
  assert.ok(token.target.integrityRid<=token.caller.integrityRid);assert.ok(token.target.elevated<=token.caller.elevated);
  assert.deepEqual(token.target.presentPrivilegeLuids.filter(value=>!token.caller.presentPrivilegeLuids.includes(value)),[]);
  assert.deepEqual(token.additionalEnabledPrivilegeLuids,[],'WMI must not add ambient enabled privileges to the host');
  renameSync(join(f.root,'state','host.log'),join(f.root,'state','rotated.log'));
});

test('dangling host log link is rejected before creating or writing the target',{skip:!supported},async t=>{
  const f=fixture(t),outside=join(f.root,'outside.log');mkdirSync(join(f.root,'state'));
  try{symlinkSync(outside,join(f.root,'state','host.log'),'file');}catch(error){if(error.code==='EPERM'){t.skip('Windows file symlink privilege unavailable');return;}throw error;}
  await assert.rejects(manageHost('start',f.args),/unsafe-host-log/);assert.equal(existsSync(outside),false);
});

test('Windows broker host survives closure of a launcher Job that denies breakaway',{skip:process.platform!=='win32'||!existsSync(jobPython),timeout:35000},async t=>{
  const f=fixture(t),receipt=join(f.root,'broker-started.json');
  const result=await promisify(execFile)(jobPython,['-B',fileURLToPath(new URL('./fixtures/host_job_lifetime.py',import.meta.url)),
    process.execPath,fileURLToPath(new URL('./fixtures/host-job-owner.mjs',import.meta.url)),f.config,f.access,receipt,join(f.root,'denied.log'),'deny-breakaway'],
    {windowsHide:true,timeout:28000,maxBuffer:32768,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  const observed=JSON.parse(result.stdout);assert.equal(observed.launcherStopped,true);assert.equal(observed.denyBreakaway,true);
  const current=await manageHost('status',f.args);assert.equal(current.state,'running');assert.equal(current.pid,observed.host.pid);
  assert.equal(current.instanceId,observed.host.instanceId);assert.equal((await fetch(current.origin)).status,200);
});

test('Windows native helper refuses a hard-linked log before launching any program',{skip:process.platform!=='win32',timeout:20000},async t=>{
  const f=fixture(t),outside=join(f.root,'outside.log'),log=join(f.root,'linked.log'),effect=join(f.root,'must-not-exist');
  writeFileSync(outside,'unchanged');linkSync(outside,log);
  await assert.rejects(launchWindowsBackgroundHost({args:['-e','require("node:fs").writeFileSync('+JSON.stringify(effect)+',"bad")'],cwd:f.root,log,
    status:()=>{throw Error('must not poll failed native launch')}}),/host-start-failed:unsafe-host-log/);
  assert.equal(readFileSync(outside,'utf8'),'unchanged');assert.equal(existsSync(effect),false);
});

test('Windows native helper receipt is atomic and an existing receipt never launches a second effect',{skip:process.platform!=='win32',timeout:20000},async t=>{
  const f=fixture(t),receipt=join(f.root,'.host-launch-11111111-1111-4111-8111-111111111111.json'),effect=join(f.root,'effect.json');
  const payload=Buffer.from(JSON.stringify({executable:process.execPath,args:['-e','require("node:fs").writeFileSync('+JSON.stringify(effect)+',JSON.stringify({pid:process.pid}))'],cwd:f.root,log:join(f.root,'native.log')})).toString('base64');
  const script=fileURLToPath(new URL('../scripts/windows-background-host.ps1',import.meta.url));
  const args=['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,'-Payload',payload,'-Receipt',receipt];
  const first=await promisify(execFile)('powershell.exe',args,{windowsHide:true,timeout:12000,maxBuffer:4096});assert.equal(first.stdout.trim(),'');
  const bytes=readFileSync(receipt,'utf8'),result=JSON.parse(bytes);assert.equal(result.independent,true);assert.ok(result.pid>0);
  const deadline=Date.now()+5000;while(!existsSync(effect)&&Date.now()<deadline)await delay(20);
  assert.equal(JSON.parse(readFileSync(effect,'utf8')).pid,result.pid);
  await assert.rejects(promisify(execFile)('powershell.exe',args,{windowsHide:true,timeout:12000,maxBuffer:4096}),error=>{
    const failure=JSON.parse(error.stderr.trim());return failure.phase==='pre-create'&&failure.reason==='invalid-host-launch';
  });
  assert.equal(readFileSync(receipt,'utf8'),bytes);assert.equal(JSON.parse(readFileSync(effect,'utf8')).pid,result.pid);
});

test('host control excludes duplicates, authenticates stop and rejects an old instance', {skip:!supported},async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-host-lease-'));let stopped=0;
  const lease=await acquireHostControl(root,{token:'correct',stop:()=>stopped++});
  t.after(async()=>{await lease.close();rmSync(root,{recursive:true,force:true});});
  await assert.rejects(acquireHostControl(root),/already-running/);
  await assert.rejects(requestHostControl(root,'wrong'),/auth-required/);
  await assert.rejects(requestHostControl(root,'correct','stop','stale-instance'),/instance-changed/);assert.equal(stopped,0);
  const status=await requestHostControl(root,'correct');assert.equal(status.instanceId,lease.instanceId);
  await requestHostControl(root,'correct','stop',status.instanceId);await delay(0);assert.equal(stopped,1);
  mkdirSync(join(root,'physical'));symlinkSync(join(root,'physical'),join(root,'alias'),process.platform==='win32'?'junction':'dir');
  assert.equal(hostEndpoint(join(root,'physical')),hostEndpoint(join(root,'alias')));
  await lease.close();assert.equal((await requestHostControl(root,'correct')).state,'offline');
});

test('background host survives the launching CLI, reuses a live instance and gracefully stops', {skip:!supported,timeout:60000},async t=>{
  const f=fixture(t),started=JSON.parse((await cli('host.mjs',['start',...f.args])).stdout);
  assert.equal(started.state,'running');assert.ok(started.pid>0);
  // The launching process has exited; the independently queried host is still serving.
  assert.equal((await manageHost('status',f.args)).instanceId,started.instanceId);
  assert.equal((await manageHost('start',f.args)).pid,started.pid);
  const login=await fetch(started.origin+'/api/login',{method:'POST',headers:{Origin:started.origin,'Content-Type':'application/json'},body:JSON.stringify({code:f.code})});
  assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0],csrf=(await login.json()).csrf;
  const data={clientRequestId:'same-input',message:'persist across background host restart',revision:1};
  const response=await fetch(started.origin+'/api/messages',{method:'POST',headers:{Cookie:cookie,Origin:started.origin,'Content-Type':'application/json','X-Mira-CSRF':csrf},body:JSON.stringify(data)});
  assert.equal(response.status,202);const item=await response.json();
  await assert.rejects(cli('service.mjs',['--config',f.config,'--status']),/already-running/);
  await assert.rejects(cli('main.mjs',['--config',f.config,'--message','must not run']),/already-running/);
  const stopped=await manageHost('stop',f.args);assert.equal(stopped.state,'stopped');assert.equal((await manageHost('status',f.args)).state,'offline');
  const restarted=await manageHost('start',f.args);assert.notEqual(restarted.instanceId,started.instanceId);
  const login2=await fetch(restarted.origin+'/api/login',{method:'POST',headers:{Origin:restarted.origin,'Content-Type':'application/json'},body:JSON.stringify({code:f.code})});
  const state=await (await fetch(restarted.origin+'/api/state',{headers:{Cookie:login2.headers.get('set-cookie').split(';')[0]}})).json();
  assert.equal(state.inputs.length,1);assert.equal(state.inputs[0].id,item.id);assert.equal(state.inputs[0].message,data.message);
  assert.deepEqual(state.calls,[]); // expired grant + missing Pi executable: no real inference was possible.
});

test('startup failure releases ownership; concurrent start cannot create two live hosts', {skip:!supported,timeout:30000},async t=>{
  const f=fixture(t),occupied=createServer();await new Promise(resolve=>occupied.listen(0,'127.0.0.1',resolve));
  try{await assert.rejects(manageHost('start',[...f.args.slice(0,-2),'--port',String(occupied.address().port)]),/EADDRINUSE|host-start-failed/);}
  finally{await new Promise(resolve=>occupied.close(resolve));}
  assert.equal((await manageHost('status',f.args)).state,'offline');
  const attempts=await Promise.allSettled([manageHost('start',f.args),manageHost('start',f.args)]),status=await manageHost('status',f.args);
  assert.equal(status.state,'running');assert.ok(attempts.some(item=>item.status==='fulfilled'));
  for(const item of attempts)if(item.status==='fulfilled')assert.equal(item.value.pid,status.pid);
    else assert.match(item.reason.message,/already-running|host-start-failed/);
});

test('a delayed competing child is accounted for before its launcher reports failure', {skip:!supported,timeout:15000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-host-launch-race-')),token='fixture';
 const lease=await acquireHostControl(root,{token});
 // A real child waits before lease acquisition, reproducing a slow module/startup path.
 const module=new URL('../src/runtime/host/host-control.mjs',import.meta.url).href;
 const child=spawn(process.execPath,['--input-type=module','-e',
  `import {acquireHostControl} from ${JSON.stringify(module)};
   process.once('message',async()=>{try{const lease=await acquireHostControl(process.argv[1]);await lease.close();process.exitCode=2;}
   catch(error){process.exitCode=/already-running/.test(error.message)?0:3;}finally{process.disconnect();}});process.send('ready');`,root],
  {windowsHide:true,stdio:['ignore','ignore','pipe','ipc']});
 const exited=new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
 let released=false;const release=()=>{if(!released){released=true;child.send('acquire');}};
 try{
  await new Promise(resolve=>child.once('message',resolve));
  let observed;const firstObservation=new Promise(resolve=>observed=resolve);let settled=false;
  const launch=launchWindowsBackgroundHost({args:[],cwd:root,log:join(root,'host.log'),
   launch:async()=>({stdout:JSON.stringify({pid:child.pid,independent:true})}),
   status:async()=>{const value=await requestHostControl(root,token);observed();return value;}});
  // Attach both handlers immediately so the baseline's premature rejection is contained.
  const outcome=launch.then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});
  await firstObservation;await delay(0);
  const premature=settled;release();assert.equal(await exited,0);
  const result=await outcome;
  assert.equal(premature,false,'another host being live does not prove our child has exited');
  assert.match(result.error?.message??'',/already-running|host-start-failed/);
  assert.equal((await requestHostControl(root,token)).instanceId,lease.instanceId);
 }finally{release();await exited;await lease.close();rmSync(root,{recursive:true,force:true});}
});

test('hard-killed managed host leaves no stale lease and can be reopened without a PID-based stop', {skip:!supported,timeout:60000},async t=>{
  const f=fixture(t),first=await manageHost('start',f.args);process.kill(first.pid,'SIGKILL');
  for(let n=0;n<40;n++){
    try{if((await manageHost('status',f.args)).state==='offline')break;}catch(error){if(!/incomplete|ECONNRESET/.test(error.message))throw error;}
    await delay(50);
  }
  assert.equal((await manageHost('status',f.args)).state,'offline');
  const second=await manageHost('start',f.args);assert.equal(second.state,'running');assert.notEqual(first.instanceId,second.instanceId);
});

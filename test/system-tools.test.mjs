import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModels,fauxAssistantMessage,fauxProvider,fauxToolCall} from '@earendil-works/pi-ai';
import {getCurrentTools} from '@earendil-works/pi-ai/utils/transcript';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {ApprovalGate} from '../src/runtime/host/approval-gate.ts';
import {readPermissionAudit} from '../src/runtime/main/machine-tools.ts';
import {mainInstructions} from '../src/runtime/main/main-tool-protocol.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {systemToolsExtension} from '../src/runtime/main/system-tools.ts';

const checkHealth={action:'dism_check_health'};
const win=process.platform==='win32';
const workspaceResult={ok:true,exitCode:0,stdout:'PRIVATE',stderr:'PRIVATE',timedOut:false,aborted:false};
const restorePoint={attempted:false,created:false,warning:''};

function fixture(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),"mira system ' 健檢-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const workId='system-test',commands=[],repairs=[];
  let mode='default';
  const gate=Object.hasOwn(options,'approvalGate')?options.approvalGate:new ApprovalGate();
  const {tools}=systemToolsExtension({stateDirectory:dir,defaultCwd:dir,workId,policy:{readRoots:[dir]},
    getMode:()=>mode,guard:()=>{},approvalGate:gate,
    execute:async call=>{commands.push(call);return workspaceResult;},
    elevatedRunner:async call=>{repairs.push(call);return {ok:true,exitCode:0,stdout:'PRIVATE',stderr:'',restorePoint};},
    ...options});
  const tool=name=>tools.find(item=>item.name===name);
  async function invoke(name,args,abortSignal){
    const selected=tool(name);
    const validated=validateToolArguments(selected,{name,arguments:args});
    const outcome=await selected.execute(validated,null,{abortSignal});
    return JSON.parse(outcome.output[0].text);
  }
  function approve(decision='allow-once'){
    const [card]=gate.pendingFor(workId);
    assert.ok(card,'expected an approval card');
    assert.equal(gate.resolve(workId,card.id,decision),true);
    return card;
  }
  return {dir,workId,tool,commands,repairs,gate,approve,setMode(value){mode=value;},
    diagnose:(args,signal)=>invoke('diagnose_system',args,signal),repair:(args,signal)=>invoke('run_system_repair',args,signal),
    audit:()=>readPermissionAudit(join(dir,'permission-audit.jsonl'),workId,100)};
}

test('all eight diagnostics run at L0 in plan mode, mask private output and are audited',async t=>{
  const f=fixture(t,{maskText:text=>text.replaceAll('PRIVATE','[MASKED]')});
  f.setMode('plan');
  const cases=[
    [{topic:'overview'},[/Win32_OperatingSystem/,/Uptime/,/Win32_Processor/,/Win32_LogicalDisk/,/Get-Command nvidia-smi/]],
    [{topic:'event_log'},[/Get-WinEvent -FilterHashtable/,/LogName='System';Level=1,2,3/,/AddHours\(-24\)/,/-MaxEvents 20/]],
    [{topic:'event_log',logName:'Application',hours:168,maxEvents:50},[/LogName='Application'/,/AddHours\(-168\)/,/-MaxEvents 50/]],
    [{topic:'drivers'},[/Get-PnpDevice/,/\$_\.Present -and \$_.Status -ne 'OK'/,/Offline devices reporting errors/,
      /Win32_VideoController/,/Win32_PnPSignedDriver \| Select-Object -First 20/]],
    [{topic:'services'},[/Win32_Service/,/StartMode = 'Auto'/,/State <> 'Running'/]],
    [{topic:'services',serviceFilter:'W32*'},[/Get-Service -Name 'W32\*'/]],
    [{topic:'network'},[/Get-NetAdapter -ErrorAction Stop \| Format-Table Name,Status,LinkSpeed,InterfaceDescription/,
      /Get-NetIPConfiguration -ErrorAction SilentlyContinue 2>\$null \| Format-List \| Out-String -Width 240/,
      /Get-DnsClientServerAddress -ErrorAction SilentlyContinue \| Format-Table [^\r\n]+\s+\$Error\.Clear\(\)/]],
    [{topic:'network',testHost:'host.example'},[
      /Test-NetConnection -ComputerName 'host\.example' -WarningAction SilentlyContinue -ErrorAction SilentlyContinue 2>\$null \| Format-List \| Out-String -Width 240\s+\$Error\.Clear\(\)/]],
    [{topic:'gpu'},[/Get-Command nvidia-smi.*-ErrorAction SilentlyContinue/,/if \(\$nvidia\)/,/Win32_VideoController/]],
    [{topic:'disk'},[/Get-PhysicalDisk/,/FriendlyName,HealthStatus,OperationalStatus/,/Get-Volume/]],
    [{topic:'health'},[/Win32_ReliabilityRecords/,/TimeGenerated -Descending \| Select-Object -First 20/]],
  ];
  assert.equal(f.tool('diagnose_system').replay,'safe');
  assert.equal(f.tool('diagnose_system').executionMode,'sequential');
  for(const [args,patterns] of cases){
    const result=await f.diagnose(args);
    assert.equal(result.ok,true);
    assert.equal(result.stdout,'[MASKED]');
    assert.equal(result.stderr,'[MASKED]');
    if(args.topic==='health')assert.match(result.note,/DISM \/CheckHealth.*sfc \/scannow.*run_system_repair.*UAC/);
    const {command,cwd}=f.commands.at(-1);
    assert.equal(cwd,f.dir);
    assert.match(command,/^\[Console\]::OutputEncoding=\[System.Text.Encoding\]::UTF8; \$OutputEncoding=/);
    for(const pattern of patterns)assert.match(command,pattern);
    if(args.topic==='network'&&!args.testHost)assert.doesNotMatch(command,/Test-NetConnection/);
  }
  assert.deepEqual(f.gate.pendingFor(f.workId),[]);
  assert.deepEqual(f.audit().map(e=>[e.tool,e.tier,e.decision,e.target,e.outcome]),
    cases.map(([args])=>['diagnose_system','L0','allow',args.topic,'success']));
});

test('strict tool schemas and the diagnostic working-directory policy reject unsafe input',async t=>{
  const f=fixture(t);
  for(const input of [{topic:'powershell'},{topic:'health',extra:true},{topic:'event_log',logName:'Security'},
    {topic:'event_log',hours:169},{topic:'event_log',maxEvents:0},
    {topic:'services',serviceFilter:"a'; whoami"},{topic:'services',serviceFilter:'W32Time\n'},
    {topic:'network',testHost:'127.0.0.1; whoami'},{topic:'network',testHost:'localhost\n'}]){
    await assert.rejects(f.diagnose(input),/Validation failed/);
  }
  for(const input of [{...checkHealth,command:'anything'},{...checkHealth,timeoutMs:300001},
    {action:'restart_service',serviceName:'W32*'},
    {action:'driver_repair',driverOp:'cycle_device',instanceId:'USB\\Fixture; whoami'},
    {action:'registry_set',registryPath:'HKCU:\\Software\\Mira',valueName:'name\n',valueType:'String',valueData:'test'}]){
    await assert.rejects(f.repair(input),/Validation failed/);
  }
  assert.deepEqual(f.commands,[]);
  assert.deepEqual(f.repairs,[]);
  assert.deepEqual(f.audit(),[]);
  const denied=fixture(t,{policy:{readRoots:[join(f.dir,'other-root')]}});
  assert.equal((await denied.diagnose({topic:'health'})).error,'permission-denied');
  assert.equal(denied.audit()[0].tier,'L3');
  assert.deepEqual(denied.commands,[]);
});

test('all typed repairs show exact one-time approvals even in full-auto',async t=>{
  const f=fixture(t,{maskText:text=>text.replaceAll('PRIVATE','[MASKED]')});
  f.setMode('full-auto');
  const device=String.raw`PCI\VEN_2345&DEV_AC.1`;
  const cases=[
    [checkHealth,false,'low','allow',/DISM \/Online \/Cleanup-Image \/CheckHealth/],
    [{action:'sfc_scannow'},true,'medium','allow',/sfc \/scannow/],
    [{action:'dism_restore_health'},true,'medium','allow',/\/RestoreHealth/],
    [{action:'restart_service',serviceName:'W32Time'},false,'medium','allow',/Restart-Service -Name W32Time/],
    [{action:'driver_repair',driverOp:'rescan_devices'},true,'high','deny',/PnPUtil \/scan-devices/],
    [{action:'driver_repair',driverOp:'enable_device',instanceId:device},true,'high','deny',/\/enable-device PCI\\VEN/],
    [{action:'driver_repair',driverOp:'cycle_device',instanceId:device},true,'high','deny',/\/restart-device PCI\\VEN/],
    [{action:'registry_set',registryPath:'HKLM:/Software/Samples',valueName:'Flags',valueType:'DWord',valueData:4294967295},
      true,'high','deny',/類型 DWord\n資料 4294967295/],
    [{action:'registry_set',registryPath:'HKEY_CURRENT_USER/Software/Mira sample',valueName:'測試',
      valueType:'QWord',valueData:'18446744073709551615',timeoutMs:300000},true,'high','deny',
      /HKCU:\\Software\\Mira sample\n名稱 "測試"\n類型 QWord\n資料 "18446744073709551615"/],
  ];
  assert.equal(f.tool('run_system_repair').replay,'unsafe');
  assert.equal(f.tool('run_system_repair').executionMode,'sequential');
  for(const [index,[args,needsRestorePoint,risk,recommendation,detail]] of cases.entries()){
    const started=f.repair(args);
    assert.equal(f.repairs.length,index);
    const card=f.approve('allow-conversation');
    assert.equal(card.tier,'L2');
    assert.equal(card.kind,'system-repair');
    assert.equal(Object.hasOwn(card,'scopeKey'),false);
    assert.match(card.title,/^允許.+？$/);
    assert.match(card.explanation,/允許後會跳出 Windows UAC 視窗/);
    assert.match(card.explanation,needsRestorePoint?/先嘗試建立系統還原點/:/不會建立系統還原點/);
    assert.equal(card.risk,risk);
    assert.equal(card.recommendation,recommendation);
    assert.equal(card.judgeSource,'規則說明');
    assert.match(card.detail,detail);
    const result=await started;
    assert.equal(result.ok,true);
    assert.equal(result.stdout,'[MASKED]');
    assert.equal(f.repairs[index].params.needsRestorePoint,needsRestorePoint);
    assert.equal(f.repairs[index].params.action,args.action);
    assert.equal(f.repairs[index].timeoutMs,args.timeoutMs??180000);
  }
  assert.equal(f.repairs.at(-1).params.registryPath,'HKCU:\\Software\\Mira sample');
  const again=f.repair(checkHealth);
  f.approve('deny');
  assert.equal((await again).error,'denied');
  assert.equal(f.repairs.length,cases.length);
  assert.deepEqual(f.audit().map(e=>[e.tier,e.decision,e.outcome,e.mode]),
    [...cases.map(()=>['L2','ask','success','full-auto']),['L2','ask','denied','full-auto']]);
});

test('protected targets, invalid typed values and plan mode stop before approval',async t=>{
  const f=fixture(t);
  const registry={action:'registry_set',valueName:'Fixture',valueData:'test',valueType:'String'};
  const protectedTargets=[
    ...['WinDefend','WdNisSvc','Sense','MpsSvc','BFE','wscsvc','SecurityHealthService']
      .map(serviceName=>({action:'restart_service',serviceName})),
    ...['HKLM:/SAM/Domains','HKEY_LOCAL_MACHINE/SECURITY/Policy','HKLM:/Hardware/Fixture','HKCR:/Fixture',
      'HKLM:/System/ControlSet001/Fixture','HKLM:/SYSTEM/CurrentControlSet/Control/LSA/Test',
      'HKLM:/System/CurrentControlSet/Services/WinDefend','HKLM:/SOFTWARE/Policies/Microsoft/Windows Defender/Fixture',
      'HKCU:/SOFTWARE/Microsoft/Windows Defender','HKCU:/Software/Security/Fixture','HKCU:/Software/FirewallPolicy',
      'HKLM:/Software/../SAM','HKLM:/Software//Mira'].map(registryPath=>({...registry,registryPath})),
  ];
  for(const args of protectedTargets)assert.equal((await f.repair(args)).error,'permission-denied',JSON.stringify(args));
  for(const args of [{action:'restart_service'},{action:'driver_repair',driverOp:'enable_device'},
    {action:'driver_repair',driverOp:'cycle_device'},{...registry,registryPath:'HKCU:/Software/Mira',valueType:'DWord',valueData:-1},
    {...registry,registryPath:'HKCU:/Software/Mira',valueType:'DWord',valueData:4294967296},
    {...registry,registryPath:'HKCU:/Software/Mira',valueType:'QWord',valueData:1.5},
    {...registry,registryPath:'HKCU:/Software/Mira',valueType:'QWord',valueData:9007199254740992},
    {...registry,registryPath:'HKCU:/Software/Mira',valueType:'QWord',valueData:'18446744073709551616'}]){
    assert.equal((await f.repair(args)).error,'invalid-arguments');
  }
  f.setMode('plan');
  assert.equal((await f.repair(checkHealth)).error,'permission-denied');
  assert.deepEqual(f.gate.pendingFor(f.workId),[]);
  assert.deepEqual(f.repairs,[]);
  const audit=f.audit();
  assert.deepEqual(audit.slice(0,protectedTargets.length).map(e=>[e.tier,e.decision,e.outcome]),
    protectedTargets.map(()=>['L3','deny','denied']));
  assert.deepEqual([audit.at(-1).tier,audit.at(-1).decision,audit.at(-1).outcome],['L2','deny','denied']);
});

test('approval unavailability, timeout, abort, plan switch and stale binding never run repairs',async t=>{
  const unavailable=fixture(t,{approvalGate:undefined});
  assert.equal((await unavailable.repair(checkHealth)).error,'approval-unavailable');
  assert.equal(unavailable.audit()[0].outcome,'approval-unavailable');

  let stale=false;
  const f=fixture(t,{approvalGate:new ApprovalGate({defaultTimeoutMs:100}),
    guard:()=>{if(stale)throw Error('stale-binding');}});
  assert.equal((await f.repair(checkHealth)).error,'timeout');
  const controller=new AbortController();
  const aborted=f.repair(checkHealth,controller.signal);
  controller.abort();
  assert.equal((await aborted).error,'aborted');
  const plan=f.repair(checkHealth);
  f.setMode('plan');
  f.approve();
  assert.equal((await plan).error,'permission-denied');
  f.setMode('default');
  const pending=f.repair(checkHealth);
  stale=true;
  f.approve();
  assert.equal((await pending).error,'stale-binding');
  await assert.rejects(f.diagnose({topic:'health'}),/stale-binding/);
  assert.deepEqual(f.repairs,[]);
  assert.deepEqual(f.audit().map(e=>e.outcome),['timeout','aborted','denied','error']);
});

test('default runner builds the ASCII script and handles launch results without triggering UAC',{skip:!win},async t=>{
  const calls=[],files=[];
  let launch='success';
  const execFile=childProcess.execFile;
  childProcess.execFile=(file,args,options,done)=>{
    calls.push({file,args,options});
    const directory=options.env.MIRA_SYSTEM_REPAIR_DIRECTORY;
    const script=args.at(-1);
    if(script.includes('-Verb RunAs')){
      const runner=readFileSync(join(directory,'runner.ps1'));
      assert.ok(runner.every(byte=>byte<128));
      files.push({runner:runner.toString('ascii'),params:JSON.parse(readFileSync(join(directory,'params.json'),'utf8'))});
      if(launch==='success')writeFileSync(join(directory,'result.json'),JSON.stringify({
        exitCode:0,stdout:'已完成',stderr:'',restorePoint:{attempted:true,created:false,warning:'還原點已達頻率限制'},
      }));
      const error={
        cancelled:Object.assign(Error('cancelled'),{code:1223}),
        'cancelled-text':Object.assign(Error('cancelled'),{code:125,stderr:'The operation was canceled by the user'}),
        fallback:Object.assign(Error('launch failed'),{code:125}),
        'spawn-error':Object.assign(Error('spawn failed'),{code:'ENOENT',syscall:'spawn powershell.exe'}),
        timeout:Object.assign(Error('wait timed out'),{killed:true}),
      }[launch];
      done(error??null,'','');
    }else{
      assert.match(script,/\(New-Object -ComObject WScript.Shell\).CreateShortcut/);
      assert.match(script,/\$bytes\[0x15\] = \$bytes\[0x15\] -bor 0x20/);
      writeFileSync(join(directory,'run-as-administrator.lnk'),'shortcut fixture');
      done(null,'','');
    }
  };
  syncBuiltinESMExports();
  t.after(()=>{childProcess.execFile=execFile;syncBuiltinESMExports();});
  const f=fixture(t,{elevatedRunner:undefined});
  async function run(args){
    const promise=f.repair(args);
    f.approve();
    return promise;
  }
  const repair={action:'registry_set',registryPath:'HKEY_LOCAL_MACHINE/Software/Samples',
    valueName:'範例',valueData:"''; literal $(@())",valueType:'ExpandString',timeoutMs:300000};
  assert.deepEqual(await run(repair),{ok:true,exitCode:0,stdout:'已完成',stderr:'',
    restorePoint:{attempted:true,created:false,warning:'還原點已達頻率限制'}});
  assert.equal(calls[0].options.timeout,300000);
  assert.match(calls[0].args.at(-1),/-Verb RunAs -Wait -PassThru/);
  const {runner,params}=files[0];
  assert.match(runner,/Checkpoint-Computer.+-RestorePointType MODIFY_SETTINGS -ErrorAction Stop/);
  assert.ok(runner.indexOf('Checkpoint-Computer')<runner.indexOf('switch ($params.action)'));
  assert.match(runner,/ConvertFrom-Json/);
  assert.match(runner,/Users.OpenSubKey\("\$OwnerSid\\\$subkey"/);
  assert.ok(!runner.includes(repair.valueData));
  assert.equal(params.registryPath,'HKLM:\\Software\\Samples');
  assert.equal(params.valueName,repair.valueName);
  assert.equal(params.valueData,repair.valueData);
  for(const method of ['cancelled','cancelled-text','timeout','missing-result']){
    launch=method;
    const count=calls.length;
    const result=await run(checkHealth);
    assert.equal(result.error,{cancelled:'uac-cancelled','cancelled-text':'uac-cancelled',timeout:'timeout',
      'missing-result':'repair-outcome-unknown'}[method]);
    assert.equal(calls.length,count+1);
    assert.equal(calls.at(-1).options.timeout,180000);
  }
  for(const method of ['fallback','spawn-error']){
    launch=method;
    const count=calls.length;
    const refused=await run(checkHealth);
    assert.equal(refused.error,'elevation-launch-failed');
    assert.equal(calls.length,count+2);
    assert.ok(existsSync(refused.shortcutPath));
  }
  assert.equal(f.audit().at(-1).decision,'ask');
});

test('openMain registers Windows tools and instructions with permissions, and passes repairs to the approval gate',async t=>{
  const f=fixture(t);
  const models=createModels(),faux=fauxProvider({api:'system-tool-test',tokensPerSecond:0});
  models.setProvider(faux.provider);
  const cards=[];
  const gate=new ApprovalGate({onUpdate(workId,pending){
    if(pending.length){
      cards.push(pending[0]);
      gate.resolve(workId,pending[0].id,'deny');
    }
  }});
  const request=(tool,args)=>fauxAssistantMessage(fauxToolCall(tool,args),{stopReason:'toolUse'});
  const result=c=>JSON.parse(c.messages.findLast(message=>message.role==='toolResult').content[0].text);
  function respond(c){
    assert.equal(result(c).error,'denied');
    return fauxAssistantMessage('approval denied');
  }
  faux.setResponses([c=>{
    const names=getCurrentTools(c.messages).map(tool=>tool.name);
    assert.ok(names.includes('diagnose_system')&&names.includes('run_system_repair'));
    assert.match(JSON.stringify(c),/Use diagnose_system for read-only Windows diagnostics/);
    return request('run_system_repair',checkHealth);
  },respond]);
  const options={directory:join(f.dir,'main'),workId:'work',sources:[],models,authorize:async()=>({apiKey:'offline'}),
    grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:6}};
  const main=await openMain({...options,permissions:{readRoots:[process.cwd()]},approvalGate:gate});
  try{
    const run=await main.run('system-tools','Check whether the repair requires approval');
    assert.equal(run.message,'approval denied',JSON.stringify(run));
    assert.equal(cards[0].kind,'system-repair');
    assert.equal(main.status().permissionAudit.at(-1).outcome,'denied');
  }finally{await main.close();}
  faux.setResponses([c=>{
    const names=getCurrentTools(c.messages).map(tool=>tool.name);
    assert.ok(!names.includes('diagnose_system')&&!names.includes('run_system_repair'));
    assert.doesNotMatch(JSON.stringify(c),/Use diagnose_system for read-only Windows diagnostics/);
    return fauxAssistantMessage('legacy');
  }]);
  const legacy=await openMain({...options,directory:join(f.dir,'legacy')});
  try{assert.equal((await legacy.run('legacy','Check legacy tools')).message,'legacy');}
  finally{await legacy.close();}
  assert.match(mainInstructions(['diagnose_system']),/Windows UAC/);
  assert.doesNotMatch(mainInstructions(['run_system_repair']),/receipt|provenance|admitted|grant|fingerprint|hash/i);
});

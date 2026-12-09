import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {Type,type Static} from 'typebox';
import {Value} from 'typebox/value';
import {defineExtension,defineTool} from '@earendil-works/pi-durable';
import type {ApprovalGate} from '../host/approval-gate.ts';
import {classifyRead,effectiveDecision,type PermissionMode,type PermissionPolicy} from '../host/permission-policy.ts';
import {appendPermissionAudit,maskStrings,type PermissionAuditEntry} from './machine-tools.ts';
import {executeWorkspaceCommand,sanitizeWorkspaceEnv} from './workspace-command.ts';

const strict={additionalProperties:false};
const utf8='[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8;';
const psString=(text:string)=>"'"+text.replaceAll("'","''")+"'";
const diagnoseSchema=Type.Object({
  topic:Type.Union([Type.Literal('overview'),Type.Literal('event_log'),Type.Literal('drivers'),Type.Literal('services'),
    Type.Literal('network'),Type.Literal('gpu'),Type.Literal('disk'),Type.Literal('health')]),
  logName:Type.Optional(Type.Union([Type.Literal('System'),Type.Literal('Application')])),
  hours:Type.Optional(Type.Integer({minimum:1,maximum:168})),
  maxEvents:Type.Optional(Type.Integer({minimum:1,maximum:50})),
  serviceFilter:Type.Optional(Type.String({pattern:'^[A-Za-z0-9._*-]{1,64}(?![\\s\\S])'})),
  testHost:Type.Optional(Type.String({pattern:'^[A-Za-z0-9.-]{1,128}(?![\\s\\S])'})),
},strict);

const nvidiaLookup='$nvidia = Get-Command nvidia-smi.exe -CommandType Application -ErrorAction SilentlyContinue';
const video='Get-CimInstance Win32_VideoController | Format-Table Name,DriverVersion,VideoProcessor,Status -AutoSize | Out-String -Width 240';
const healthNote='如需執行 DISM /CheckHealth 或 sfc /scannow，請改用 run_system_repair 經 UAC 授權執行';

function diagnosticScript({topic,logName='System',hours=24,maxEvents=20,serviceFilter,testHost}:Static<typeof diagnoseSchema>) {
  const scripts={
    overview:`$os = Get-CimInstance Win32_OperatingSystem
if ($os) {
  $os | Select-Object Caption,Version,BuildNumber,LastBootUpTime,TotalVisibleMemorySize,FreePhysicalMemory,
    @{Name='Uptime'; Expression={(Get-Date) - $_.LastBootUpTime}} | Format-List | Out-String
}
Get-CimInstance Win32_Processor | Format-Table Name,LoadPercentage,NumberOfLogicalProcessors | Out-String -Width 240
Get-CimInstance Win32_LogicalDisk -Filter 'DriveType = 3' | Format-Table DeviceID,Size,FreeSpace | Out-String
if ($nvidia) { & $nvidia.Source --query-gpu=name,driver_version,memory.used,memory.total,utilization.gpu --format=csv }`,
    event_log:`try {
  Get-WinEvent -FilterHashtable @{LogName=${psString(logName)};Level=1,2,3;StartTime=(Get-Date).AddHours(-${hours})} -MaxEvents ${maxEvents} -ErrorAction Stop |
    Format-List TimeCreated,Id,LevelDisplayName,ProviderName,Message | Out-String -Width 240
} catch {
  if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound,*') { 'No matching events.'; exit 0 }
  throw
}`,
    drivers:`$devices = @(Get-PnpDevice)
$errors = @($devices | Where-Object { $_.Present -and $_.Status -ne 'OK' })
"Present devices reporting errors: " + $errors.Count
"Offline devices reporting errors: " + @($devices | Where-Object { !$_.Present -and $_.ConfigManagerErrorCode -notin 'CM_PROB_PHANTOM','CM_PROB_NONE',45,0,$null }).Count
$errors | Select-Object -First 20 | Format-Table Class,FriendlyName,InstanceId,Status | Out-String -Width 240
${video}
Get-CimInstance Win32_PnPSignedDriver | Select-Object -First 20 | Format-Table DeviceName,DriverProviderName,DriverVersion | Out-String -Width 240`,
    services:serviceFilter
      ?`Get-Service -Name ${psString(serviceFilter)} | Format-Table Name,DisplayName,Status | Out-String -Width 240`
      :`Get-CimInstance Win32_Service -Filter "StartMode = 'Auto' AND State <> 'Running'" |
  Format-Table Name,DisplayName,State | Out-String -Width 240`,
    network:`Get-NetAdapter -ErrorAction Stop | Format-Table Name,Status,LinkSpeed,InterfaceDescription | Out-String -Width 240
Get-NetIPConfiguration -ErrorAction SilentlyContinue 2>$null | Format-List | Out-String -Width 240
Get-DnsClientServerAddress -ErrorAction SilentlyContinue | Format-Table InterfaceAlias,AddressFamily,ServerAddresses | Out-String -Width 240
${testHost?`Test-NetConnection -ComputerName ${psString(testHost)} -WarningAction SilentlyContinue -ErrorAction SilentlyContinue 2>$null | Format-List | Out-String -Width 240`:''}
$Error.Clear()`,
    gpu:`if ($nvidia) { & $nvidia.Source }
${video}`,
    disk:`Get-PhysicalDisk | Format-Table FriendlyName,HealthStatus,OperationalStatus | Out-String -Width 240
Get-Volume | Format-Table DriveLetter,FileSystemLabel,FileSystem,HealthStatus,SizeRemaining,Size | Out-String -Width 240`,
    health:`Get-CimInstance Win32_ReliabilityRecords | Sort-Object TimeGenerated -Descending | Select-Object -First 20 |
  Format-List TimeGenerated,SourceName,EventIdentifier,ProductName,Message | Out-String -Width 240`,
  };
  return [utf8,...(topic==='overview'||topic==='gpu'?[nvidiaLookup]:[]),'$Error.Clear()',scripts[topic],
    'if ($Error.Count -gt 0 -or $LASTEXITCODE) { exit 1 }'].join('\n');
}

const actions={
  dism_check_health:{label:'檢查 Windows 映像',detail:'DISM /Online /Cleanup-Image /CheckHealth',needsRestorePoint:false,risk:'low',recommendation:'allow'},
  sfc_scannow:{label:'掃描並修復系統檔案',detail:'sfc /scannow',needsRestorePoint:true,risk:'medium',recommendation:'allow'},
  dism_restore_health:{label:'修復 Windows 映像',detail:'DISM /Online /Cleanup-Image /RestoreHealth',needsRestorePoint:true,risk:'medium',recommendation:'allow'},
  restart_service:{label:'重新啟動 Windows 服務',detail:'Restart-Service',needsRestorePoint:false,risk:'medium',recommendation:'allow'},
  driver_repair:{label:'修復裝置',detail:'PnPUtil',needsRestorePoint:true,risk:'high',recommendation:'deny'},
  registry_set:{label:'寫入 Windows 登錄值',detail:'寫入登錄值',needsRestorePoint:true,risk:'high',recommendation:'deny'},
} as const;

const repairSchema=Type.Object({
  action:Type.Union([Type.Literal('dism_check_health'),Type.Literal('sfc_scannow'),Type.Literal('dism_restore_health'),
    Type.Literal('restart_service'),Type.Literal('driver_repair'),Type.Literal('registry_set')]),
  serviceName:Type.Optional(Type.String({pattern:'^[A-Za-z0-9._-]{1,64}(?![\\s\\S])',description:'Required for restart_service.'})),
  driverOp:Type.Optional(Type.Union([Type.Literal('rescan_devices'),Type.Literal('enable_device'),Type.Literal('cycle_device')],
    {description:'Required for driver_repair.'})),
  instanceId:Type.Optional(Type.String({pattern:'^[A-Za-z0-9\\\\&_.-]{1,200}(?![\\s\\S])',
    description:'Required for enable_device and cycle_device.'})),
  registryPath:Type.Optional(Type.String({minLength:1,maxLength:4096,pattern:'^[^\\x00-\\x1f]+(?![\\s\\S])',
    description:'Required for registry_set.'})),
  valueName:Type.Optional(Type.String({minLength:1,maxLength:256,pattern:'^[^\\x00\\r\\n]+(?![\\s\\S])',
    description:'Required for registry_set.'})),
  valueData:Type.Optional(Type.Union([Type.String(),Type.Number()],
    {description:'Required for registry_set. Use a decimal string for a QWord larger than 9007199254740991.'})),
  valueType:Type.Optional(Type.Union([Type.Literal('String'),Type.Literal('DWord'),Type.Literal('QWord'),Type.Literal('ExpandString')],
    {description:'Required for registry_set.'})),
  timeoutMs:Type.Optional(Type.Integer({minimum:1000,maximum:300_000})),
},strict);
type RepairArgs=Static<typeof repairSchema>;
type RepairParams=Omit<RepairArgs,'timeoutMs'>&{needsRestorePoint:boolean};
type ToolResult={ok:boolean;error?:string;timedOut?:boolean;aborted?:boolean};
type ElevatedResult=ToolResult&{message?:string;shortcutPath?:string;exitCode?:number;stdout?:string;stderr?:string;
  restorePoint?:Static<typeof restorePointSchema>};

const securityServices=new Set(['windefend','wdnissvc','sense','mpssvc','bfe','wscsvc','securityhealthservice']);
const deviceSwitch={rescan_devices:'/scan-devices',enable_device:'/enable-device',cycle_device:'/restart-device'} as const;

function registryPath(input:string) {
  const path=input.replaceAll('/','\\')
    .replace(/^(?:HKEY_LOCAL_MACHINE|HKLM):?\\/i,'HKLM:\\')
    .replace(/^(?:HKEY_CURRENT_USER|HKCU):?\\/i,'HKCU:\\');
  const lower=path.toLowerCase();
  if(!/^(?:hkcu:\\|hklm:\\(?:software|system\\currentcontrolset)\\)/.test(lower)||
    lower.slice(6).split('\\').some(part=>!part||part==='.'||part==='..')||
    /(?:^|\\)(?:sam|security|control\\lsa|windows defender|firewallpolicy)(?:\\|$)/.test(lower)||
    securityServices.has(/^hklm:\\system\\currentcontrolset\\services\\([^\\]+)/.exec(lower)?.[1]??''))
    return;
  return path;
}

function repairTarget(args:RepairArgs) {
  const {action,serviceName,driverOp,instanceId,valueName,valueData,valueType}=args;
  const {detail}=actions[action];
  if(action==='restart_service')return serviceName?`${detail} -Name ${serviceName}`:undefined;
  if(action==='driver_repair'){
    if(!driverOp||(driverOp!=='rescan_devices'&&!instanceId))return;
    return [detail,deviceSwitch[driverOp],driverOp==='rescan_devices'?undefined:instanceId].filter(Boolean).join(' ');
  }
  if(action==='registry_set'){
    if(valueName===undefined||valueData===undefined||valueType===undefined)return;
    if(valueType==='DWord'||valueType==='QWord'){
      if(typeof valueData==='number'?(!Number.isSafeInteger(valueData)||valueData<0):!/^[0-9]{1,20}(?![\s\S])/.test(valueData))return;
      if(BigInt(valueData)>(valueType==='DWord'?0xffffffffn:0xffffffffffffffffn))return;
    }
    return `${args.registryPath}\n名稱 ${JSON.stringify(valueName)}\n類型 ${valueType}`;
  }
  return detail;
}

const restorePointSchema=Type.Object({attempted:Type.Boolean(),created:Type.Boolean(),warning:Type.String()},strict);
const resultSchema=Type.Object({
  exitCode:Type.Integer(),stdout:Type.String(),stderr:Type.String(),restorePoint:restorePointSchema,
},strict);

const runner=String.raw`param([string]$OwnerSid)
${utf8}
$ErrorActionPreference = 'Stop'
$params = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'params.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$restorePoint = @{ attempted = $false; created = $false; warning = '' }
if ($params.needsRestorePoint) {
  $restorePoint.attempted = $true
  try {
    Checkpoint-Computer -Description ("Mira Repair: " + $params.action) -RestorePointType MODIFY_SETTINGS -ErrorAction Stop -WarningAction Stop
    $restorePoint.created = $true
  } catch {
    $restorePoint.warning = $_.Exception.Message
  }
}

function Invoke-NativeRepair($binary, $arguments) {
  $ErrorActionPreference = 'Continue'
  & (Join-Path "$env:SystemRoot\System32" $binary) @arguments
  $script:exitCode = $LASTEXITCODE
}

$exitCode = 0
$stdout = ''
$stderr = ''
try {
  $output = & {
    switch ($params.action) {
      'dism_check_health' { Invoke-NativeRepair 'dism.exe' @('/Online','/Cleanup-Image','/CheckHealth') }
      'sfc_scannow' { Invoke-NativeRepair 'sfc.exe' @('/scannow') }
      'dism_restore_health' { Invoke-NativeRepair 'dism.exe' @('/Online','/Cleanup-Image','/RestoreHealth') }
      'restart_service' { Restart-Service -Name $params.serviceName -PassThru | Format-Table Name,Status }
      'driver_repair' {
        switch ($params.driverOp) {
          'rescan_devices' { Invoke-NativeRepair 'pnputil.exe' @('/scan-devices') }
          'enable_device' { Invoke-NativeRepair 'pnputil.exe' @('/enable-device',$params.instanceId) }
          'cycle_device' { Invoke-NativeRepair 'pnputil.exe' @('/restart-device',$params.instanceId) }
        }
      }
      'registry_set' {
        $subkey = $params.registryPath.Substring(6)
        if ($params.registryPath.StartsWith('HKLM:\')) {
          $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($subkey, $true)
        } else {
          $key = [Microsoft.Win32.Registry]::Users.OpenSubKey("$OwnerSid\$subkey", $true)
        }
        if ($null -eq $key) { throw 'The registry key does not exist.' }
        try {
          $value = switch ($params.valueType) {
            'DWord' { [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$params.valueData), 0) }
            'QWord' { [BitConverter]::ToInt64([BitConverter]::GetBytes([uint64]$params.valueData), 0) }
            default { [string]$params.valueData }
          }
          $key.SetValue($params.valueName, $value, [Microsoft.Win32.RegistryValueKind]$params.valueType)
        } finally { $key.Dispose() }
      }
      default { throw 'Unknown repair action.' }
    }
  } 2>&1
  $stdout = $output | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | Out-String -Width 240
  $stderr = $output | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | Out-String -Width 240
} catch {
  $exitCode = 1
  $stderr = $_.ToString()
}
$json = @{ exitCode = $exitCode; stdout = $stdout; stderr = $stderr; restorePoint = $restorePoint } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'result.json'), $json, [Text.UTF8Encoding]::new($false))
`;

const launchSetup=String.raw`$ErrorActionPreference = 'Stop'
$directory = $env:MIRA_SYSTEM_REPAIR_DIRECTORY
$powershell = Join-Path $PSHOME 'powershell.exe'
$system32 = Join-Path $env:SystemRoot 'System32'
$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $directory 'runner.ps1') +
  '" -OwnerSid ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
`;

async function defaultElevatedRunner({stateDirectory,params,timeoutMs,signal}:{
  stateDirectory:string;params:RepairParams;timeoutMs:number;signal?:AbortSignal;
}):Promise<ElevatedResult> {
  if(process.platform!=='win32')return {ok:false,error:'windows-required'};
  const directory=join(stateDirectory,'system-repairs',randomUUID());
  const resultPath=join(directory,'result.json');
  const system32=join(process.env.SystemRoot??'C:\\Windows','System32');
  const powershell=join(system32,'WindowsPowerShell','v1.0','powershell.exe');
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,'params.json'),JSON.stringify(params),'utf8');
  writeFileSync(join(directory,'runner.ps1'),runner,'ascii');

  const run=promisify(execFile);
  const env={...sanitizeWorkspaceEnv(process.env),MIRA_SYSTEM_REPAIR_DIRECTORY:directory};
  const shell=(script:string,timeout:number)=>run(powershell,['-NoProfile','-NonInteractive','-Command',utf8+'\n'+launchSetup+script],
    {cwd:system32,timeout,signal,windowsHide:true,env});
  try {
    await shell(`try {
  Start-Process -FilePath $powershell -ArgumentList $arguments -WorkingDirectory $system32 -Verb RunAs -Wait -PassThru -WindowStyle Hidden | Out-Null
} catch {
  for ($cause = $_.Exception; $null -ne $cause; $cause = $cause.InnerException) {
    if ($cause -is [ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 1223) { exit 1223 }
  }
  if ($_.Exception.Message.Contains([ComponentModel.Win32Exception]::new(1223).Message)) { exit 1223 }
  [Console]::Error.WriteLine($_.Exception.Message)
  if ($_.FullyQualifiedErrorId -eq 'InvalidOperationException,Microsoft.PowerShell.Commands.StartProcessCommand') { exit 125 }
  exit 1
}`,timeoutMs);
  }catch(error){
    const {code,killed,stderr,syscall}=error as {code?:number|string;killed?:boolean;stderr?:string;syscall?:string};
    if(code===1223||(code===125&&/\b(?:1223|cancell?ed)\b/i.test(stderr??'')))
      return {ok:false,error:'uac-cancelled',message:'使用者在 UAC 視窗取消了系統管理員授權。'};
    const unknownMessage='無法確認修復結果。修復可能仍在執行，請先確認狀態。';
    if(signal?.aborted)return {ok:false,error:'aborted',message:unknownMessage};
    if(killed)return {ok:false,error:'timeout',message:unknownMessage};
    if(code!==125&&!syscall?.startsWith('spawn '))return {ok:false,error:'repair-outcome-unknown',message:unknownMessage};
    const shortcutPath=join(directory,'run-as-administrator.lnk');
    try{
      await shell(`$path = Join-Path $directory 'run-as-administrator.lnk'
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
$shortcut.TargetPath = $powershell
$shortcut.Arguments = $arguments
$shortcut.WorkingDirectory = $system32
$shortcut.Save()
$bytes = [IO.File]::ReadAllBytes($path)
$bytes[0x15] = $bytes[0x15] -bor 0x20
[IO.File]::WriteAllBytes($path, $bytes)`,10_000);
      return {ok:false,error:'elevation-launch-failed',shortcutPath,
        message:'無法啟動系統管理員程序。可開啟捷徑完成這次修復，結果會寫入同一資料夾的 result.json。'};
    }catch{
      return {ok:false,error:'elevation-launch-failed',message:'無法啟動系統管理員程序，也無法建立備援捷徑。'};
    }
  }
  try {
    const result:unknown=JSON.parse(readFileSync(resultPath,'utf8'));
    if(Value.Check(resultSchema,result))return {...result,ok:result.exitCode===0};
  }catch{/* A completed launch without a readable result has an unknown repair outcome. */}
  return {ok:false,error:'repair-outcome-unknown',message:'系統管理員程序已結束，無法確認修復結果。請先確認狀態。'};
}

type SystemToolsOptions={
  stateDirectory:string;workId:string;defaultCwd:string;getMode:()=>PermissionMode;guard:()=>void;
  policy?:PermissionPolicy;approvalGate?:ApprovalGate;maskText?:(text:string)=>string;
  execute?:typeof executeWorkspaceCommand;elevatedRunner?:typeof defaultElevatedRunner;
};

export function systemToolsExtension(o:SystemToolsOptions) {
  const stateDirectory=resolve(o.stateDirectory);
  const execute=o.execute??executeWorkspaceCommand;
  const elevatedRunner=o.elevatedRunner??defaultElevatedRunner;

  async function audited(entry:Omit<PermissionAuditEntry,'at'|'workId'|'outcome'>,run:()=>ToolResult|Promise<ToolResult>) {
    const at=new Date().toISOString();
    let result:ToolResult;
    try{result=await run();}
    catch(error){result={ok:false,error:error instanceof Error?error.message:String(error)};}
    const {ok,error}=result;
    const outcome=ok?'success':result.timedOut||error==='timeout'?'timeout':
      result.aborted||error==='aborted'||error==='uac-cancelled'?'aborted':
      error==='permission-denied'||error==='denied'?'denied':
      error==='approval-unavailable'?'approval-unavailable':'error';
    appendPermissionAudit(stateDirectory,{...entry,at,workId:o.workId,outcome});
    return {output:[{type:'text' as const,text:JSON.stringify(o.maskText?maskStrings(result,o.maskText):result)}]};
  }

  return defineExtension({name:'mira-system-tools',tools:[
    defineTool({
      name:'diagnose_system',description:'Inspect Windows status without administrator privileges.',
      replay:'safe',executionMode:'sequential',parameters:diagnoseSchema,
      async execute(args,_api,{abortSignal}){
        o.guard();
        const mode=o.getMode(),{tier,reason}=classifyRead(o.defaultCwd,o.policy);
        const decision=effectiveDecision(tier,mode,{mainIsLocal:false,kind:'read'});
        return audited({tool:'diagnose_system',tier,decision,mode,target:args.topic,cwd:o.defaultCwd,reason},async()=>{
          if(decision==='deny')return {ok:false,error:'permission-denied'};
          if(!o.execute&&process.platform!=='win32')return {ok:false,error:'windows-required'};
          const result=await execute({command:diagnosticScript(args),cwd:o.defaultCwd,signal:abortSignal});
          return args.topic==='health'?{...result,note:healthNote}:result;
        });
      },
    }),
    defineTool({
      name:'run_system_repair',description:'Run a typed Windows repair with owner approval and a UAC prompt.',
      replay:'unsafe',executionMode:'sequential',parameters:repairSchema,
      async execute(args,_api,{abortSignal}){
        o.guard();
        const mode=o.getMode(),{action,timeoutMs=180_000,...targetArgs}=args;
        const {label,needsRestorePoint,risk,recommendation}=actions[action];
        const path=action==='registry_set'&&targetArgs.registryPath!==undefined?registryPath(targetArgs.registryPath):undefined;
        const blocked=(action==='restart_service'&&securityServices.has(targetArgs.serviceName?.toLowerCase()??''))||
          (action==='registry_set'&&targetArgs.registryPath!==undefined&&!path);
        const tier=blocked?'L3':'L2';
        const target=repairTarget({...args,registryPath:path??args.registryPath});
        const entry={tool:'run_system_repair' as const,tier,decision:blocked||mode==='plan'?'deny':'ask',mode,
          target:target??action,reason:blocked?'這個系統目標受到保護。':'這個操作需要擁有者核准和 Windows UAC。'} as const;
        return audited(entry,async()=>{
          if(entry.decision==='deny')return {ok:false,error:'permission-denied'};
          if(!target)return {ok:false,error:'invalid-arguments'};
          if(!o.approvalGate)return {ok:false,error:'approval-unavailable'};
          const explanation='允許後會跳出 Windows UAC 視窗。'+(needsRestorePoint
            ?'修復前會先嘗試建立系統還原點。若建立失敗，仍會執行修復並回報原因。'
            :'這個操作不會建立系統還原點。');
          const detail=action==='registry_set'?`${target}\n資料 ${JSON.stringify(args.valueData)}`:target;
          const decision=await o.approvalGate.request({workId:o.workId,kind:'system-repair',title:`允許${label}？`,
            detail,explanation,risk,recommendation,judgeSource:'規則說明',signal:abortSignal});
          if(decision!=='approved')return {ok:false,error:decision};
          if(abortSignal?.aborted)return {ok:false,error:'aborted'};
          o.guard();
          if(o.getMode()==='plan')return {ok:false,error:'permission-denied'};
          const params={...targetArgs,action,needsRestorePoint,...(path?{registryPath:path}:{})};
          return elevatedRunner({stateDirectory,params,timeoutMs,signal:abortSignal});
        });
      },
    }),
  ]});
}

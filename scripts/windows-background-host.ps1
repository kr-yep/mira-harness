param([Parameter(Mandatory=$true)][string]$Payload,[string]$Receipt,[string]$TokenPolicy)
$ErrorActionPreference = 'Stop'
$launchComplete = $false
$receiptAllowed = $false
function Publish-LaunchResult($Result,[bool]$Failure) {
  $json = $Result | ConvertTo-Json -Compress
  if ($script:receiptAllowed) {
    $temporary = $Receipt + '.' + [Guid]::NewGuid().ToString() + '.tmp'
    $stream = $null
    try {
      $bytes = [Text.UTF8Encoding]::new($false).GetBytes($json)
      $stream = [IO.File]::Open($temporary,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
      $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true); $stream.Dispose(); $stream = $null
      [IO.File]::Move($temporary,$Receipt) # Never overwrite an earlier attempt or follow a planted destination link.
    } finally {
      if ($stream) { $stream.Dispose() }
      if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
  } elseif ($Failure) { [Console]::Error.WriteLine($json) }
  else { [Console]::Out.WriteLine($json) }
}
try {
  $launch = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload)) | ConvertFrom-Json
  if (-not [IO.Path]::IsPathRooted($launch.executable) -or -not [IO.File]::Exists($launch.executable) -or
      -not [IO.Directory]::Exists($launch.cwd) -or -not [IO.Path]::IsPathRooted($launch.log)) { throw 'invalid-host-launch' }
  if ($Receipt) {
    $logParent = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($launch.log))
    if (-not [IO.Path]::IsPathRooted($Receipt) -or
        -not [string]::Equals([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Receipt)),$logParent,[StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($Receipt) -notmatch '^\.host-launch-[a-f0-9-]{36}\.json$' -or [IO.File]::Exists($Receipt)) { throw 'invalid-host-launch' }
    $receiptAllowed = $true
  }
  if ($PSBoundParameters.ContainsKey('TokenPolicy')) {
    $tokenScript = [IO.Path]::Combine($PSScriptRoot, 'windows-host-token.ps1')
    if (-not [IO.File]::Exists($tokenScript)) { throw 'token-script-missing' }
    . $tokenScript
    Apply-HostTokenPolicy -TokenPolicy $TokenPolicy
  }
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class MiraBackgroundHost {
  [StructLayout(LayoutKind.Sequential)] struct Security { public int size; public IntPtr descriptor; public int inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
    public int size; public string reserved,desktop,title; public int x,y,xSize,ySize,xCount,yCount,fill,flags;
    public short show,reservedSize; public IntPtr reservedPtr,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process,thread; public int pid,tid; }
  [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup startup; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct FileInfo {
    public uint attributes,creationLow,creationHigh,accessLow,accessHigh,writeLow,writeHigh,volume,sizeHigh,sizeLow,links,indexHigh,indexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string name,uint access,uint share,ref Security security,uint disposition,uint flags,IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr processSecurity,IntPtr threadSecurity,bool inherit,uint flags,IntPtr environment,string cwd,ref StartupEx startup,out ProcessInfo info);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr bytes);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr bytes,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr handle,out FileInfo info);
  [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
  static string Quote(string value) {
    var result=new StringBuilder("\""); int slashes=0;
    foreach(char ch in value) { if(ch=='\\'){slashes++;continue;} if(ch=='\"'){result.Append('\\',slashes*2+1);result.Append(ch);} else {result.Append('\\',slashes);result.Append(ch);} slashes=0; }
    return result.Append('\\',slashes*2).Append('"').ToString();
  }
  public static int Start(string executable,string[] args,string cwd,string log) {
    var command=new StringBuilder(Quote(executable)); foreach(string arg in args)command.Append(' ').Append(Quote(arg));
    if(command.Length>32766)throw new Exception("host-command-too-long");
    var security=new Security{size=Marshal.SizeOf(typeof(Security)),inherit=1};
    IntPtr output=new IntPtr(-1),input=new IntPtr(-1),attributes=IntPtr.Zero,handles=IntPtr.Zero; bool initialized=false; var info=new ProcessInfo();
    try {
      output=CreateFileW(log,4,7,ref security,4,128|0x00200000,IntPtr.Zero); // append only; open reparse point itself, never its target
      input=CreateFileW("NUL",0x80000000,3,ref security,3,128,IntPtr.Zero);
      if(output==new IntPtr(-1)||input==new IntPtr(-1))throw new Exception("host-log-open-failed");
      FileInfo file;
      if(GetFileType(output)!=1||!GetFileInformationByHandle(output,out file)||(file.attributes&(0x10|0x400))!=0||file.links!=1)
        throw new Exception("unsafe-host-log");
      IntPtr bytes=IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref bytes);
      if(bytes==IntPtr.Zero)throw new Exception("host-launch-preparation-failed");
      attributes=Marshal.AllocHGlobal(bytes);
      if(!InitializeProcThreadAttributeList(attributes,1,0,ref bytes))throw new Exception("host-launch-preparation-failed");
      initialized=true;handles=Marshal.AllocHGlobal(IntPtr.Size*2);
      Marshal.WriteIntPtr(handles,0,input);Marshal.WriteIntPtr(handles,IntPtr.Size,output);
      if(!UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),handles,new IntPtr(IntPtr.Size*2),IntPtr.Zero,IntPtr.Zero))
        throw new Exception("host-launch-preparation-failed");
      var startup=new StartupEx{attributes=attributes,startup=new Startup{size=Marshal.SizeOf(typeof(StartupEx)),flags=0x100,input=input,output=output,error=output}};
      // A user-owned daemon must outlive its terminal/tool Job. Never alter that Job or retry without breakaway.
      if(!CreateProcessW(executable,command,IntPtr.Zero,IntPtr.Zero,true,0x01000000|0x08000000|0x80000,IntPtr.Zero,cwd,ref startup,out info))
        throw new Exception("host-background-create-failed:"+Marshal.GetLastWin32Error());
      return info.pid;
    } finally {
      if(info.thread!=IntPtr.Zero)CloseHandle(info.thread); if(info.process!=IntPtr.Zero)CloseHandle(info.process);
      if(initialized)DeleteProcThreadAttributeList(attributes);
      if(handles!=IntPtr.Zero)Marshal.FreeHGlobal(handles); if(attributes!=IntPtr.Zero)Marshal.FreeHGlobal(attributes);
      if(input!=new IntPtr(-1))CloseHandle(input); if(output!=new IntPtr(-1))CloseHandle(output);
    }
  }
}
'@
  $childId = [MiraBackgroundHost]::Start([string]$launch.executable,[string[]]$launch.args,[string]$launch.cwd,[string]$launch.log)
  $launchComplete = $true
  Publish-LaunchResult @{pid=$childId;independent=$true} $false
} catch {
  $reason = 'host-launch-preparation-failed'
  if ($_.Exception.Message -match '(host-background-create-failed:\d+|host-log-open-failed|unsafe-host-log|host-command-too-long|invalid-host-launch)') { $reason = $Matches[1] }
  $phase = if ($launchComplete) { 'post-create' } else { 'pre-create' }
  try { Publish-LaunchResult @{kind='windows-host-launch-failed';phase=$phase;reason=$reason} $true }
  catch { [Console]::Error.WriteLine('{"kind":"windows-host-launch-failed","phase":"post-create","reason":"host-launch-preparation-failed"}') }
  exit 1
}

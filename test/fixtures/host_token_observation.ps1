param([Parameter(Mandatory=$true)][int]$TargetProcessId)
$ErrorActionPreference='Stop'
# Read-only acceptance probe. Never adjusts a token or opens a process for write/termination.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class MiraTokenObservation {
 [DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
 [DllImport("advapi32.dll",SetLastError=true)]static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
 [DllImport("advapi32.dll",SetLastError=true)]static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr buffer,int length,out int needed);
 [DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr handle);
 public class Result {public string userSid,integritySid;public int integrityRid,elevated,elevationType;public string[] enabledPrivilegeLuids;public string[] presentPrivilegeLuids;public string[] defaultPrivilegeLuids;}
 static IntPtr Read(IntPtr token,int kind) {
  int size;GetTokenInformation(token,kind,IntPtr.Zero,0,out size);
  if(size<=0||size>1048576)throw new Win32Exception(Marshal.GetLastWin32Error());
  IntPtr buffer=Marshal.AllocHGlobal(size);
  if(!GetTokenInformation(token,kind,buffer,size,out size)){int error=Marshal.GetLastWin32Error();Marshal.FreeHGlobal(buffer);throw new Win32Exception(error);}
  return buffer;
 }
 public static Result Inspect(int pid) {
  IntPtr process=OpenProcess(0x1000,false,pid),token=IntPtr.Zero;
  if(process==IntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error());
  try {
   if(!OpenProcessToken(process,8,out token))throw new Win32Exception(Marshal.GetLastWin32Error());
   var r=new Result();IntPtr b=IntPtr.Zero;
   try{b=Read(token,1);r.userSid=new SecurityIdentifier(Marshal.ReadIntPtr(b)).Value;}finally{if(b!=IntPtr.Zero)Marshal.FreeHGlobal(b);b=IntPtr.Zero;}
   try{b=Read(token,25);r.integritySid=new SecurityIdentifier(Marshal.ReadIntPtr(b)).Value;string[] parts=r.integritySid.Split('-');r.integrityRid=int.Parse(parts[parts.Length-1]);}finally{if(b!=IntPtr.Zero)Marshal.FreeHGlobal(b);b=IntPtr.Zero;}
   try{b=Read(token,20);r.elevated=Marshal.ReadInt32(b);}finally{if(b!=IntPtr.Zero)Marshal.FreeHGlobal(b);b=IntPtr.Zero;}
   try{b=Read(token,18);r.elevationType=Marshal.ReadInt32(b);}finally{if(b!=IntPtr.Zero)Marshal.FreeHGlobal(b);b=IntPtr.Zero;}
   try{b=Read(token,3);int count=Marshal.ReadInt32(b);if(count<0||count>1024)throw new Exception("invalid privilege count");var enabled=new List<string>();var present=new List<string>();var defaults=new List<string>();for(int i=0;i<count;i++){int p=4+i*12;string luid=Marshal.ReadInt32(b,p+4)+":"+unchecked((uint)Marshal.ReadInt32(b,p));present.Add(luid);int flags=Marshal.ReadInt32(b,p+8);if((flags&2)!=0)enabled.Add(luid);if((flags&1)!=0)defaults.Add(luid);}enabled.Sort();present.Sort();defaults.Sort();r.enabledPrivilegeLuids=enabled.ToArray();r.presentPrivilegeLuids=present.ToArray();r.defaultPrivilegeLuids=defaults.ToArray();}finally{if(b!=IntPtr.Zero)Marshal.FreeHGlobal(b);}
   return r;
  }finally{if(token!=IntPtr.Zero)CloseHandle(token);CloseHandle(process);}
 }
}
'@
$caller=[MiraTokenObservation]::Inspect($PID)
$target=[MiraTokenObservation]::Inspect($TargetProcessId)
$extra=@($target.enabledPrivilegeLuids | Where-Object { $_ -notin $caller.enabledPrivilegeLuids })
$sameUser=$caller.userSid -eq $target.userSid
$noElevation=$target.integrityRid -le $caller.integrityRid -and $target.elevated -le $caller.elevated -and $extra.Count -eq 0
@{observedAt=[DateTime]::UtcNow.ToString('o');callerPid=$PID;targetPid=$TargetProcessId;caller=$caller;target=$target;sameUser=$sameUser;noElevationObserved=$noElevation;additionalEnabledPrivilegeLuids=$extra} | ConvertTo-Json -Depth 5 -Compress


param([Parameter(Mandatory=$true)][string]$Payload)
$ErrorActionPreference = 'Stop'

# Pre-invocation validation and receipt path generation
try {
  $payloadBytes = [Convert]::FromBase64String($Payload)
  $launch = [Text.Encoding]::UTF8.GetString($payloadBytes) | ConvertFrom-Json
  if (-not [IO.Path]::IsPathRooted($launch.executable) -or
      -not [IO.File]::Exists($launch.executable) -or
      -not [IO.Directory]::Exists($launch.cwd) -or
      -not [IO.Path]::IsPathRooted($launch.log)) {
    throw 'invalid-host-launch'
  }

  $logFull = [IO.Path]::GetFullPath($launch.log)
  $logParent = [IO.Path]::GetDirectoryName($logFull)
  if ([string]::IsNullOrEmpty($logParent) -or -not [IO.Directory]::Exists($logParent)) {
    throw 'log-parent-missing'
  }

  $receiptGuid = [Guid]::NewGuid().ToString()
  $receiptPath = [IO.Path]::Combine($logParent, ".host-launch-$receiptGuid.json")
  if ([IO.File]::Exists($receiptPath)) {
    throw 'receipt-collision'
  }

  $systemRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  $powerShellExe = [IO.Path]::Combine($systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (-not [IO.File]::Exists($powerShellExe)) {
    throw 'powershell-missing'
  }

  $helperScript = [IO.Path]::Combine($PSScriptRoot, 'windows-background-host.ps1')
  if (-not [IO.File]::Exists($helperScript)) {
    throw 'helper-missing'
  }

  $tokenScript = [IO.Path]::Combine($PSScriptRoot, 'windows-host-token.ps1')
  if (-not [IO.File]::Exists($tokenScript)) {
    throw 'token-script-missing'
  }
  . $tokenScript
  $tokenPolicy = New-HostTokenPolicy

  $commandLine = "`"$powerShellExe`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$helperScript`" -Payload `"$Payload`" -Receipt `"$receiptPath`" -TokenPolicy `"$tokenPolicy`""
  if ($commandLine.Length -gt 32766) {
    throw 'command-too-long'
  }
} catch {
  $err = @{
    kind   = 'windows-host-launch-failed'
    phase  = 'pre-create'
    reason = 'host-broker-preparation-failed'
  } | ConvertTo-Json -Compress
  [Console]::Error.WriteLine($err)
  exit 1
}

# Single WMI process creation
$wmiInvoked = $false
try {
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{
    ShowWindow  = [uint16]0
    # Leave CreateFlags unspecified. ShowWindow hides this helper; forcing console flags can reject or prevent PowerShell startup.
  } -ClientOnly

  $wmiInvoked = $true
  $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine               = $commandLine
    ProcessStartupInformation = $startup
  }
} catch {
  if (-not $wmiInvoked) {
    $err = @{
      kind   = 'windows-host-launch-failed'
      phase  = 'pre-create'
      reason = 'host-broker-preparation-failed'
    } | ConvertTo-Json -Compress
    [Console]::Error.WriteLine($err)
    exit 1
  }
  $unconfirmed = @{
    state         = 'startup-unconfirmed'
    launchReceipt = $receiptPath
  } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($unconfirmed)
  exit 0
}

$retCode = [uint32]0
if ($null -eq $result -or -not [uint32]::TryParse([string]$result.ReturnValue,[ref]$retCode)) {
  [Console]::Out.WriteLine((@{state='startup-unconfirmed';launchReceipt=$receiptPath} | ConvertTo-Json -Compress))
  exit 0
}
if ($retCode -ne 0) {
  $err = @{
    kind   = 'windows-host-launch-failed'
    phase  = 'pre-create'
    reason = "host-broker-create-failed:$retCode"
  } | ConvertTo-Json -Compress
  [Console]::Error.WriteLine($err)
  exit 1
}

# Receipt inspection (at most 45s, within the caller's 60s helper deadline)
$stopwatch = [Diagnostics.Stopwatch]::StartNew()
while ($stopwatch.ElapsedMilliseconds -lt 45000) {
  if ([IO.File]::Exists($receiptPath)) {
    try {
      $fi = [IO.FileInfo]::new($receiptPath)
      if (($fi.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
          ($fi.Attributes -band [IO.FileAttributes]::Directory) -ne 0 -or
          $fi.Length -gt 4096) {
        break
      }

      $stream = $null
      try {
        $stream = [IO.File]::Open($receiptPath,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
        $buffer = [byte[]]::new(4097); $total = 0
        while ($total -lt $buffer.Length) {
          $read = $stream.Read($buffer,$total,$buffer.Length-$total)
          if ($read -eq 0) { break }; $total += $read
        }
        if ($total -gt 4096) { break }
        $rawText = [Text.UTF8Encoding]::new($false,$true).GetString($buffer,0,$total)
      } finally { if ($stream) { $stream.Dispose() } }
      $receipt = $rawText | ConvertFrom-Json
      if ($null -eq $receipt) {
        break
      }

      if ($null -ne $receipt.pid -and $receipt.independent -is [bool] -and $receipt.independent -eq $true) {
        $pidNum = $receipt.pid
        if (($pidNum -is [int] -or $pidNum -is [long]) -and [int64]$pidNum -gt 0 -and [int64]$pidNum -le [int32]::MaxValue) {
          $successObj = @{
            pid         = [int64]$pidNum
            independent = $true
          } | ConvertTo-Json -Compress
          [Console]::Out.WriteLine($successObj)
          exit 0
        }
      }

      if ($receipt.kind -eq 'windows-host-launch-failed' -and $receipt.phase -eq 'pre-create') {
        $reason = [string]$receipt.reason
        if ($reason -match '^(host-background-create-failed:\d+|host-log-open-failed|unsafe-host-log|host-command-too-long|invalid-host-launch|host-launch-preparation-failed)$') {
          $failObj = @{
            kind   = 'windows-host-launch-failed'
            phase  = 'pre-create'
            reason = $reason
          } | ConvertTo-Json -Compress
          [Console]::Error.WriteLine($failObj)
          exit 1
        }
      }
      break
    } catch {
      break
    }
  }
  Start-Sleep -Milliseconds 100
}

# Ambiguity fallback (timeout, reparse/oversize/malformed receipt, or post-create failure)
$unconfirmed = @{
  state         = 'startup-unconfirmed'
  launchReceipt = $receiptPath
} | ConvertTo-Json -Compress
[Console]::Out.WriteLine($unconfirmed)
exit 0

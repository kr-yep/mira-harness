# update-clis.ps1 — 檢查並更新 Mira 用的 CLI（只在有新版本時才動）
# 不做強制排程更新；Mira 在開新對話時自動觸發，指令本身負責限流。
# 一般執行：24 小時內已檢查過就跳過。-Force：忽略限流立即檢查（老大口播用）。
param([switch]$Force, [string]$StateDir = '', [switch]$SkipBinaries)

$ErrorActionPreference = 'Continue'
$base = if ($StateDir) { $StateDir }
elseif ($env:MIRA_CLI_UPDATE_DIR) { $env:MIRA_CLI_UPDATE_DIR }
else { Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')) '.runtime\cli-update' }
$base = (New-Item -ItemType Directory -Path $base -Force -ErrorAction Stop).FullName
$log = Join-Path $base 'cli-update-log.txt'
$stateFile = Join-Path $base 'cli-update-state.json'
$lockFile = Join-Path $base 'cli-update.lock'
function Log($msg) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg" | Add-Content -LiteralPath $log -Encoding UTF8 }

function ReadState() {
  if (Test-Path -LiteralPath $stateFile) { try { return Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json } catch { return $null } }
  return $null
}

function NeedUpdate($pkg, $installed) {
  $latest = (npm view $pkg version 2>$null).Trim()
  if (-not $latest) { return $false }
  return ($latest -ne $installed.Trim())
}

# The OS releases the exclusive lock even if PowerShell exits unexpectedly.
try {
  $lock = [IO.File]::Open($lockFile, 'OpenOrCreate', 'ReadWrite', 'None')
} catch [IO.IOException] {
  Log 'check skipped: could not acquire update lock'
  exit 0
}

try {
  $state = ReadState
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $needBinaryCheck = (-not $SkipBinaries) -and ($Force -or -not $state -or -not $state.lastCheck -or ($now - [long]$state.lastCheck) -ge 86400)
  $needModelRefresh = $Force -or -not $state -or -not $state.lastModelRefresh -or ($now - [long]$state.lastModelRefresh) -ge 86400

  if (-not $needBinaryCheck -and -not $needModelRefresh) {
    if ($SkipBinaries -and (-not $state -or -not $state.lastCheck -or ($now - [long]$state.lastCheck) -ge 86400)) {
      Log 'binary check deferred: host work is active'
    } else {
      Log 'check skipped: ran within the last 24h'
    }
    exit 0
  }

  Log '=== CLI check start ==='
  $newState = @{
    lastCheck = $state.lastCheck
    lastModelRefresh = $state.lastModelRefresh
  }

  if ($needBinaryCheck) {
    $claudeRaw = (claude --version 2>&1 | Out-String)
    $claudeMatch = [regex]::Match($claudeRaw, '([\d.]+)')
    $claudeVer = if ($claudeMatch.Success) { $claudeMatch.Groups[1].Value } else { '' }
    if ($claudeVer -and (NeedUpdate '@anthropic-ai/claude-code' $claudeVer)) {
      claude update
      Log "claude updated: $claudeVer -> $(claude --version 2>&1)"
    } else {
      Log "claude: up to date ($claudeVer)"
    }

    $piVer = (pi --version 2>&1 | Out-String).Trim()
    if ($piVer -and (NeedUpdate '@earendil-works/pi-coding-agent' $piVer)) {
      pi update --self
      Log "pi updated: $piVer -> $(pi --version 2>&1)"
    } else {
      Log "pi: up to date ($piVer)"
    }
    $newState.lastCheck = $now
  } elseif ($SkipBinaries) {
    Log 'binary check deferred: host work is active'
  }

  if ($needModelRefresh) {
    pi update --models
    $newState.lastModelRefresh = $now
    Log 'Model catalog refreshed'
  }
  $newState | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
  Log '=== Done ==='
} finally {
  $lock.Dispose()
}

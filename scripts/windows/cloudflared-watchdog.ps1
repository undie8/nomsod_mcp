param(
  [string]$Root = "",
  # Test hooks: evaluate and report the decision without touching processes or tasks.
  [switch]$DryRun,
  [string]$StatePath = "",
  [string]$OriginHealthUrl = "",
  [string]$ReadyUrl = "",
  [ValidateSet("auto", "running", "missing")]
  [string]$AssumeProcess = "auto"
)

# Decision rules mirror src/supervisor/tunnel-watchdog.ts. Only local signals are
# trusted: the public hostname is load-balanced across every node's connector, so a
# failed public probe says nothing about this node and must never trigger a restart.

$ErrorActionPreference = "SilentlyContinue"

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

function Get-DotEnvValue {
  param([string]$Key)

  $envFile = Join-Path $Root ".env"
  if (-not (Test-Path $envFile)) { return "" }

  foreach ($line in [IO.File]::ReadAllLines($envFile, [Text.Encoding]::UTF8)) {
    if ($line -match ("^" + [Regex]::Escape($Key) + "=(.*)$")) {
      return $Matches[1].Trim().Trim('"').Trim("'")
    }
  }

  return ""
}

$TunnelId = Get-DotEnvValue "NOMSOD_TUNNEL_ID"
$TaskName = "NomsodMCP-Cloudflared"
$LogFile = Join-Path $Root "data\logs\cloudflared-watchdog.log"
if (-not $StatePath) { $StatePath = Join-Path $Root "data\cloudflared-watchdog.state.json" }

$gatewayPort = Get-DotEnvValue "NOMSOD_GATEWAY_PORT"
if (-not $gatewayPort) { $gatewayPort = "3219" }
$metricsPort = Get-DotEnvValue "NOMSOD_CLOUDFLARED_METRICS_PORT"
if (-not $metricsPort) { $metricsPort = "34106" }
if (-not $OriginHealthUrl) { $OriginHealthUrl = "http://127.0.0.1:$gatewayPort/health" }
if (-not $ReadyUrl) { $ReadyUrl = "http://127.0.0.1:$metricsPort/ready" }

$FailureThreshold = 3
$ResumeGraceSeconds = 180
$MaxBackoffSeconds = 1800

function Invoke-TruncateLogIfOversize([string]$Path, [int64]$MaxBytes = 5242880) {
  if ($DryRun) { return }
  try {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $info = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if (-not $info -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $info.Length -lt $MaxBytes) { return }
    Copy-Item -LiteralPath $Path -Destination "$Path.1" -Force -ErrorAction SilentlyContinue
    $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
    try {
      $fs.SetLength(0)
    } finally {
      $fs.Dispose()
    }
  } catch {}
}

function Write-Log([string]$Message) {
  if ($DryRun) { return }
  try {
    $dir = Split-Path -Parent $LogFile
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    if ((Test-Path $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -ge 2097152) {
      Move-Item -LiteralPath $LogFile -Destination "$LogFile.1" -Force -ErrorAction SilentlyContinue
    }
    $line = "[{0}] {1}{2}" -f ([DateTime]::UtcNow.ToString("o")), $Message, [Environment]::NewLine
    [IO.File]::AppendAllText($LogFile, $line, (New-Object Text.UTF8Encoding($false)))
  } catch {}
}

function Read-State {
  $state = [ordered]@{ failures = 0; restartStreak = 0; backoffUntil = 0; drained = $false; lastRunAt = 0; lastReason = "" }
  try {
    if (Test-Path $StatePath) {
      $saved = Get-Content -Raw -Path $StatePath | ConvertFrom-Json
      foreach ($key in @($state.Keys)) {
        if ($null -ne $saved.$key) { $state[$key] = $saved.$key }
      }
    }
  } catch {}
  return $state
}

function Save-State($state) {
  try {
    $dir = Split-Path -Parent $StatePath
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    [IO.File]::WriteAllText($StatePath, ($state | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
  } catch {}
}

function Get-Json([string]$Url) {
  try {
    return Invoke-RestMethod -UseBasicParsing -Uri $Url -TimeoutSec 3
  } catch {
    return $null
  }
}

function Get-TunnelProcess {
  if ($AssumeProcess -eq "running") { return [pscustomobject]@{ ProcessId = 0 } }
  if ($AssumeProcess -eq "missing") { return $null }
  if (-not $TunnelId) { return $null }

  Get-CimInstance Win32_Process |
    Where-Object {
      $_.Name -ieq "cloudflared.exe" -and
      $_.CommandLine -match [Regex]::Escape($TunnelId)
    } |
    Select-Object -First 1
}

function Stop-Connector($proc) {
  if ($DryRun) { return }
  & schtasks.exe /End /TN $TaskName 1>$null 2>$null
  if ($proc -and $proc.ProcessId) { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Start-Connector {
  if ($DryRun) { return }
  & schtasks.exe /Run /TN $TaskName 1>$null 2>$null
}

if (-not $TunnelId -and $AssumeProcess -eq "auto") {
  Write-Log "NOMSOD_TUNNEL_ID is not configured."
  exit 2
}

if (-not $DryRun) {
  $updaterLock = Join-Path $Root "data\updater.lock"
  if (Test-Path -LiteralPath $updaterLock) {
    try {
      $lockAge = ([DateTime]::UtcNow - (Get-Item -LiteralPath $updaterLock).LastWriteTimeUtc).TotalMinutes
      if ($lockAge -lt 10) { exit 0 }
    } catch {}
  }
}

$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Invoke-TruncateLogIfOversize (Join-Path $Root "data\logs\cloudflared.log") 5242880
$state = Read-State
$previousRunAt = [int64]$state.lastRunAt
$state.lastRunAt = $now

$proc = Get-TunnelProcess
$health = Get-Json $OriginHealthUrl
$originHealthy = [bool]($health -and $health.ok)
$drainRecommended = [bool]($originHealthy -and $health.cluster -and $health.cluster.drainRecommended)
$ready = Get-Json $ReadyUrl
$isReady = [bool]($ready -and [int]$ready.readyConnections -ge 1)

$action = "none"
$reason = ""

if ($drainRecommended) {
  if ($state.drained -and -not $proc) {
    $reason = "drained"
  } else {
    $state.drained = $true
    $state.failures = 0
    $action = "drain"
    $reason = "a ready peer hub sees more devices than this hub"
  }
} elseif ($state.drained) {
  $state.drained = $false
  $state.failures = 0
  $action = "resume"
  $reason = if ($originHealthy) { "drain no longer recommended" } else { "origin unhealthy; not draining blind" }
} elseif ($previousRunAt -gt 0 -and ($now - $previousRunAt) -gt ($ResumeGraceSeconds * 1000)) {
  # After sleep or missed triggers, give edge connections time to re-register.
  $state.failures = 0
  $reason = "resume grace after missed checks"
  if (-not $proc) { $action = "start" }
} elseif (-not $proc) {
  $state.failures = 0
  $action = "start"
  $reason = "connector process missing"
} elseif ($isReady) {
  $state.failures = 0
  $state.restartStreak = 0
  $state.backoffUntil = 0
  $reason = "ready"
} else {
  $state.failures = [int]$state.failures + 1
  if ($state.failures -lt $FailureThreshold) {
    $reason = "connector not ready ($($state.failures)/$FailureThreshold)"
  } elseif ($now -lt [int64]$state.backoffUntil) {
    $reason = "connector not ready; restart backoff active"
  } else {
    $state.failures = 0
    $state.restartStreak = [int]$state.restartStreak + 1
    $exponent = [Math]::Min([int]$state.restartStreak - 1, 5)
    $state.backoffUntil = $now + [Math]::Min($MaxBackoffSeconds, 60 * [Math]::Pow(2, $exponent)) * 1000
    $action = "restart"
    $reason = "connector not ready for $FailureThreshold consecutive checks"
  }
}

switch ($action) {
  "drain" {
    Stop-Connector $proc
  }
  "restart" {
    Stop-Connector $proc
    if (-not $DryRun) { Start-Sleep -Milliseconds 500 }
    Start-Connector
  }
  default {
    if ($action -eq "start" -or $action -eq "resume") { Start-Connector }
  }
}

if ($action -ne "none" -or $reason -ne $state.lastReason) {
  $detail = "origin=$originHealthy ready=$isReady process=$([bool]$proc) drain=$drainRecommended"
  if ($action -ne "none") { Write-Log "action=$action reason=$reason $detail" }
  elseif ($reason -notmatch '^(ready|drained)$' -or $state.lastReason -match 'not ready') { Write-Log "state: $reason $detail" }
}
$state.lastReason = $reason
if (-not $DryRun -or $PSBoundParameters.ContainsKey("StatePath")) { Save-State $state }

if ($DryRun) { Write-Output "ACTION=$action REASON=$reason" }
exit 0

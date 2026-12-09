param(
  [Parameter(Mandatory = $true)]
  [string]$Root
)

$ErrorActionPreference = "SilentlyContinue"

function Get-EnvValue {
  param([string]$Name, [string]$DefaultValue)

  $envFile = Join-Path $Root ".env"
  if (-not (Test-Path $envFile)) { return $DefaultValue }

  foreach ($line in [IO.File]::ReadAllLines($envFile)) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }

    $equals = $trimmed.IndexOf("=")
    if ($equals -le 0) { continue }

    $key = $trimmed.Substring(0, $equals).Trim()
    if ($key -ne $Name) { continue }

    $value = $trimmed.Substring($equals + 1).Trim()
    if (
      ($value.StartsWith('"') -and $value.EndsWith('"')) -or
      ($value.StartsWith("'") -and $value.EndsWith("'"))
    ) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    return $value
  }

  return $DefaultValue
}

function Format-HealthHost {
  param([string]$HostValue)

  if ([string]::IsNullOrWhiteSpace($HostValue) -or $HostValue -in @("0.0.0.0", "::", "[::]")) {
    return "127.0.0.1"
  }

  if ($HostValue.Contains(":") -and -not $HostValue.StartsWith("[")) {
    return "[$HostValue]"
  }

  return $HostValue
}

function Write-WatchdogLog {
  param([string]$Message)

  $logDir = Join-Path $Root "data\logs"
  [IO.Directory]::CreateDirectory($logDir) | Out-Null
  $logFile = Join-Path $logDir "watchdog.log"
  $line = "[{0}] {1}{2}" -f ([DateTime]::UtcNow.ToString("o")), $Message, [Environment]::NewLine

  try {
    if ((Test-Path $logFile) -and (Get-Item $logFile).Length -ge 2097152) {
      $rotated = "$logFile.1"
      Remove-Item $rotated -Force -ErrorAction SilentlyContinue
      Move-Item -Path $logFile -Destination $rotated -Force -ErrorAction SilentlyContinue
    }
    [IO.File]::AppendAllText($logFile, $line, (New-Object Text.UTF8Encoding($false)))
  } catch {}
}

function Test-JsonHealth {
  param([string]$Url)

  try {
    $response = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 5
    return [bool]$response.ok
  } catch {
    return $false
  }
}

function Test-TaskEnabled {
  param([string]$TaskName)
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -ne $task) {
    return [string]$task.State -ne "Disabled"
  }
  $info = (& schtasks.exe /Query /TN $TaskName /FO LIST /V 2>$null | Out-String)
  if ($LASTEXITCODE -ne 0) { return $false }
  if ($info -match '(?im)^(Status|Scheduled Task State):\s*Disabled\s*$') { return $false }
  return $true
}

function Restart-NomsodTask {
  param([string]$TaskName)

  Write-WatchdogLog "Restarting task $TaskName"
  & schtasks.exe /End /TN $TaskName 1>$null 2>$null
  Start-Sleep -Seconds 1
  & schtasks.exe /Run /TN $TaskName 1>$null 2>$null
}

function Parse-PortOrDefault {
  param([string]$Raw, [int]$DefaultPort)
  $parsed = 0
  if ([int]::TryParse($Raw, [ref]$parsed) -and $parsed -ge 1 -and $parsed -le 65535) {
    return $parsed
  }
  return $DefaultPort
}

function Test-UpdaterInProgress {
  # Cross-session lockfile check (works between SYSTEM Session 0 watchdog and user-session updater)
  $lockFile = Join-Path $Root "data\updater.lock"
  if (Test-Path $lockFile) {
    try {
      $age = ([DateTime]::UtcNow - (Get-Item $lockFile).LastWriteTimeUtc).TotalMinutes
      $raw = [IO.File]::ReadAllText($lockFile).Trim()
      $lockObj = $null
      if ($raw) { $lockObj = $raw | ConvertFrom-Json }
      $lockPid = if ($lockObj -and $lockObj.pid) { [int]$lockObj.pid } else { 0 }
      $procAlive = $false
      if ($lockPid -gt 0) {
        $procAlive = $null -ne (Get-Process -Id $lockPid -ErrorAction SilentlyContinue)
      }
      if ($procAlive -and $age -ge -5 -and $age -lt 30) {
        return $true
      }
      if (-not $procAlive -or $age -ge 30) {
        Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }

  $updaterMutex = $null
  try {
    if ([Threading.Mutex]::TryOpenExisting("Local\NomsodMcpUpdater", [ref]$updaterMutex)) {
      try {
        $acquired = $false
        try {
          $acquired = $updaterMutex.WaitOne(0)
        } catch [Threading.AbandonedMutexException] {
          $acquired = $true
        }
        if ($acquired) {
          try { $updaterMutex.ReleaseMutex() } catch {}
          return $false
        }
        return $true
      } finally {
        $updaterMutex.Dispose()
      }
    }
  } catch {}
  return $false
}

$updaterBusy = $false
for ($attempt = 0; $attempt -lt 3; $attempt++) {
  if (-not (Test-UpdaterInProgress)) {
    $updaterBusy = $false
    break
  }
  $updaterBusy = $true
  if ($attempt -lt 2) {
    Start-Sleep -Seconds 2
  }
}
if ($updaterBusy) {
  Write-WatchdogLog "Skipping watchdog check while updater is running"
  exit 0
}

$gatewayHost = Format-HealthHost (Get-EnvValue "NOMSOD_GATEWAY_HOST" "127.0.0.1")
$gatewayPort = Parse-PortOrDefault (Get-EnvValue "NOMSOD_GATEWAY_PORT" "3219") 3219
$agentHealthPort = Parse-PortOrDefault (Get-EnvValue "NOMSOD_AGENT_GUARDIAN_HEALTH_PORT" "3232") 3232

$supervisorTask = "NomsodMCP-Supervisor"
$agentTask = "NomsodMCP-Agent"

if (Test-TaskEnabled $supervisorTask) {
  if (-not (Test-JsonHealth "http://${gatewayHost}:$gatewayPort/health")) {
    Restart-NomsodTask $supervisorTask
  }
}

if (Test-TaskEnabled $agentTask) {
  if (-not (Test-JsonHealth "http://127.0.0.1:$agentHealthPort/health")) {
    Restart-NomsodTask $agentTask
  }
}

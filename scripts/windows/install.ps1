param(
  [ValidateSet("Both", "Supervisor", "Agent")]
  [string]$Mode = "Both",
  [switch]$DryRun,
  [switch]$NoStart,
  [switch]$SkipConfigCheck,
  [switch]$SkipCuaDriver,
  [switch]$SkipSshMesh,
  [switch]$SkipBootMode
)

$ErrorActionPreference = "Stop"

$Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$portableNode = Join-Path $Root ".runtime\node\node.exe"
$portableNpm = Join-Path $Root ".runtime\node\npm.cmd"

function Get-CompatibleSystemNode {
  $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
  $npmCommand = Get-Command npm -ErrorAction SilentlyContinue
  if (-not $nodeCommand -or -not $npmCommand) { return $null }

  try {
    $versionText = (& $nodeCommand.Source --version).Trim().TrimStart("v")
    $version = [Version]$versionText
    if ($version.Major -lt 24) { return $null }
  } catch {
    return $null
  }

  return @{
    Node = $nodeCommand.Source
    Npm = $npmCommand.Source
    Version = $versionText
  }
}

if ((Test-Path $portableNode) -and (Test-Path $portableNpm)) {
  $Node = $portableNode
  $Npm = $portableNpm
} else {
  $systemRuntime = Get-CompatibleSystemNode

  if ($systemRuntime) {
    $Node = $systemRuntime.Node
    $Npm = $systemRuntime.Npm
    Write-Host "Using compatible system Node.js v$($systemRuntime.Version)"
  } elseif ($DryRun) {
    throw "Dry-run requires Node.js 24+ in PATH when the portable runtime is not installed."
  } else {
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\windows\ensure-node.ps1") -Root $Root | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Portable Node installation failed" }
    $Node = $portableNode
    $Npm = $portableNpm
  }
}

$nodeDir = Split-Path $Node -Parent
if ($env:PATH -notlike "*$nodeDir*") {
  $env:PATH = "$nodeDir;$env:PATH"
}
$CurrentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$CurrentSid = $CurrentIdentity.User.Value
$Quote = [char]34

function Test-IsAdministrator {
  $principal = New-Object Security.Principal.WindowsPrincipal($CurrentIdentity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Escape-Xml {
  param([string]$Value)
  return [Security.SecurityElement]::Escape($Value)
}

function Assert-Configuration {
  $envFile = Join-Path $Root ".env"

  if (-not (Test-Path $envFile)) {
    throw "Missing $envFile. Copy .env.example to .env and configure Nomsod before installing services."
  }

  $text = [IO.File]::ReadAllText($envFile)

  if ($Mode -in @("Both", "Supervisor")) {
    if ($text -match "change-me-long-random-secret" -or $text -match "change-me-separate-pairing-token") {
      throw ".env still contains example secrets. Replace them before installing the Supervisor."
    }
  }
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

function New-TaskXml {
  param(
    [string]$Description,
    [string]$TriggerXml,
    [string]$PrincipalXml,
    [string]$Command,
    [string]$Arguments,
    [string]$WorkingDirectory,
    # Long-running roles keep PT0S; periodic jobs get a bound so a hung run cannot block IgnoreNew forever.
    [string]$ExecutionTimeLimit = "PT0S"
  )

  $commandXml = Escape-Xml $Command
  $argsXml = Escape-Xml $Arguments
  $workXml = Escape-Xml $WorkingDirectory
  $descriptionXml = Escape-Xml $Description

  return @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>$descriptionXml</Description>
  </RegistrationInfo>
  <Triggers>
    $TriggerXml
  </Triggers>
  <Principals>
    $PrincipalXml
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>$ExecutionTimeLimit</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$commandXml</Command>
      <Arguments>$argsXml</Arguments>
      <WorkingDirectory>$workXml</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}

function Install-Task {
  param([string]$TaskName, [string]$Xml)

  $taskDir = Join-Path $Root "data\service"
  [IO.Directory]::CreateDirectory($taskDir) | Out-Null
  $xmlFile = Join-Path $taskDir ($TaskName + ".xml")

  [IO.File]::WriteAllText($xmlFile, $Xml, [Text.Encoding]::Unicode)

  if ($DryRun) {
    Write-Host "[dry-run] would install task $TaskName from $xmlFile"
    return
  }

  & schtasks.exe /Create /TN $TaskName /XML $xmlFile /F | Out-Host
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to install scheduled task $TaskName"
  }

  $taskAccessScript = Join-Path $PSScriptRoot "task-access.ps1"
  if (Test-Path $taskAccessScript) {
    . $taskAccessScript
    [void](Grant-NomsodTaskUserAccess -TaskName $TaskName -UserSid $CurrentSid)
  }
}


if ($SkipConfigCheck -and -not $DryRun) {
  throw "-SkipConfigCheck is allowed only with -DryRun."
}

if (-not $SkipConfigCheck) {
  Assert-Configuration
}

Set-Location $Root
$releaseVersion = ([IO.File]::ReadAllText((Join-Path $Root "VERSION"))).Trim()
if ($releaseVersion -notmatch '^\d+\.\d+\.\d+$') {
  throw "Invalid VERSION value: $releaseVersion"
}

$runtimeDir = Join-Path $Root ".runtime"
$roleRuntimeDir = Join-Path $runtimeDir ("roles\" + $releaseVersion)
$supervisorNode = Join-Path $roleRuntimeDir "Nomsod MCP Supervisor.exe"
$gatewayNode = Join-Path $roleRuntimeDir "Nomsod MCP Gateway.exe"
$agentNode = Join-Path $roleRuntimeDir "Nomsod MCP Agent.exe"
$workerNode = Join-Path $roleRuntimeDir "Nomsod MCP Worker.exe"
$controlExe = Join-Path $Root "build\windows\Nomsod MCP Control.exe"
$backgroundExe = Join-Path $Root ("build\windows\background\" + $releaseVersion + "\Nomsod MCP Background.exe")

function Set-WindowsGuiSubsystem {
  param([string]$Path)
  $bytes = [IO.File]::ReadAllBytes($Path)
  $peOffset = [BitConverter]::ToInt32($bytes, 0x3c)
  $optionalOffset = $peOffset + 24
  $subsystemOffset = $optionalOffset + 0x44
  $subsystem = [BitConverter]::ToUInt16($bytes, $subsystemOffset)
  if ($subsystem -eq 2) { return }
  if ($subsystem -ne 3) { throw "Unexpected PE subsystem $subsystem in $Path" }
  [BitConverter]::GetBytes([uint16]2).CopyTo($bytes, $subsystemOffset)
  [IO.File]::WriteAllBytes($Path, $bytes)
}

if (-not $DryRun) {
  # Windows PowerShell 5.1 converts native stderr (e.g. "npm notice") into
  # terminating ErrorRecords when invoked under $ErrorActionPreference="Stop"
  # with redirected streams (*>&1). Temporarily relax EAP and rely on $LASTEXITCODE.
  $prevNpmEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $lockFile = Join-Path $Root "package-lock.json"
    $lockStamp = Join-Path $Root "node_modules\.nomsod-lock.sha256"
    $releaseUtils = Join-Path $Root "scripts\release\release-utils.mjs"
    $currentLockHash = ""
    $skipNpmInstall = $false
    if ((Test-Path $lockFile) -and (Test-Path $releaseUtils)) {
      $computedHash = (& $Node $releaseUtils lock-hash $lockFile 2>$null | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $computedHash -match '^[0-9a-f]{64}$') {
        $currentLockHash = $computedHash
      }
    }
    $hasTsc = (Test-Path (Join-Path $Root "node_modules\.bin\tsc.cmd")) -or (Test-Path (Join-Path $Root "node_modules\.bin\tsc"))
    if ($env:NOMSOD_FORCE_NPM_CI -ne "1" -and $currentLockHash -and $hasTsc -and (Test-Path $lockStamp)) {
      $savedHash = ""
      try { $savedHash = ([IO.File]::ReadAllText($lockStamp)).Trim() } catch { $savedHash = "" }
      if ($savedHash -eq $currentLockHash) {
        $skipNpmInstall = $true
      }
    }
    function Invoke-InstallDependencies {
      Write-Host "Installing dependencies..."
      if (Test-Path $lockFile) {
        & $Npm ci --ignore-scripts --no-fund --no-audit
      } else {
        & $Npm install --ignore-scripts --no-fund --no-audit
      }
      if ($LASTEXITCODE -ne 0) { throw "npm dependency install failed" }
      if ($currentLockHash -and (Test-Path (Join-Path $Root "node_modules"))) {
        $tmpStamp = "$lockStamp.$PID." + [guid]::NewGuid().ToString("N") + ".tmp"
        try {
          [IO.File]::WriteAllText($tmpStamp, $currentLockHash + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
          if (Test-Path $lockStamp) {
            [IO.File]::Replace($tmpStamp, $lockStamp, [NullString]::Value)
          } else {
            [IO.File]::Move($tmpStamp, $lockStamp)
          }
        } catch {
          Remove-Item $tmpStamp -Force -ErrorAction SilentlyContinue
        }
      }
    }
    if ($skipNpmInstall) {
      Write-Host "Skipping npm ci (normalized package-lock.json hash unchanged)."
    } else {
      Invoke-InstallDependencies
    }

    Write-Host "Building immutable bootstrap..."
    & $Npm run build
    if ($LASTEXITCODE -ne 0 -and $skipNpmInstall) {
      Write-Warning "npm run build failed after skipping npm ci; reinstalling dependencies and retrying build once."
      Invoke-InstallDependencies
      & $Npm run build
    }
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
  } finally {
    $ErrorActionPreference = $prevNpmEap
  }

  # The tray executable is locked while running on Windows. Stop only the
  # Control UI; the Supervisor/Agent continue running during this rebuild.
  $controlTask = Get-ScheduledTask -TaskName "NomsodMCP-Control" -ErrorAction SilentlyContinue
  if ($controlTask) {
    Stop-ScheduledTask -TaskName "NomsodMCP-Control" -ErrorAction SilentlyContinue
  }
  Get-Process -Name "Nomsod MCP Control" -ErrorAction SilentlyContinue |
    Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 300

  Write-Host "Building Nomsod MCP Control..."
  & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\windows\build-control.ps1") -Root $Root
  if ($LASTEXITCODE -ne 0) { throw "Nomsod MCP Control build failed" }

  New-Item -ItemType Directory -Force -Path $runtimeDir,$roleRuntimeDir | Out-Null

  foreach ($alias in @($supervisorNode, $gatewayNode, $agentNode, $workerNode)) {
    if (-not (Test-Path $alias)) {
      Copy-Item -LiteralPath $Node -Destination $alias -Force
    }
    Set-WindowsGuiSubsystem $alias
  }

  function Set-DotEnvValue {
    param([string]$Key, [string]$Value)
    $envFile = Join-Path $Root ".env"
    $lines = [Collections.Generic.List[string]]::new()
    if (Test-Path $envFile) {
      foreach ($line in [IO.File]::ReadAllLines($envFile, [Text.Encoding]::UTF8)) {
        if ($line -match ("^" + [Regex]::Escape($Key) + "=")) { continue }
        $lines.Add($line)
      }
    }
    $lines.Add($Key + "=" + $Value)
    $tmpEnvFile = Join-Path $Root (".env." + $PID + "." + [guid]::NewGuid().ToString("N") + ".tmp")
    try {
      [IO.File]::WriteAllLines($tmpEnvFile, $lines, (New-Object Text.UTF8Encoding($false)))
      if (Test-Path $envFile) {
        [IO.File]::Replace($tmpEnvFile, $envFile, [NullString]::Value)
      } else {
        [IO.File]::Move($tmpEnvFile, $envFile)
      }
    } catch {
      Remove-Item $tmpEnvFile -Force -ErrorAction SilentlyContinue
      throw
    }
  }

  Set-DotEnvValue "NOMSOD_GATEWAY_EXECUTABLE" $gatewayNode
  Set-DotEnvValue "NOMSOD_WORKER_EXECUTABLE" $workerNode
} else {
  Write-Host "[dry-run] skipping dependency install and binary builds"
}

$supervisorArgs = $Quote + "dist\bootstrap\supervisor.js" + $Quote
$agentArgs = $Quote + "dist\bootstrap\agent.js" + $Quote

if ($Mode -in @("Both", "Supervisor")) {
  $preserveBootSupervisor = $false
  if (-not (Test-IsAdministrator)) {
    try {
      $existingSup = Get-ScheduledTask -TaskName "NomsodMCP-Supervisor" -ErrorAction SilentlyContinue
      if ($existingSup -and $existingSup.Principal.UserId -in @("S-1-5-18", "SYSTEM", "NT AUTHORITY\SYSTEM")) {
        $hasBoot = @($existingSup.Triggers | Where-Object { $_.CimClass.CimClassName -eq "MSFT_TaskBootTrigger" }).Count -gt 0
        if ($hasBoot) { $preserveBootSupervisor = $true }
      }
    } catch {}
  }

  if ($preserveBootSupervisor) {
    Write-Warning "Skipping re-registration: preserving existing SYSTEM BootTrigger task NomsodMCP-Supervisor (run elevated to modify)."
  } else {
  if (Test-IsAdministrator) {
    $supervisorTrigger = @"
<BootTrigger>
  <Enabled>true</Enabled>
  <Delay>PT5S</Delay>
</BootTrigger>
"@

    $supervisorPrincipal = @"
<Principal id="Author">
  <UserId>S-1-5-18</UserId>
  <RunLevel>HighestAvailable</RunLevel>
</Principal>
"@

    $supervisorDescription = "Nomsod MCP Supervisor - machine-level connection and runtime guardian"
  } else {
    $sidXml = Escape-Xml $CurrentSid
    $supervisorTrigger = @"
<LogonTrigger>
  <Enabled>true</Enabled>
  <UserId>$sidXml</UserId>
</LogonTrigger>
"@

    $supervisorPrincipal = @"
<Principal id="Author">
  <UserId>$sidXml</UserId>
  <LogonType>InteractiveToken</LogonType>
  <RunLevel>LeastPrivilege</RunLevel>
</Principal>
"@

    $supervisorDescription = "Nomsod MCP Supervisor - user-session gateway and runtime guardian"
    Write-Warning "Supervisor installed as a user-level background task because PowerShell is not elevated."
  }

  $params = @{
    Description = $supervisorDescription
    TriggerXml = $supervisorTrigger
    PrincipalXml = $supervisorPrincipal
    Command = $supervisorNode
    Arguments = $supervisorArgs
    WorkingDirectory = $Root
  }

  Install-Task "NomsodMCP-Supervisor" (New-TaskXml @params)
  }
}

if ($Mode -in @("Both", "Agent")) {
  $sidXml = Escape-Xml $CurrentSid

  $agentTrigger = @"
<LogonTrigger>
  <Enabled>true</Enabled>
  <UserId>$sidXml</UserId>
</LogonTrigger>
"@

  $userPrincipal = @"
<Principal id="Author">
  <UserId>$sidXml</UserId>
  <LogonType>InteractiveToken</LogonType>
  <RunLevel>LeastPrivilege</RunLevel>
</Principal>
"@

  $params = @{
    Description = "Nomsod MCP Agent Guardian - user-session device connection"
    TriggerXml = $agentTrigger
    PrincipalXml = $userPrincipal
    Command = $agentNode
    Arguments = $agentArgs
    WorkingDirectory = $Root
  }

  Install-Task "NomsodMCP-Agent" (New-TaskXml @params)
}

# Per-user tray control. This UI is deliberately independent from the core services.
$sidXml = Escape-Xml $CurrentSid
$controlTrigger = @"
<LogonTrigger>
  <Enabled>true</Enabled>
  <UserId>$sidXml</UserId>
</LogonTrigger>
"@

$controlPrincipal = @"
<Principal id="Author">
  <UserId>$sidXml</UserId>
  <LogonType>InteractiveToken</LogonType>
  <RunLevel>LeastPrivilege</RunLevel>
</Principal>
"@

$params = @{
  Description = "Nomsod MCP Control - system tray status and restart controls"
  TriggerXml = $controlTrigger
  PrincipalXml = $controlPrincipal
  Command = $controlExe
  Arguments = $Quote + $Root + $Quote
  WorkingDirectory = $Root
}
Install-Task "NomsodMCP-Control" (New-TaskXml @params)

$updaterScript = Join-Path $Root "scripts\windows\update.ps1"
$updaterTrigger = @"
<LogonTrigger>
  <Enabled>true</Enabled>
  <UserId>$sidXml</UserId>
</LogonTrigger>
<TimeTrigger>
  <Repetition>
    <Interval>PT1M</Interval>
    <StopAtDurationEnd>false</StopAtDurationEnd>
  </Repetition>
  <StartBoundary>$([DateTime]::Now.AddMinutes(1).ToString("s"))</StartBoundary>
  <Enabled>true</Enabled>
</TimeTrigger>
"@

$updaterPrincipal = @"
<Principal id="Author">
  <UserId>$sidXml</UserId>
  <LogonType>InteractiveToken</LogonType>
  <RunLevel>LeastPrivilege</RunLevel>
</Principal>
"@

$updaterArgs = $Quote + $updaterScript + $Quote + " " + $Quote + $Root + $Quote

$params = @{
  Description = "Nomsod MCP updater - checks release manifests every minute"
  TriggerXml = $updaterTrigger
  PrincipalXml = $updaterPrincipal
  Command = $backgroundExe
  Arguments = $updaterArgs
  WorkingDirectory = $Root
  ExecutionTimeLimit = "PT30M"
}
Install-Task "NomsodMCP-Updater" (New-TaskXml @params)

if ($Mode -in @("Both", "Supervisor", "Agent")) {
  $preserveSystemWatchdog = $false
  if (-not (Test-IsAdministrator)) {
    try {
      $existingWd = Get-ScheduledTask -TaskName "NomsodMCP-Watchdog" -ErrorAction SilentlyContinue
      if ($existingWd -and $existingWd.Principal.UserId -in @("S-1-5-18", "SYSTEM", "NT AUTHORITY\SYSTEM")) {
        $preserveSystemWatchdog = $true
      }
    } catch {}
  }

  if ($preserveSystemWatchdog) {
    Write-Warning "Skipping re-registration: preserving existing SYSTEM task NomsodMCP-Watchdog (run elevated to modify)."
  } else {
  $watchdogScript = Join-Path $Root "scripts\windows\watchdog.ps1"
  $watchdogTrigger = @"
<LogonTrigger>
  <Enabled>true</Enabled>
  <UserId>$sidXml</UserId>
</LogonTrigger>
<TimeTrigger>
  <Repetition>
    <Interval>PT1M</Interval>
    <StopAtDurationEnd>false</StopAtDurationEnd>
  </Repetition>
  <StartBoundary>$([DateTime]::Now.AddMinutes(1).AddSeconds(30).ToString("s"))</StartBoundary>
  <Enabled>true</Enabled>
</TimeTrigger>
"@

  # Only register Watchdog as SYSTEM when Supervisor is also SYSTEM (Both/Supervisor elevated install).
  # On Agent-only installs, keeping Watchdog as LeastPrivilege avoids blocking non-elevated auto-updates.
  if ((Test-IsAdministrator) -and ($Mode -in @("Both", "Supervisor"))) {
    $watchdogPrincipal = @"
<Principal id="Author">
  <UserId>S-1-5-18</UserId>
  <RunLevel>HighestAvailable</RunLevel>
</Principal>
"@
  } else {
    $watchdogPrincipal = @"
<Principal id="Author">
  <UserId>$sidXml</UserId>
  <LogonType>InteractiveToken</LogonType>
  <RunLevel>LeastPrivilege</RunLevel>
</Principal>
"@
  }

  $watchdogArgs = $Quote + $watchdogScript + $Quote + " " + $Quote + $Root + $Quote

  $params = @{
    Description = "Nomsod MCP watchdog - restarts unhealthy Supervisor/Agent scheduled tasks"
    TriggerXml = $watchdogTrigger
    PrincipalXml = $watchdogPrincipal
    Command = $backgroundExe
    Arguments = $watchdogArgs
    WorkingDirectory = $Root
    ExecutionTimeLimit = "PT10M"
  }

  Install-Task "NomsodMCP-Watchdog" (New-TaskXml @params)
  }
}
$tunnelId = Get-DotEnvValue "NOMSOD_TUNNEL_ID"
if ($Mode -in @("Both", "Supervisor") -and $tunnelId) {
  $tunnelInstaller = Join-Path $Root "scripts\windows\install-cloudflared-background.ps1"

  if ($DryRun) {
    Write-Host "[dry-run] would configure hidden Cloudflare tunnel tasks from $tunnelInstaller"
  } else {
    $tunnelArgs = @(
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy", "Bypass",
      "-File", $tunnelInstaller,
      "-Root", $Root
    )
    if ($NoStart) { $tunnelArgs += "-NoStart" }

    & powershell.exe @tunnelArgs
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to configure hidden Cloudflare tunnel tasks."
    }
  }
}

if ($Mode -in @("Both", "Agent")) {
  $cuaEnsureScript = Join-Path $Root "scripts\windows\ensure-cua-driver.ps1"
  $skipCuaEnv = ([string]$env:NOMSOD_SKIP_CUA_INSTALL).Trim().ToLowerInvariant()
  if ($SkipCuaDriver -or $skipCuaEnv -in @("1", "true", "yes", "on")) {
    Write-Host "Skipping Cua Driver install."
  } elseif (Test-Path $cuaEnsureScript) {
    if ($DryRun) {
      Write-Host "[dry-run] would ensure Cua Driver (best-effort) via $cuaEnsureScript"
    } else {
      try {
        & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $cuaEnsureScript -Root $Root | Out-Host
        if ($LASTEXITCODE -ne 0) {
          Write-Warning "Best-effort Cua Driver install exited with code $LASTEXITCODE; continuing Nomsod MCP setup."
        }
      } catch {
        Write-Warning ("Best-effort Cua Driver install failed; continuing Nomsod MCP setup: " + $_.Exception.Message)
      }
    }
  }

  $sshMeshScript = Join-Path $Root "scripts\windows\ensure-ssh-mesh.ps1"
  $skipSshEnv = ([string]$env:NOMSOD_SKIP_SSH_MESH).Trim().ToLowerInvariant()
  if ($SkipSshMesh -or $skipSshEnv -in @("1", "true", "yes", "on")) {
    Write-Host "Skipping SSH Mesh setup."
  } elseif (Test-Path $sshMeshScript) {
    if ($DryRun) {
      Write-Host "[dry-run] would ensure SSH Mesh (best-effort) via $sshMeshScript"
    } else {
      try {
        & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $sshMeshScript -Root $Root | Out-Host
        if ($LASTEXITCODE -ne 0) {
          Write-Warning "Best-effort SSH Mesh setup exited with code $LASTEXITCODE; continuing Nomsod MCP setup."
        }
      } catch {
        Write-Warning ("Best-effort SSH Mesh setup failed; continuing Nomsod MCP setup: " + $_.Exception.Message)
      }
    }
  }
}

if (-not $DryRun) {
  $dataDir = Join-Path $Root "data"
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
  [IO.File]::WriteAllText(
    (Join-Path $dataDir "install-role.txt"),
    $Mode + [Environment]::NewLine,
    (New-Object Text.UTF8Encoding($false))
  )
}

$bootSetupScript = Join-Path $Root "scripts\windows\setup-boot-mode.ps1"
$skipBootEnv = ([string]$env:NOMSOD_SKIP_BOOT_MODE).Trim().ToLowerInvariant()
if ($SkipBootMode -or $skipBootEnv -in @("1", "true", "yes", "on")) {
  Write-Host "Skipping Windows Boot Mode / UAC Secure Desktop setup."
} elseif ((Test-IsAdministrator) -and (Test-Path $bootSetupScript)) {
  if ($DryRun) {
    Write-Host "[dry-run] would configure Windows Boot Mode & UAC Secure Desktop bridge via $bootSetupScript"
  } else {
    try {
      & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $bootSetupScript -Root $Root -Role $Mode -BootOnly | Out-Host
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "Boot Mode / UAC Secure Desktop setup exited with code $LASTEXITCODE; continuing Nomsod MCP setup."
      }
    } catch {
      Write-Warning ("Boot Mode / UAC Secure Desktop setup failed; continuing Nomsod MCP setup: " + $_.Exception.Message)
    }
  }
}

if (-not $NoStart -and -not $DryRun) {
  if ($Mode -in @("Both", "Supervisor")) {
    & schtasks.exe /Run /TN "NomsodMCP-Supervisor" | Out-Host
  }

  if ($Mode -in @("Both", "Agent")) {
    & schtasks.exe /Run /TN "NomsodMCP-Agent" | Out-Host
  }

  & schtasks.exe /Run /TN "NomsodMCP-Control" | Out-Host
}

Write-Host "Nomsod MCP Windows tasks installed."
Write-Host "Project: $Root"
Write-Host "Supervisor process: $supervisorNode"
Write-Host "Gateway process: $gatewayNode"
Write-Host "Agent process: $agentNode"
Write-Host "Worker process: $workerNode"
Write-Host "Control process: $controlExe"
Write-Host "Background helper: $backgroundExe"

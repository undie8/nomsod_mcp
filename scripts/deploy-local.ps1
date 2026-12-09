param(
  [switch]$FilesOnly,
  [switch]$ReloadOnly,
  [switch]$RestartServices,
  [switch]$IncludeCuaDriver
)

$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$target = Join-Path $env:LOCALAPPDATA 'Nomsod MCP'
Write-Output "Deploying to: $target"

Set-Location $repoRoot
foreach ($dir in @('dist', 'src', 'scripts', 'assets')) {
  $sourceDir = Join-Path $repoRoot $dir
  if (Test-Path $sourceDir) {
    $destDir = Join-Path $target $dir
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    Copy-Item -Path (Join-Path $sourceDir '*') -Destination $destDir -Recurse -Force
  }
}

foreach ($file in @('VERSION', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json', 'THIRD_PARTY_NOTICES.md')) {
  $sourceFile = Join-Path $repoRoot $file
  if (Test-Path $sourceFile) {
    Copy-Item -Path $sourceFile -Destination (Join-Path $target $file) -Force
  }
}

if (Test-Path (Join-Path $repoRoot 'build\windows\NomsodDesktopWin.exe')) {
  Copy-Item -Path (Join-Path $repoRoot 'build\windows\NomsodDesktopWin.exe') -Destination (Join-Path $target 'NomsodDesktopWin.exe') -Force
}

if ($FilesOnly) {
  Write-Warning "FilesOnly mode skipped install.ps1; role binaries, scheduled tasks, tray, and worker snapshots may lag behind VERSION."
  Write-Output "Deployment successful (files only)."
  exit 0
}

$roleFile = Join-Path $target 'data\install-role.txt'
$role = if (Test-Path $roleFile) { ([IO.File]::ReadAllText($roleFile)).Trim() } else { 'Both' }
if ($role -notin @('Agent', 'Supervisor', 'Both')) { $role = 'Both' }

$installArgs = @(
  '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', (Join-Path $target 'scripts\windows\install.ps1'),
  '-Mode', $role,
  '-NoStart'
)
if (-not $IncludeCuaDriver) {
  $installArgs += '-SkipCuaDriver'
}

Write-Output "Refreshing role executables, tray Control, and scheduled tasks (Mode=$role)..."
& powershell.exe @installArgs
if ($LASTEXITCODE -ne 0) {
  throw "install.ps1 failed during local deploy with exit code $LASTEXITCODE"
}

& schtasks.exe /Run /TN 'NomsodMCP-Control' 1>$null 2>$null

function Read-TargetEnvValue {
  param([string]$EnvPath, [string]$Key)
  if (-not (Test-Path $EnvPath)) { return $null }
  foreach ($line in Get-Content -LiteralPath $EnvPath -ErrorAction SilentlyContinue) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    if ($trimmed -match ("^" + [regex]::Escape($Key) + "\s*=\s*(.*)$")) {
      return $Matches[1].Trim().Trim('"').Trim("'")
    }
  }
  return $null
}

$targetEnvFile = Join-Path $target '.env'
$targetGatewayPortRaw = Read-TargetEnvValue -EnvPath $targetEnvFile -Key 'NOMSOD_GATEWAY_PORT'
$targetControlPortRaw = Read-TargetEnvValue -EnvPath $targetEnvFile -Key 'NOMSOD_CONTROL_PORT'

if ($ReloadOnly) {
  $controlKeyPath = Join-Path $target 'data\control.key'
  $resolvedGatewayPort = if ($targetGatewayPortRaw) { [int]$targetGatewayPortRaw } elseif ($env:NOMSOD_GATEWAY_PORT) { [int]$env:NOMSOD_GATEWAY_PORT } else { 3219 }
  $controlPort = if ($targetControlPortRaw) { [int]$targetControlPortRaw } elseif ($env:NOMSOD_CONTROL_PORT) { [int]$env:NOMSOD_CONTROL_PORT } else { $resolvedGatewayPort + 2 }
  if (-not (Test-Path $controlKeyPath)) {
    throw "ReloadOnly failed: control key not found at $controlKeyPath"
  }
  $controlKey = ([IO.File]::ReadAllText($controlKeyPath)).Trim()
  Write-Output "Triggering zero-downtime blue/green gateway reload on 127.0.0.1:$controlPort..."
  $resp = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$controlPort/reload" -Headers @{ 'x-nomsod-control-key' = $controlKey } -TimeoutSec 30
  Write-Output ("Reload result: " + ($resp | ConvertTo-Json -Compress))
  Write-Output "Deployment successful (zero-downtime reload)."
  exit 0
}

if ($RestartServices) {
  $restartTask = 'NomsodMCP-LocalRestartOnce'
  $restartScript = Join-Path $env:TEMP ("nomsod-local-restart-" + [guid]::NewGuid().ToString('N') + '.ps1')
  $gatewayPort = if ($targetGatewayPortRaw) { [int]$targetGatewayPortRaw } elseif ($env:NOMSOD_GATEWAY_PORT) { [int]$env:NOMSOD_GATEWAY_PORT } else { 3219 }
  $supStatePath = (Join-Path $target 'data\runtime-state.json').Replace("'", "''")
  $agentStatePath = (Join-Path $target 'data\agent-runtime-state.json').Replace("'", "''")
  $restartScriptEsc = $restartScript.Replace("'", "''")
  $lines = @(
    'Start-Sleep -Seconds 3'
  )
  if ($role -in @('Supervisor', 'Both')) {
    $lines += "Remove-Item -LiteralPath '$supStatePath' -Force -ErrorAction SilentlyContinue"
    $lines += "& schtasks.exe /End /TN 'NomsodMCP-Supervisor' 1>`$null 2>`$null"
    $lines += 'Start-Sleep -Seconds 1'
    $lines += "& schtasks.exe /Run /TN 'NomsodMCP-Supervisor' 1>`$null 2>`$null"
    $lines += "for (`$i=0; `$i -lt 15; `$i++) { try { `$r = Invoke-WebRequest -Uri 'http://127.0.0.1:$gatewayPort/health' -UseBasicParsing -TimeoutSec 2; if (`$r.StatusCode -eq 200) { break } } catch {}; Start-Sleep -Seconds 1 }"
  }
  if ($role -in @('Agent', 'Both')) {
    $lines += "Remove-Item -LiteralPath '$agentStatePath' -Force -ErrorAction SilentlyContinue"
    $lines += "& schtasks.exe /End /TN 'NomsodMCP-Agent' 1>`$null 2>`$null"
    $lines += 'Start-Sleep -Seconds 1'
    $lines += "& schtasks.exe /Run /TN 'NomsodMCP-Agent' 1>`$null 2>`$null"
  }
  $lines += "& schtasks.exe /Delete /TN '$restartTask' /F 1>`$null 2>`$null"
  $lines += "Remove-Item -LiteralPath '$restartScriptEsc' -Force -ErrorAction SilentlyContinue"
  [IO.File]::WriteAllText($restartScript, ($lines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding($false)))
  $argString = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$restartScript`""
  try {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argString
    $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(10))
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    Register-ScheduledTask -TaskName $restartTask -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $restartTask
    Write-Output "Scheduled detached staggered restart task ($restartTask) for $role services (starts in 3s)."
  } catch {
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $restartScript
    ) | Out-Null
    Write-Output "Scheduled detached staggered restart process for $role services (starts in 3s)."
  }
} else {
  Write-Output "Note: Supervisor/Agent were left running. Pass -ReloadOnly (zero-downtime gateway reload) or -RestartServices to activate the new version."
}

Write-Output "Deployment successful!"

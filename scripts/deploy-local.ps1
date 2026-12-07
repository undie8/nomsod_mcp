param(
  [switch]$FilesOnly,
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

if ($RestartServices) {
  $restartTask = 'NomsodMCP-LocalRestartOnce'
  $restartScript = Join-Path $env:TEMP ("nomsod-local-restart-" + [guid]::NewGuid().ToString('N') + '.ps1')
  $lines = @(
    'Start-Sleep -Seconds 2'
  )
  if ($role -in @('Agent', 'Both')) {
    $lines += "Remove-Item -LiteralPath '$(Join-Path $target 'data\agent-runtime-state.json')' -Force -ErrorAction SilentlyContinue"
    $lines += "& schtasks.exe /End /TN 'NomsodMCP-Agent' 1>`$null 2>`$null"
    $lines += 'Start-Sleep -Seconds 1'
    $lines += "& schtasks.exe /Run /TN 'NomsodMCP-Agent' 1>`$null 2>`$null"
  }
  if ($role -in @('Supervisor', 'Both')) {
    $lines += "Remove-Item -LiteralPath '$(Join-Path $target 'data\runtime-state.json')' -Force -ErrorAction SilentlyContinue"
    $lines += "& schtasks.exe /End /TN 'NomsodMCP-Supervisor' 1>`$null 2>`$null"
    $lines += 'Start-Sleep -Seconds 1'
    $lines += "& schtasks.exe /Run /TN 'NomsodMCP-Supervisor' 1>`$null 2>`$null"
  }
  $lines += "& schtasks.exe /Delete /TN '$restartTask' /F 1>`$null 2>`$null"
  $lines += "Remove-Item -LiteralPath '$restartScript' -Force -ErrorAction SilentlyContinue"
  [IO.File]::WriteAllText($restartScript, ($lines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding($false)))
  $argString = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$restartScript`""
  try {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argString
    $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(10))
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    Register-ScheduledTask -TaskName $restartTask -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $restartTask
    Write-Output "Scheduled detached restart task ($restartTask) for $role services."
  } catch {
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $restartScript
    ) | Out-Null
    Write-Output "Scheduled detached restart process for $role services."
  }
} else {
  Write-Output "Note: Supervisor/Agent were left running. Pass -RestartServices (or run blue/green reload) to activate the new version in live processes."
}

Write-Output "Deployment successful!"

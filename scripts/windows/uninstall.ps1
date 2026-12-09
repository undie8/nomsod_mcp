param(
  [ValidateSet("Both", "Supervisor", "Agent")]
  [string]$Mode = "Both"
)

$ErrorActionPreference = "SilentlyContinue"

function Test-TaskExists {
  param([string]$TaskName)
  & schtasks.exe /Query /TN $TaskName 1>$null 2>$null
  return ($LASTEXITCODE -eq 0)
}

$tasks = @()
if ($Mode -in @("Both", "Supervisor")) {
  $tasks += @("NomsodMCP-Supervisor", "NomsodMCP-Cloudflared", "NomsodMCP-Cloudflared-Watchdog", "NomsodMCP-BootSupervisor", "NomsodMCP-BootCloudflared")
}
if ($Mode -in @("Both", "Agent")) {
  $tasks += @("NomsodMCP-Agent", "NomsodMCP-BootAgent")
}

$removeShared = $false
if ($Mode -eq "Both") {
  $removeShared = $true
} elseif ($Mode -eq "Supervisor") {
  $removeShared = -not ((Test-TaskExists "NomsodMCP-Agent") -or (Test-TaskExists "NomsodMCP-BootAgent"))
} elseif ($Mode -eq "Agent") {
  $removeShared = -not ((Test-TaskExists "NomsodMCP-Supervisor") -or (Test-TaskExists "NomsodMCP-BootSupervisor"))
}
if ($removeShared) {
  $tasks += @("NomsodMCP-Control", "NomsodMCP-Updater", "NomsodMCP-Watchdog")
}

foreach ($task in $tasks | Select-Object -Unique) {
  & schtasks.exe /End /TN $task 1>$null 2>$null
  & schtasks.exe /Delete /TN $task /F 1>$null 2>$null
  if ($LASTEXITCODE -eq 0) {
    Write-Host "Removed $task"
  }
}

Write-Host "Nomsod data, releases, .env and device identity were preserved."

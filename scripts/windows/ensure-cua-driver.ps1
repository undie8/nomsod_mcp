param(
  [string]$Root = "",
  [string]$InstallerUrl = "https://cua.ai/driver/install.ps1",
  [switch]$Force,
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"

function Write-Info([string]$Message) {
  if (-not $Quiet) {
    Write-Host "[cua-driver] $Message"
  }
}

$skipEnv = ([string]$env:NOMSOD_SKIP_CUA_INSTALL).Trim().ToLowerInvariant()
if (-not $Force -and $skipEnv -in @("1", "true", "yes", "on")) {
  Write-Info "Skipped because NOMSOD_SKIP_CUA_INSTALL=$($env:NOMSOD_SKIP_CUA_INSTALL)."
  exit 0
}

function Find-CuaDriverBinary {
  $override = ([string]$env:NOMSOD_CUA_BIN).Trim()
  if ($override -and (Test-Path -LiteralPath $override -PathType Leaf)) {
    return $override
  }

  $cmd = Get-Command cua-driver -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
    return $cmd.Source
  }

  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
  $userProfile = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  $candidates = @(
    (Join-Path $localAppData "Programs\Cua\cua-driver\bin\cua-driver.exe"),
    (Join-Path $userProfile ".cua-driver\packages\current\cua-driver.exe"),
    (Join-Path $localAppData "cua-driver\cua-driver.exe"),
    (Join-Path $localAppData "Programs\cua-driver\cua-driver.exe"),
    (Join-Path $userProfile ".local\bin\cua-driver.exe"),
    (Join-Path $userProfile ".cargo\bin\cua-driver.exe")
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }
  return $null
}

$existing = Find-CuaDriverBinary
if ($existing -and -not $Force) {
  Write-Info "Already installed: $existing"
  exit 0
}

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ("nomsod-cua-" + [guid]::NewGuid().ToString("N"))
$installerFile = Join-Path $tempDir "install-cua-driver.ps1"
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

try {
  Write-Info "Downloading official Cua Driver installer from $InstallerUrl..."
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri $InstallerUrl -OutFile $installerFile

  if (-not (Test-Path -LiteralPath $installerFile -PathType Leaf) -or (Get-Item -LiteralPath $installerFile).Length -lt 64) {
    throw "Downloaded Cua Driver installer appears empty or invalid."
  }

  Write-Info "Running Cua Driver installer..."
  & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installerFile | Out-Host
  $installExit = $LASTEXITCODE

  # Refresh process PATH in case the installer added a user bin directory
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($userPath -and $env:PATH -notlike "*$userPath*") {
    $env:PATH = "$userPath;$env:PATH"
  }

  $installed = Find-CuaDriverBinary
  if ($installed) {
    try { & $installed telemetry disable 1>$null 2>$null } catch {}
    Write-Info "Installed successfully (telemetry disabled): $installed"
    exit 0
  }

  if ($installExit -ne 0) {
    throw "Cua Driver installer exited with code $installExit and binary was not found."
  }

  throw "Cua Driver installer finished, but cua-driver binary was not found in standard paths."
} finally {
  Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

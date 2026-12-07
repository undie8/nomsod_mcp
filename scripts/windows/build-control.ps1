param(
  [string]$Root = ""
)

$ErrorActionPreference = "Stop"
if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

$Source = Join-Path $PSScriptRoot "NomsodMcpControl.cs"
$BackgroundSource = Join-Path $PSScriptRoot "NomsodMcpBackground.cs"
$OutDir = Join-Path $Root "build\windows"
$OutFile = Join-Path $OutDir "Nomsod MCP Control.exe"
$Version = ([IO.File]::ReadAllText((Join-Path $Root "VERSION"))).Trim()
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
  throw "Invalid VERSION value: $Version"
}
$BackgroundOutDir = Join-Path $OutDir ("background\" + $Version)
$BackgroundOutFile = Join-Path $BackgroundOutDir "Nomsod MCP Background.exe"
$TunnelOutFile = Join-Path $BackgroundOutDir "Nomsod MCP Tunnel.exe"
$IconFile = Join-Path $Root "assets\nomsod-mcp-transparent.ico"
New-Item -ItemType Directory -Force -Path $OutDir,$BackgroundOutDir | Out-Null

if (-not (Test-Path $IconFile)) {
  throw "Missing icon asset: $IconFile"
}

$candidates = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)

$csc = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { throw "C# compiler csc.exe was not found." }

function Move-BinarySafe {
  param(
    [string]$SourcePath,
    [string]$DestinationPath,
    [switch]$Copy,
    [switch]$AllowLockedExisting
  )

  for ($attempt = 1; $attempt -le 6; $attempt++) {
    try {
      if ($Copy) {
        Copy-Item -LiteralPath $SourcePath -Destination $DestinationPath -Force -ErrorAction Stop
      } else {
        Move-Item -LiteralPath $SourcePath -Destination $DestinationPath -Force -ErrorAction Stop
      }
      return $true
    } catch {
      if ($attempt -lt 6) {
        Start-Sleep -Milliseconds 300
        continue
      }
      if ($AllowLockedExisting -and (Test-Path -LiteralPath $DestinationPath)) {
        Write-Warning "Keeping locked same-version binary: $DestinationPath ($($_.Exception.Message))"
        if (-not $Copy) { Remove-Item -LiteralPath $SourcePath -Force -ErrorAction SilentlyContinue }
        return $false
      }
      if (-not $Copy) { Remove-Item -LiteralPath $SourcePath -Force -ErrorAction SilentlyContinue }
      throw
    }
  }
  return $false
}

function Invoke-CscBuild {
  param(
    [string]$Label,
    [string]$TargetPath,
    [string[]]$CscArgs,
    [switch]$AllowLockedExisting
  )

  $tempPath = "$TargetPath.tmp.$PID.exe"
  Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
  # .NET Framework csc.exe requires /out before source file names (CS2022).
  $fullArgs = @("/out:$tempPath") + @($CscArgs)
  & $csc @fullArgs
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tempPath)) {
    Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
    throw "Failed to build $Label."
  }
  [void](Move-BinarySafe -SourcePath $tempPath -DestinationPath $TargetPath -AllowLockedExisting:$AllowLockedExisting)
}

Invoke-CscBuild -Label "Nomsod MCP Control" -TargetPath $OutFile -CscArgs @(
  "/nologo",
  "/target:winexe",
  "/optimize+",
  "/reference:System.dll",
  "/reference:System.Core.dll",
  "/reference:System.Drawing.dll",
  "/reference:System.Windows.Forms.dll",
  "/win32icon:$IconFile",
  $Source
)

# Versioned background/tunnel helpers can be locked briefly by periodic watchdog/updater
# ticks or an active cloudflared tunnel wrapper during same-version -Force reinstalls.
Invoke-CscBuild -Label "Nomsod MCP Background" -TargetPath $BackgroundOutFile -AllowLockedExisting -CscArgs @(
  "/nologo",
  "/target:winexe",
  "/optimize+",
  "/reference:System.dll",
  "/reference:System.Core.dll",
  "/win32icon:$IconFile",
  $BackgroundSource
)

[void](Move-BinarySafe -SourcePath $BackgroundOutFile -DestinationPath $TunnelOutFile -Copy -AllowLockedExisting)

$DesktopSource = Join-Path $PSScriptRoot "NomsodDesktopWin.cs"
$DesktopOutFile = Join-Path $OutDir "NomsodDesktopWin.exe"
$BackgroundDesktopOutFile = Join-Path $BackgroundOutDir "NomsodDesktopWin.exe"

Invoke-CscBuild -Label "NomsodDesktopWin" -TargetPath $DesktopOutFile -AllowLockedExisting -CscArgs @(
  "/nologo",
  "/target:exe",
  "/optimize+",
  "/reference:System.dll",
  "/reference:System.Core.dll",
  "/reference:System.Drawing.dll",
  "/reference:System.Windows.Forms.dll",
  $DesktopSource
)

[void](Move-BinarySafe -SourcePath $DesktopOutFile -DestinationPath $BackgroundDesktopOutFile -Copy -AllowLockedExisting)

Write-Host "Built: $OutFile"
Write-Host "Built: $BackgroundOutFile"
Write-Host "Built: $TunnelOutFile"
Write-Host "Built: $DesktopOutFile"
Write-Host "Icon: $IconFile"

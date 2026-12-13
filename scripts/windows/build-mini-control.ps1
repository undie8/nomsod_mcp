param(
  [string]$Root = "",
  [string]$OutFile = ""
)

$ErrorActionPreference = "Stop"
if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

$Source = Join-Path $PSScriptRoot "NomsodMiniControl.cs"
$IconFile = Join-Path $Root "assets\nomsod-mcp-transparent.ico"
if (-not $OutFile) {
  $OutDir = Join-Path $Root "build\windows"
  New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
  $OutFile = Join-Path $OutDir "Nomsod Mini Control.exe"
} else {
  $parent = Split-Path -Parent $OutFile
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
}

if (-not (Test-Path -LiteralPath $Source)) {
  throw "Missing source file: $Source"
}
if (-not (Test-Path -LiteralPath $IconFile)) {
  throw "Missing icon asset: $IconFile"
}

$candidates = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$csc = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) {
  throw "C# compiler csc.exe (.NET Framework 4.x) was not found."
}

$tempPath = "$OutFile.tmp.$PID.exe"
Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
# .NET Framework csc.exe requires /out before source file paths (CS2022).
& $csc `
  "/out:$tempPath" `
  "/nologo" `
  "/target:winexe" `
  "/optimize+" `
  "/reference:System.dll" `
  "/reference:System.Core.dll" `
  "/reference:System.Drawing.dll" `
  "/reference:System.Windows.Forms.dll" `
  "/reference:System.Web.Extensions.dll" `
  "/win32icon:$IconFile" `
  $Source

if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tempPath)) {
  Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
  throw "Failed to build Nomsod Mini Control."
}

Move-Item -LiteralPath $tempPath -Destination $OutFile -Force
Write-Host "Built: $OutFile"

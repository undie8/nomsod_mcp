param(
  [string]$Root = "",
  [string]$PublicBaseUrl = "https://mcp.nomsod.net",
  [string]$DistributionTarget = "",
  [switch]$NoPromote,
  [switch]$Push,
  [switch]$SyncPeers,
  [switch]$AllowDirty,
  [switch]$AllowUnsigned
)

$ErrorActionPreference = "Stop"

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

if (-not $DistributionTarget -and -not $NoPromote -and $env:LOCALAPPDATA) {
  $defaultRuntimeRoot = Join-Path $env:LOCALAPPDATA "Nomsod MCP"
  if (Test-Path (Join-Path $defaultRuntimeRoot ".env")) {
    $DistributionTarget = Join-Path $defaultRuntimeRoot "data\distribution"
    Write-Host "Auto-detected live runtime distribution target: $DistributionTarget (pass -NoPromote to skip promotion)"
  }
}

$version = ([IO.File]::ReadAllText((Join-Path $Root "VERSION"))).Trim()
if ($version -notmatch '^\d+\.\d+\.\d+$') {
  throw "VERSION must contain a semantic version such as 0.2.0"
}

$packageVersion = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version
if ($packageVersion -ne $version) {
  throw "VERSION ($version) must match package.json version ($packageVersion)"
}

$lockPath = Join-Path $Root "package-lock.json"
if (Test-Path $lockPath) {
  $lockPair = (& node -e "const l=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log((l.version||'')+'|'+((l.packages&&l.packages['']&&l.packages[''].version)||l.version||''));" $lockPath | Out-String).Trim()
  $lockParts = $lockPair -split '\|', 2
  $lockVer = if ($lockParts.Count -ge 1) { $lockParts[0] } else { "" }
  $lockRootVer = if ($lockParts.Count -ge 2) { $lockParts[1] } else { $lockVer }
  if ($lockVer -ne $version -or $lockRootVer -ne $version) {
    throw "VERSION ($version) must match package-lock.json version ($lockVer / $lockRootVer)"
  }
}

$cargoPath = Join-Path $Root "native\nomsod-native\Cargo.toml"
if (Test-Path $cargoPath) {
  $cargoRaw = [IO.File]::ReadAllText($cargoPath)
  if ($cargoRaw -match '(?m)^\s*version\s*=\s*"([^"]+)"') {
    $cargoVer = $Matches[1].Trim()
    if ($cargoVer -ne $version) {
      throw "VERSION ($version) must match native/nomsod-native/Cargo.toml version ($cargoVer)"
    }
  }
}

Set-Location $Root

if (-not $AllowDirty -and (Get-Command git -ErrorAction SilentlyContinue) -and (Test-Path (Join-Path $Root ".git"))) {
  $dirtyStatus = (& git status --porcelain 2>$null | Out-String).Trim()
  if ($dirtyStatus) {
    throw "Refusing to publish from a dirty git working tree. Commit/stash changes first, or pass -AllowDirty to override."
  }
}

Write-Host "Validating Nomsod MCP v$version..."
if (Test-Path $lockPath) {
  npm ci --no-fund --no-audit
} else {
  npm install --no-fund --no-audit
}
if ($LASTEXITCODE -ne 0) { throw "npm dependency install failed" }
npm run typecheck
if ($LASTEXITCODE -ne 0) { throw "typecheck failed" }
npm test
if ($LASTEXITCODE -ne 0) { throw "tests failed" }
npm run build
if ($LASTEXITCODE -ne 0) { throw "build failed" }

$distribution = Join-Path $Root "data\distribution"
$releaseDir = Join-Path $distribution ("releases\" + $version)
$latestDir = Join-Path $distribution "releases\latest"
$installDir = Join-Path $distribution "install"

if ((Test-Path $releaseDir) -and (Get-ChildItem $releaseDir -File -ErrorAction SilentlyContinue | Select-Object -First 1)) {
  throw "Release $version already exists. Bump VERSION before publishing; versioned artifacts are immutable."
}

New-Item -ItemType Directory -Force -Path $releaseDir,$latestDir,$installDir | Out-Null

Copy-Item (Join-Path $Root "scripts\bootstrap\windows.ps1") (Join-Path $installDir "windows.ps1") -Force
Copy-Item (Join-Path $Root "scripts\bootstrap\macos.sh") (Join-Path $installDir "macos.sh") -Force
$supportBootstrapSrc = Join-Path $Root "scripts\windows\support-bootstrap.ps1"
if (Test-Path $supportBootstrapSrc) {
  Copy-Item $supportBootstrapSrc (Join-Path $installDir "support-bootstrap.ps1") -Force
}

$stageRoot = Join-Path $Root "data\release-build"
Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null

function Copy-SharedFiles([string]$stage) {
  New-Item -ItemType Directory -Force -Path $stage | Out-Null

  foreach($name in @(
    "VERSION",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "tsconfig.build.json",
    ".editorconfig",
    ".gitattributes",
    ".env.example",
    "README.md",
    "THIRD_PARTY_NOTICES.md"
  )) {
    $source = Join-Path $Root $name
    if(Test-Path $source){ Copy-Item $source (Join-Path $stage $name) -Force }
  }

  Copy-Item (Join-Path $Root "src") (Join-Path $stage "src") -Recurse -Force
  Copy-Item (Join-Path $Root "assets") (Join-Path $stage "assets") -Recurse -Force
  $extensionsSrc = Join-Path $Root "extensions"
  if (Test-Path $extensionsSrc) {
    $extensionsDst = Join-Path $stage "extensions"
    New-Item -ItemType Directory -Force -Path $extensionsDst | Out-Null
    & robocopy.exe $extensionsSrc $extensionsDst /E /XD node_modules .git data tmp __pycache__ /XF *.log *.pid /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) {
      throw "Failed to stage extensions directory (robocopy exit $LASTEXITCODE)."
    }
    $global:LASTEXITCODE = 0
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $stage "scripts") | Out-Null
  Copy-Item (Join-Path $Root "scripts\recovery") (Join-Path $stage "scripts\recovery") -Recurse -Force
  Copy-Item (Join-Path $Root "scripts\nas-bootstrap") (Join-Path $stage "scripts\nas-bootstrap") -Recurse -Force
  $releaseSigningScript = Join-Path $Root "scripts\release\release-signing.mjs"
  $releasePublicKey = Join-Path $Root "scripts\release\release-public.pem"
  if ((Test-Path $releaseSigningScript) -and (Test-Path $releasePublicKey)) {
    New-Item -ItemType Directory -Force -Path (Join-Path $stage "scripts\release") | Out-Null
    Copy-Item $releaseSigningScript (Join-Path $stage "scripts\release\release-signing.mjs") -Force
    Copy-Item $releasePublicKey (Join-Path $stage "scripts\release\release-public.pem") -Force
  }
}

$windowsStage = Join-Path $stageRoot "windows"
Copy-SharedFiles $windowsStage
Copy-Item (Join-Path $Root "scripts\windows") (Join-Path $windowsStage "scripts\windows") -Recurse -Force
New-Item -ItemType Directory -Force -Path (Join-Path $windowsStage "scripts\bootstrap") | Out-Null
Copy-Item (Join-Path $Root "scripts\bootstrap\windows.ps1") (Join-Path $windowsStage "scripts\bootstrap\windows.ps1") -Force

# Bundle optional prebuilt Rust nomsod-native.exe helper when available (or build via cargo if installed)
$nativeCrateDir = Join-Path $Root "native\nomsod-native"
$nativeBinRelease = Join-Path $nativeCrateDir "target\release\nomsod-native.exe"
$nativeBinPrebuilt = Join-Path $Root "build\windows\nomsod-native.exe"
$cargoAttempted = $false
$cargoOk = $false
if ((Test-Path (Join-Path $nativeCrateDir "Cargo.toml")) -and (Get-Command cargo -ErrorAction SilentlyContinue)) {
  $cargoAttempted = $true
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    Write-Host "Building optional nomsod-native.exe helper..."
    & cargo build --release --manifest-path (Join-Path $nativeCrateDir "Cargo.toml") 2>&1 | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -eq 0) {
      $cargoOk = $true
    } else {
      Write-Warning "cargo build for nomsod-native exited with code $LASTEXITCODE; skipping stale release binary."
    }
  } catch {
    Write-Warning ("Optional nomsod-native build skipped: " + $_.Exception.Message)
  } finally {
    $ErrorActionPreference = $prevEap
  }
}
$nativeBinSource = ""
if ($cargoOk -and (Test-Path $nativeBinRelease)) {
  $nativeBinSource = $nativeBinRelease
} elseif (-not $cargoAttempted -and (Test-Path $nativeBinRelease)) {
  $nativeBinSource = $nativeBinRelease
} elseif (-not $cargoAttempted -and (Test-Path $nativeBinPrebuilt)) {
  $nativeBinSource = $nativeBinPrebuilt
}
if ($nativeBinSource) {
  New-Item -ItemType Directory -Force -Path (Join-Path $windowsStage "build\windows") | Out-Null
  Copy-Item $nativeBinSource (Join-Path $windowsStage "build\windows\nomsod-native.exe") -Force
}

$macStage = Join-Path $stageRoot "macos"
Copy-SharedFiles $macStage
Copy-Item (Join-Path $Root "scripts\macos") (Join-Path $macStage "scripts\macos") -Recurse -Force
New-Item -ItemType Directory -Force -Path (Join-Path $macStage "scripts\bootstrap") | Out-Null
Copy-Item (Join-Path $Root "scripts\bootstrap\macos.sh") (Join-Path $macStage "scripts\bootstrap\macos.sh") -Force
if (Test-Path (Join-Path $Root "scripts\windows\support-bootstrap.ps1")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $macStage "scripts\windows") | Out-Null
  Copy-Item (Join-Path $Root "scripts\windows\support-bootstrap.ps1") (Join-Path $macStage "scripts\windows\support-bootstrap.ps1") -Force
}

$supportWindowsStage = Join-Path $stageRoot "support-windows"
New-Item -ItemType Directory -Force -Path $supportWindowsStage | Out-Null
Copy-Item (Join-Path $Root "VERSION") (Join-Path $supportWindowsStage "VERSION") -Force
Copy-Item (Join-Path $Root "package.json") (Join-Path $supportWindowsStage "package.json") -Force
New-Item -ItemType Directory -Force -Path (Join-Path $supportWindowsStage "dist") | Out-Null
Copy-Item (Join-Path $Root "dist\agent") (Join-Path $supportWindowsStage "dist\agent") -Recurse -Force
Copy-Item (Join-Path $Root "dist\shared") (Join-Path $supportWindowsStage "dist\shared") -Recurse -Force
New-Item -ItemType Directory -Force -Path (Join-Path $supportWindowsStage "node_modules") | Out-Null
Copy-Item (Join-Path $Root "node_modules\ws") (Join-Path $supportWindowsStage "node_modules\ws") -Recurse -Force
New-Item -ItemType Directory -Force -Path (Join-Path $supportWindowsStage "scripts\windows") | Out-Null
Copy-Item (Join-Path $Root "scripts\windows\NomsodDesktopWin.cs") (Join-Path $supportWindowsStage "scripts\windows\NomsodDesktopWin.cs") -Force
if (Test-Path (Join-Path $Root "scripts\windows\NomsodMcpBackground.cs")) {
  Copy-Item (Join-Path $Root "scripts\windows\NomsodMcpBackground.cs") (Join-Path $supportWindowsStage "scripts\windows\NomsodMcpBackground.cs") -Force
}
if (Test-Path (Join-Path $Root "scripts\windows\NomsodSupportTray.cs")) {
  Copy-Item (Join-Path $Root "scripts\windows\NomsodSupportTray.cs") (Join-Path $supportWindowsStage "scripts\windows\NomsodSupportTray.cs") -Force
}
if (Test-Path (Join-Path $Root "assets\nomsod-mcp-transparent.ico")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $supportWindowsStage "assets") | Out-Null
  Copy-Item (Join-Path $Root "assets\nomsod-mcp-transparent.ico") (Join-Path $supportWindowsStage "assets\nomsod-mcp-transparent.ico") -Force
}

$windowsArchive = Join-Path $releaseDir ("nomsod-mcp-windows-" + $version + ".zip")
$macArchive = Join-Path $releaseDir ("nomsod-mcp-macos-" + $version + ".tar.gz")
$supportWindowsArchive = Join-Path $releaseDir ("nomsod-support-windows-" + $version + ".zip")
Remove-Item $windowsArchive,$macArchive,$supportWindowsArchive -Force -ErrorAction SilentlyContinue

Compress-Archive -Path (Join-Path $windowsStage "*") -DestinationPath $windowsArchive -CompressionLevel Optimal
Compress-Archive -Path (Join-Path $supportWindowsStage "*") -DestinationPath $supportWindowsArchive -CompressionLevel Optimal

& tar.exe -czf $macArchive -C $macStage .
if ($LASTEXITCODE -ne 0) { throw "macOS release archive failed" }

$windowsSha = (Get-FileHash -Algorithm SHA256 -Path $windowsArchive).Hash.ToLowerInvariant()
$macSha = (Get-FileHash -Algorithm SHA256 -Path $macArchive).Hash.ToLowerInvariant()
$supportWindowsSha = (Get-FileHash -Algorithm SHA256 -Path $supportWindowsArchive).Hash.ToLowerInvariant()
$publishedAt = [DateTime]::UtcNow.ToString("o")
$base = $PublicBaseUrl.TrimEnd("/")

$windowsManifest = [ordered]@{
  version = $version
  platform = "windows"
  publishedAt = $publishedAt
  url = "$base/releases/$version/nomsod-mcp-windows-$version.zip"
  sha256 = $windowsSha
  bytes = (Get-Item $windowsArchive).Length
  installer = "$base/install/windows.ps1"
  checkIntervalSeconds = 60
}

$macManifest = [ordered]@{
  version = $version
  platform = "macos"
  publishedAt = $publishedAt
  url = "$base/releases/$version/nomsod-mcp-macos-$version.tar.gz"
  sha256 = $macSha
  bytes = (Get-Item $macArchive).Length
  installer = "$base/install/macos.sh"
  checkIntervalSeconds = 60
}

$supportWindowsManifest = [ordered]@{
  version = $version
  platform = "windows"
  kind = "support-agent"
  publishedAt = $publishedAt
  url = "$base/releases/$version/nomsod-support-windows-$version.zip"
  sha256 = $supportWindowsSha
  bytes = (Get-Item $supportWindowsArchive).Length
  bootstrap = "$base/install/support-bootstrap.ps1"
}

$utf8 = New-Object Text.UTF8Encoding($false)
$windowsJson = $windowsManifest | ConvertTo-Json -Depth 5
$macJson = $macManifest | ConvertTo-Json -Depth 5
$supportWindowsJson = $supportWindowsManifest | ConvertTo-Json -Depth 5

$windowsManifestPath = Join-Path $releaseDir "windows.json"
$macManifestPath = Join-Path $releaseDir "macos.json"
$supportWindowsManifestPath = Join-Path $releaseDir "support-windows.json"

[IO.File]::WriteAllText($windowsManifestPath, $windowsJson + [Environment]::NewLine, $utf8)
[IO.File]::WriteAllText($macManifestPath, $macJson + [Environment]::NewLine, $utf8)
[IO.File]::WriteAllText($supportWindowsManifestPath, $supportWindowsJson + [Environment]::NewLine, $utf8)

$signingScript = Join-Path $Root "scripts\release\release-signing.mjs"
$signingKeyPath = if ($env:NOMSOD_RELEASE_SIGNING_KEY) {
  $env:NOMSOD_RELEASE_SIGNING_KEY
} elseif ($env:LOCALAPPDATA) {
  Join-Path $env:LOCALAPPDATA "Nomsod MCP\data\release-signing.key.pem"
} else {
  ""
}
if ((Test-Path $signingScript) -and $signingKeyPath -and (Test-Path $signingKeyPath)) {
  $winInstallerPath = Join-Path $installDir "windows.ps1"
  $macInstallerPath = Join-Path $installDir "macos.sh"
  $supportInstallerPath = Join-Path $installDir "support-bootstrap.ps1"
  & node $signingScript sign --manifest $windowsManifestPath --private $signingKeyPath --installer $winInstallerPath
  if ($LASTEXITCODE -ne 0) { throw "Failed to sign windows.json manifest" }
  & node $signingScript sign --manifest $macManifestPath --private $signingKeyPath --installer $macInstallerPath
  if ($LASTEXITCODE -ne 0) { throw "Failed to sign macos.json manifest" }
  if (Test-Path $supportInstallerPath) {
    & node $signingScript sign --manifest $supportWindowsManifestPath --private $signingKeyPath --installer $supportInstallerPath
  } else {
    & node $signingScript sign --manifest $supportWindowsManifestPath --private $signingKeyPath
  }
  if ($LASTEXITCODE -ne 0) { throw "Failed to sign support-windows.json manifest" }
  Write-Host "Signed release manifests with Ed25519 key."
} elseif ($AllowUnsigned) {
  Write-Warning "Ed25519 release signing key not found; publishing unsigned manifests (-AllowUnsigned specified)."
} else {
  throw "Ed25519 release signing key not found at '$signingKeyPath'. Refusing to publish unsigned release manifests (pass -AllowUnsigned to override)."
}

Copy-Item $windowsManifestPath (Join-Path $latestDir "windows.json") -Force
Copy-Item $macManifestPath (Join-Path $latestDir "macos.json") -Force
Copy-Item $supportWindowsManifestPath (Join-Path $latestDir "support-windows.json") -Force

$promotedTo = ""
if ($DistributionTarget) {
  $sourceDistribution = [IO.Path]::GetFullPath($distribution)
  $targetDistribution = [IO.Path]::GetFullPath($DistributionTarget)

  if ($targetDistribution -ne $sourceDistribution) {
    $targetReleaseDir = Join-Path $targetDistribution ("releases\" + $version)
    $targetLatestDir = Join-Path $targetDistribution "releases\latest"
    $targetInstallDir = Join-Path $targetDistribution "install"
    New-Item -ItemType Directory -Force -Path $targetReleaseDir,$targetLatestDir,$targetInstallDir | Out-Null

    foreach ($sourceFile in Get-ChildItem $releaseDir -File) {
      $targetFile = Join-Path $targetReleaseDir $sourceFile.Name
      if (Test-Path $targetFile) {
        $sourceHash = (Get-FileHash -Algorithm SHA256 -Path $sourceFile.FullName).Hash
        $targetHash = (Get-FileHash -Algorithm SHA256 -Path $targetFile).Hash
        if ($sourceHash -ne $targetHash) {
          throw "Refusing to replace immutable release file with different content: $targetFile"
        }
      } else {
        Copy-Item $sourceFile.FullName $targetFile
      }
    }

    Copy-Item (Join-Path $installDir "windows.ps1") (Join-Path $targetInstallDir "windows.ps1") -Force
    Copy-Item (Join-Path $installDir "macos.sh") (Join-Path $targetInstallDir "macos.sh") -Force
    if (Test-Path (Join-Path $installDir "support-bootstrap.ps1")) {
      Copy-Item (Join-Path $installDir "support-bootstrap.ps1") (Join-Path $targetInstallDir "support-bootstrap.ps1") -Force
    }

    # Publish latest pointers last so clients cannot observe a manifest before its immutable artifacts exist.
    Copy-Item (Join-Path $latestDir "windows.json") (Join-Path $targetLatestDir "windows.json") -Force
    Copy-Item (Join-Path $latestDir "macos.json") (Join-Path $targetLatestDir "macos.json") -Force
    Copy-Item (Join-Path $latestDir "support-windows.json") (Join-Path $targetLatestDir "support-windows.json") -Force
    $promotedTo = $targetDistribution
  } else {
    $promotedTo = $sourceDistribution
  }
}

$nasBootstrapSynced = $false
if ($DistributionTarget) {
  $nasPublisher = Join-Path $Root "scripts\nas-bootstrap\publish-to-nas.ps1"
  $runtimeRoot = Split-Path (Split-Path ([IO.Path]::GetFullPath($DistributionTarget)) -Parent) -Parent
  if ((Test-Path $nasPublisher) -and (Test-Path (Join-Path $runtimeRoot ".env"))) {
    try {
      & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $nasPublisher -RuntimeRoot $runtimeRoot
      if ($LASTEXITCODE -eq 0) { $nasBootstrapSynced = $true }
      else { Write-Warning "NAS bootstrap synchronization exited with code $LASTEXITCODE." }
    } catch {
      Write-Warning ("NAS bootstrap synchronization failed: " + $_.Exception.Message)
    }
  }
}

Write-Host ""
Write-Host "Nomsod MCP v$version release built."
Write-Host "Windows: $windowsArchive"
Write-Host "  SHA256: $windowsSha"
Write-Host "Support: $supportWindowsArchive"
Write-Host "  SHA256: $supportWindowsSha"
Write-Host "macOS:   $macArchive"
Write-Host "  SHA256: $macSha"
Write-Host "Distribution: $distribution"
if ($promotedTo) { Write-Host "Promoted to:  $promotedTo" }
if ($nasBootstrapSynced) { Write-Host "NAS bootstrap: KKSM2 / KKS updated" }

if ($Push -or $SyncPeers) {
  $curBranch = (& git rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
  if ($curBranch -eq "main") {
    Write-Host "Pushing origin/main..."
    & git push origin main
    if ($LASTEXITCODE -ne 0) { throw "git push origin main failed" }
  } else {
    Write-Warning "Skipping git push: current branch is '$curBranch' (expected 'main')."
  }
}

if ($SyncPeers) {
  $peerSyncScript = Join-Path $PSScriptRoot "sync-cluster-repos.ps1"
  if (Test-Path $peerSyncScript) {
    Write-Host "Syncing registered dev repos across SSH Mesh peers..."
    & $peerSyncScript
  }
}

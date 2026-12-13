param(
  [string]$Root = "",
  [string]$PublicBaseUrl = "https://mcp.nomsod.net",
  [string]$DistributionTarget = "",
  [ValidateSet("", "patch", "minor", "major")]
  [string]$Bump = "",
  [switch]$NoPromote,
  [switch]$Push,
  [switch]$SyncPeers,
  [switch]$AllowDirty,
  [switch]$AllowUnsigned,
  [switch]$SkipVerify,
  [switch]$FreshInstall,
  [switch]$ForceNativeBuild,
  [switch]$NoWakePeers,
  [switch]$WaitForNodes,
  [int]$WaitTimeoutSeconds = 180,
  [int]$PeerSyncTimeoutSeconds = 3,
  [switch]$DeployMini,
  [string]$MiniSshHost = "kksm2",
  [string]$MiniRemoteDir = "/volume1/docker/nomsod-mini"
)

$ErrorActionPreference = "Stop"

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

$releaseUtilsScript = Join-Path $Root "scripts\release\release-utils.mjs"
$bumpVersionScript = Join-Path $Root "scripts\release\bump-version.mjs"
$convergenceScript = Join-Path $Root "scripts\release\check-convergence.mjs"

function Invoke-NativeQuiet {
  param(
    [string]$FilePath,
    [string[]]$Arguments
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = (& $FilePath @Arguments 2>&1 | Out-String)
    return [pscustomobject]@{
      ExitCode = $LASTEXITCODE
      Output = $output.Trim()
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Assert-MainNotBehindOrigin {
  param([string]$RepoRoot)
  if (-not (Get-Command git -ErrorAction SilentlyContinue) -or -not (Test-Path (Join-Path $RepoRoot ".git"))) {
    return
  }
  $branchRes = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $RepoRoot, "rev-parse", "--abbrev-ref", "HEAD")
  if ($branchRes.ExitCode -ne 0 -or $branchRes.Output -ne "main") {
    return
  }
  Write-Host "Checking origin/main sync..."
  $fetchRes = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $RepoRoot, "fetch", "--prune", "origin", "main")
  if ($fetchRes.ExitCode -ne 0) {
    throw ("git fetch origin main failed: " + $fetchRes.Output)
  }
  $behindRes = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $RepoRoot, "rev-list", "--count", "HEAD..origin/main")
  if ($behindRes.ExitCode -ne 0 -or $behindRes.Output -notmatch '^\d+$') {
    throw ("git rev-list HEAD..origin/main failed: " + $behindRes.Output)
  }
  $behindCount = [int]$behindRes.Output
  if ($behindCount -gt 0) {
    throw "Local 'main' is behind origin/main by $behindCount commit(s). Pull or rebase before publishing."
  }
}

function New-FastZipArchive {
  param(
    [string]$SourceDir,
    [string]$DestinationPath
  )
  $childEntries = @(Get-ChildItem -LiteralPath $SourceDir -Force | Where-Object { $_.Name -notin @(".", "..") })
  if (Get-Command tar.exe -ErrorAction SilentlyContinue) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      # Enumerate top-level children explicitly (including dotfiles) so zip entries keep flat relative paths without a leading "./".
      $childNames = @($childEntries | Select-Object -ExpandProperty Name)
      if ($childNames.Count -eq 0) {
        Write-Warning "New-FastZipArchive: source directory '$SourceDir' is empty; falling back to Compress-Archive."
      } else {
        & tar.exe -a -c -f $DestinationPath -C $SourceDir -- @childNames 2>&1 | Out-Null
        $tarExit = $LASTEXITCODE
        if ($tarExit -eq 0 -and (Test-Path $DestinationPath) -and (Get-Item $DestinationPath).Length -gt 0) {
          return
        }
        Remove-Item $DestinationPath -Force -ErrorAction SilentlyContinue
        Write-Warning "tar.exe zip creation exited with code $tarExit; falling back to Compress-Archive."
      }
    } finally {
      $ErrorActionPreference = $prevEap
    }
  }
  $fallbackItems = @($childEntries | Select-Object -ExpandProperty FullName)
  if ($fallbackItems.Count -gt 0) {
    Compress-Archive -LiteralPath $fallbackItems -DestinationPath $DestinationPath -CompressionLevel Optimal
  } else {
    Compress-Archive -Path (Join-Path $SourceDir "*") -DestinationPath $DestinationPath -CompressionLevel Optimal
  }
}

function ConvertTo-Utf8Base64 {
  param([string]$Text)
  $utf8NoBom = New-Object Text.UTF8Encoding($false)
  return [Convert]::ToBase64String($utf8NoBom.GetBytes($Text))
}

function Read-StampTextSafe {
  param([string]$Path)
  if (-not (Test-Path $Path)) { return "" }
  try {
    return ([IO.File]::ReadAllText($Path)).Trim()
  } catch {
    return ""
  }
}

function Write-StampTextSafe {
  param(
    [string]$Path,
    [string]$Value
  )
  $parent = Split-Path -Parent $Path
  if (-not $parent -or -not (Test-Path $parent)) { return }
  $tmpPath = "$Path.$PID." + [guid]::NewGuid().ToString("N") + ".tmp"
  try {
    $utf8NoBom = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($tmpPath, $Value + [Environment]::NewLine, $utf8NoBom)
    if (Test-Path $Path) {
      [IO.File]::Replace($tmpPath, $Path, [NullString]::Value)
    } else {
      [IO.File]::Move($tmpPath, $Path)
    }
  } catch {
    Remove-Item $tmpPath -Force -ErrorAction SilentlyContinue
  }
}

function Assert-VersionParity {
  param([string]$RepoRoot)
  $ver = ([IO.File]::ReadAllText((Join-Path $RepoRoot "VERSION"))).Trim()
  if ($ver -notmatch '^\d+\.\d+\.\d+$') {
    throw "VERSION must contain a semantic version such as 0.2.0"
  }
  $pkgVer = (Get-Content (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json).version
  if ($pkgVer -ne $ver) {
    throw "VERSION ($ver) must match package.json version ($pkgVer)"
  }
  $lp = Join-Path $RepoRoot "package-lock.json"
  if (Test-Path $lp) {
    $lockPair = (& node -e "const l=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8').replace(/^\uFEFF/,'')); console.log((l.version||'')+'|'+((l.packages&&l.packages['']&&l.packages[''].version)||l.version||''));" $lp | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to parse package-lock.json for version parity check."
    }
    $lockParts = $lockPair -split '\|', 2
    $lockVer = if ($lockParts.Count -ge 1) { $lockParts[0] } else { "" }
    $lockRootVer = if ($lockParts.Count -ge 2) { $lockParts[1] } else { $lockVer }
    if ($lockVer -ne $ver -or $lockRootVer -ne $ver) {
      throw "VERSION ($ver) must match package-lock.json version ($lockVer / $lockRootVer)"
    }
  }
  $cp = Join-Path $RepoRoot "native\nomsod-native\Cargo.toml"
  if (Test-Path $cp) {
    $cargoRaw = [IO.File]::ReadAllText($cp)
    if ($cargoRaw -match '(?ms)^\[package\]\s*(?:(?!^\[).)*?^\s*version\s*=\s*"([^"]+)"') {
      $cargoVer = $Matches[1].Trim()
      if ($cargoVer -ne $ver) {
        throw "VERSION ($ver) must match native/nomsod-native/Cargo.toml version ($cargoVer)"
      }
    }
  }
  return $ver
}

Set-Location $Root

function Resolve-MiniSshTargetFromCluster {
  param(
    [string]$TargetId,
    [string]$RuntimeRoot,
    [string]$ReleaseUtilsScript
  )
  if (-not $TargetId -or $TargetId.Contains("@") -or $TargetId.Contains(":")) {
    return $null
  }
  if (-not $RuntimeRoot -or -not $ReleaseUtilsScript -or -not (Test-Path $ReleaseUtilsScript)) {
    return $null
  }
  $res = Invoke-NativeQuiet -FilePath "node" -Arguments @(
    $ReleaseUtilsScript, "control-call",
    "--runtime-root", $RuntimeRoot,
    "--method", "GET",
    "--path", "/ssh-targets",
    "--timeout", "4000"
  )
  if ($res.ExitCode -ne 0 -or -not $res.Output) {
    return $null
  }
  try {
    $parsed = $res.Output | ConvertFrom-Json
  } catch {
    return $null
  }
  if ($null -eq $parsed -or $parsed.ok -ne $true -or -not $parsed.PSObject.Properties['json'] -or $null -eq $parsed.json -or -not $parsed.json.PSObject.Properties['targets'] -or $null -eq $parsed.json.targets) {
    return $null
  }
  $normalizedId = $TargetId -replace '^ssh_', ''
  $match = $parsed.json.targets | Where-Object {
    $null -ne $_ -and $_.PSObject.Properties['id'] -and (
      [string]$_.id -ieq $TargetId -or [string]$_.id -ieq $normalizedId
    )
  } | Select-Object -First 1
  if ($null -eq $match) {
    return $null
  }
  $sshHost = if ($match.PSObject.Properties['host']) { ([string]$match.host).Trim() } else { "" }
  $sshUser = if ($match.PSObject.Properties['username'] -and $match.username) {
    ([string]$match.username).Trim()
  } elseif ($match.PSObject.Properties['user'] -and $match.user) {
    ([string]$match.user).Trim()
  } else {
    ""
  }
  $sshPort = 22
  if ($match.PSObject.Properties['port'] -and $null -ne $match.port -and ([string]$match.port).Trim()) {
    $parsedPort = 0
    if (-not [int]::TryParse(([string]$match.port).Trim(), [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
      return $null
    }
    $sshPort = $parsedPort
  }
  if (-not $sshHost -or $sshHost.StartsWith("-") -or $sshHost -notmatch '^[A-Za-z0-9._:\[\]-]+$') {
    return $null
  }
  if ($sshUser) {
    if ($sshUser.StartsWith("-") -or $sshUser -notmatch '^[A-Za-z0-9._-]+$') {
      return $null
    }
    $targetSpec = "${sshUser}@${sshHost}"
  } else {
    $targetSpec = $sshHost
  }
  return [pscustomobject]@{
    Target = $targetSpec
    Port = $sshPort
  }
}

# Fail-fast preflight validation before touching node_modules, committing a version bump, or staging artifacts.
if ($DeployMini) {
  if (-not $PSBoundParameters.ContainsKey("MiniSshHost") -and $env:NOMSOD_MINI_SSH_HOST -and $env:NOMSOD_MINI_SSH_HOST.Trim()) {
    $MiniSshHost = $env:NOMSOD_MINI_SSH_HOST.Trim()
  }
  if (-not $MiniSshHost -or $MiniSshHost.StartsWith("-") -or $MiniSshHost -notmatch '^[A-Za-z0-9._@:\[\]-]+$') {
    throw "Invalid -MiniSshHost value: '$MiniSshHost'"
  }
  if (-not $MiniRemoteDir -or $MiniRemoteDir -notmatch '^/[A-Za-z0-9._/@ -]+$' -or (($MiniRemoteDir -split '/') -contains '..')) {
    throw "Invalid -MiniRemoteDir value: '$MiniRemoteDir'"
  }
}

if ($SkipVerify -and $FreshInstall) {
  throw "Cannot combine -SkipVerify with -FreshInstall; run full verification after a fresh dependency install."
}

$preBumpVerified = $false
if ($SkipVerify) {
  if (-not (Test-Path $releaseUtilsScript)) {
    throw "Cannot use -SkipVerify: missing $releaseUtilsScript"
  }
  $stampRes = Invoke-NativeQuiet -FilePath "node" -Arguments @($releaseUtilsScript, "check-verify-stamp", $Root)
  if ($stampRes.ExitCode -ne 0) {
    throw ("Refusing -SkipVerify: " + $stampRes.Output)
  }
  Write-Host $stampRes.Output
  $preBumpVerified = $true
}

if (-not $AllowDirty -and (Get-Command git -ErrorAction SilentlyContinue) -and (Test-Path (Join-Path $Root ".git"))) {
  $dirtyRes = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $Root, "status", "--porcelain")
  if ($dirtyRes.ExitCode -ne 0) {
    throw ("git status failed: " + $dirtyRes.Output)
  }
  if ($dirtyRes.Output) {
    throw "Refusing to publish from a dirty git working tree. Commit/stash changes first, or pass -AllowDirty to override."
  }
}

if (-not $DistributionTarget -and -not $NoPromote -and $env:LOCALAPPDATA) {
  $defaultRuntimeRoot = Join-Path $env:LOCALAPPDATA "Nomsod MCP"
  if (Test-Path (Join-Path $defaultRuntimeRoot ".env")) {
    $DistributionTarget = Join-Path $defaultRuntimeRoot "data\distribution"
    Write-Host "Auto-detected live runtime distribution target: $DistributionTarget (pass -NoPromote to skip promotion)"
  }
}

$lockPath = Join-Path $Root "package-lock.json"
$version = Assert-VersionParity -RepoRoot $Root
$plannedVersion = $version
if ($Bump) {
  if (-not (Test-Path $bumpVersionScript)) {
    throw "Missing bump-version helper at $bumpVersionScript"
  }
  $planRes = Invoke-NativeQuiet -FilePath "node" -Arguments @(
    "--input-type=module", "-e",
    "import { pathToFileURL } from 'node:url'; const { bumpSemver } = await import(pathToFileURL(process.argv[2]).href); process.stdout.write(bumpSemver(process.argv[3], process.argv[4]));",
    "plan-bump", $bumpVersionScript, $version, $Bump
  )
  if ($planRes.ExitCode -ne 0 -or $planRes.Output -notmatch '^\d+\.\d+\.\d+$') {
    throw ("Failed to compute planned version for -Bump '$Bump': " + $planRes.Output)
  }
  $plannedVersion = $planRes.Output
}

$distribution = Join-Path $Root "data\distribution"
$plannedReleaseDir = Join-Path $distribution ("releases\" + $plannedVersion)
if ((Test-Path $plannedReleaseDir) -and (Get-ChildItem $plannedReleaseDir -File -ErrorAction SilentlyContinue | Select-Object -First 1)) {
  throw "Release $plannedVersion already exists. Bump VERSION before publishing; versioned artifacts are immutable."
}
if ($DistributionTarget) {
  $plannedTargetReleaseDir = Join-Path ([IO.Path]::GetFullPath($DistributionTarget)) ("releases\" + $plannedVersion)
  if ((Test-Path $plannedTargetReleaseDir) -and (Get-ChildItem $plannedTargetReleaseDir -File -ErrorAction SilentlyContinue | Select-Object -First 1)) {
    throw "Target release $plannedVersion already exists at $plannedTargetReleaseDir. Bump VERSION before publishing; versioned artifacts are immutable."
  }
}

$signingScript = Join-Path $Root "scripts\release\release-signing.mjs"
$signingKeyPath = if ($env:NOMSOD_RELEASE_SIGNING_KEY) {
  $env:NOMSOD_RELEASE_SIGNING_KEY
} elseif ($env:LOCALAPPDATA) {
  Join-Path $env:LOCALAPPDATA "Nomsod MCP\data\release-signing.key.pem"
} else {
  ""
}
if (-not $AllowUnsigned -and (-not (Test-Path $signingScript) -or -not $signingKeyPath -or -not (Test-Path $signingKeyPath))) {
  throw "Ed25519 release signing key not found at '$signingKeyPath'. Refusing to publish unsigned release manifests (pass -AllowUnsigned to override)."
}

$checkedOriginSync = $false
if ($Push -or $SyncPeers) {
  Assert-MainNotBehindOrigin -RepoRoot $Root
  $checkedOriginSync = $true
}

$script:skipNpmCi = $false
$lockStampPath = Join-Path $Root "node_modules\.nomsod-lock.sha256"
$currentLockHash = ""
$verifiedReadyToStamp = $false

function Invoke-PublishDependencies {
  Write-Host "Installing dependencies for Nomsod MCP v$plannedVersion..."
  if (Test-Path $lockPath) {
    npm ci --no-fund --no-audit
  } else {
    npm install --no-fund --no-audit
  }
  if ($LASTEXITCODE -ne 0) { throw "npm dependency install failed" }
  if ($currentLockHash -and (Test-Path (Join-Path $Root "node_modules"))) {
    Write-StampTextSafe -Path $lockStampPath -Value $currentLockHash
  }
}

function Invoke-PublishBuild {
  npm run build
  if ($LASTEXITCODE -ne 0 -and $script:skipNpmCi) {
    Write-Warning "npm run build failed after skipping npm ci; reinstalling dependencies and retrying build once."
    $script:skipNpmCi = $false
    Invoke-PublishDependencies
    npm run build
  }
  if ($LASTEXITCODE -ne 0) { throw "build failed" }
}

$prevNpmEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
  if ((Test-Path $lockPath) -and (Test-Path $releaseUtilsScript)) {
    $hashRes = Invoke-NativeQuiet -FilePath "node" -Arguments @($releaseUtilsScript, "lock-hash", $lockPath)
    if ($hashRes.ExitCode -eq 0 -and $hashRes.Output -match '^[0-9a-f]{64}$') {
      $currentLockHash = $hashRes.Output
    }
  }
  $hasTsc = (Test-Path (Join-Path $Root "node_modules\.bin\tsc.cmd")) -or (Test-Path (Join-Path $Root "node_modules\.bin\tsc"))
  if (-not $FreshInstall -and $currentLockHash -and $hasTsc) {
    $savedLockHash = Read-StampTextSafe -Path $lockStampPath
    if ($savedLockHash -eq $currentLockHash) {
      $script:skipNpmCi = $true
    }
  }
  if ($script:skipNpmCi) {
    Write-Host "Skipping npm ci (normalized package-lock.json hash unchanged; pass -FreshInstall to force)."
  } else {
    Invoke-PublishDependencies
  }

  if ($SkipVerify -and $preBumpVerified) {
    Write-Host "Skipping typecheck and tests (-SkipVerify matched clean verified commit); rebuilding dist/..."
    Invoke-PublishBuild
  } else {
    Write-Host "Validating Nomsod MCP v$plannedVersion..."
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { throw "typecheck failed" }
    npm test
    if ($LASTEXITCODE -ne 0) { throw "tests failed" }
    Invoke-PublishBuild
    $doctorScript = Join-Path $Root "scripts\doctor.mjs"
    if (Test-Path $doctorScript) {
      node $doctorScript --offline
      if ($LASTEXITCODE -ne 0) { throw "doctor check failed" }
    }
    $verifiedReadyToStamp = $true
  }
} finally {
  $ErrorActionPreference = $prevNpmEap
}

if ($Bump) {
  $bumpArgs = @($bumpVersionScript, "--bump", $Bump, "--root", $Root, "--commit")
  if ($AllowDirty) { $bumpArgs += "--allow-dirty" }
  if ($checkedOriginSync) { $bumpArgs += "--skip-fetch" }
  $prevBumpEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & node @bumpArgs
    if ($LASTEXITCODE -ne 0) { throw "Version bump failed (exit=$LASTEXITCODE)" }
  } finally {
    $ErrorActionPreference = $prevBumpEap
  }
  $version = Assert-VersionParity -RepoRoot $Root
  if ($version -ne $plannedVersion) {
    throw "Post-bump version ($version) differed from planned version ($plannedVersion)."
  }
}

$releasesRoot = Join-Path $distribution "releases"
$releaseDir = Join-Path $releasesRoot $version
$latestDir = Join-Path $releasesRoot "latest"
$installDir = Join-Path $distribution "install"

if ((Test-Path $releaseDir) -and (Get-ChildItem $releaseDir -File -ErrorAction SilentlyContinue | Select-Object -First 1)) {
  throw "Release $version already exists. Bump VERSION before publishing; versioned artifacts are immutable."
}

$stageRoot = Join-Path $Root "data\release-build"
$releaseStageDir = Join-Path $stageRoot ("release-" + $version)
$installStageDir = Join-Path $stageRoot "install"
$pushedOriginMain = $false
$windowsArchive = Join-Path $releaseDir ("nomsod-mcp-windows-" + $version + ".zip")
$macArchive = Join-Path $releaseDir ("nomsod-mcp-macos-" + $version + ".tar.gz")
$supportWindowsArchive = Join-Path $releaseDir ("nomsod-support-windows-" + $version + ".zip")
$windowsManifestPath = Join-Path $releaseDir "windows.json"
$macManifestPath = Join-Path $releaseDir "macos.json"
$supportWindowsManifestPath = Join-Path $releaseDir "support-windows.json"
$windowsSha = ""
$macSha = ""
$supportWindowsSha = ""
$base = $PublicBaseUrl.TrimEnd("/")

Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
try {
New-Item -ItemType Directory -Force -Path $stageRoot,$releaseStageDir,$installStageDir | Out-Null

Copy-Item (Join-Path $Root "scripts\bootstrap\windows.ps1") (Join-Path $installStageDir "windows.ps1") -Force
Copy-Item (Join-Path $Root "scripts\bootstrap\macos.sh") (Join-Path $installStageDir "macos.sh") -Force
$supportBootstrapSrc = Join-Path $Root "scripts\windows\support-bootstrap.ps1"
if (Test-Path $supportBootstrapSrc) {
  Copy-Item $supportBootstrapSrc (Join-Path $installStageDir "support-bootstrap.ps1") -Force
}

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
  if (Test-Path $releaseUtilsScript) {
    New-Item -ItemType Directory -Force -Path (Join-Path $stage "scripts\release") | Out-Null
    Copy-Item $releaseUtilsScript (Join-Path $stage "scripts\release\release-utils.mjs") -Force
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
$nativeHashStamp = Join-Path $nativeCrateDir ".nomsod-native.sha256"
$currentNativeHash = ""
$skipNativeBuild = $false
if ((Test-Path (Join-Path $nativeCrateDir "Cargo.toml")) -and (Test-Path $releaseUtilsScript)) {
  $nativeHashRes = Invoke-NativeQuiet -FilePath "node" -Arguments @($releaseUtilsScript, "native-hash", $nativeCrateDir)
  if ($nativeHashRes.ExitCode -eq 0 -and $nativeHashRes.Output -match '^[0-9a-f]{64}$') {
    $currentNativeHash = $nativeHashRes.Output
  }
}
if (-not $ForceNativeBuild -and $currentNativeHash -and (Test-Path $nativeBinRelease)) {
  $savedNativeHash = Read-StampTextSafe -Path $nativeHashStamp
  if ($savedNativeHash -eq $currentNativeHash) {
    $skipNativeBuild = $true
    Write-Host "Skipping cargo build for nomsod-native.exe (crate sources unchanged; pass -ForceNativeBuild to force)."
  }
}
$cargoAttempted = $false
$cargoOk = $skipNativeBuild
if (-not $skipNativeBuild -and (Test-Path (Join-Path $nativeCrateDir "Cargo.toml")) -and (Get-Command cargo -ErrorAction SilentlyContinue)) {
  $cargoAttempted = $true
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    Write-Host "Building optional nomsod-native.exe helper..."
    & cargo build --release --manifest-path (Join-Path $nativeCrateDir "Cargo.toml") 2>&1 | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -eq 0) {
      $cargoOk = $true
      if ($currentNativeHash -and (Test-Path $nativeBinRelease)) {
        Write-StampTextSafe -Path $nativeHashStamp -Value $currentNativeHash
      }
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

$windowsStageArchive = Join-Path $releaseStageDir ("nomsod-mcp-windows-" + $version + ".zip")
$macStageArchive = Join-Path $releaseStageDir ("nomsod-mcp-macos-" + $version + ".tar.gz")
$supportWindowsStageArchive = Join-Path $releaseStageDir ("nomsod-support-windows-" + $version + ".zip")
Remove-Item $windowsStageArchive,$macStageArchive,$supportWindowsStageArchive -Force -ErrorAction SilentlyContinue

New-FastZipArchive -SourceDir $windowsStage -DestinationPath $windowsStageArchive
New-FastZipArchive -SourceDir $supportWindowsStage -DestinationPath $supportWindowsStageArchive

& tar.exe -czf $macStageArchive -C $macStage .
if ($LASTEXITCODE -ne 0) { throw "macOS release archive failed" }

$windowsSha = (Get-FileHash -Algorithm SHA256 -Path $windowsStageArchive).Hash.ToLowerInvariant()
$macSha = (Get-FileHash -Algorithm SHA256 -Path $macStageArchive).Hash.ToLowerInvariant()
$supportWindowsSha = (Get-FileHash -Algorithm SHA256 -Path $supportWindowsStageArchive).Hash.ToLowerInvariant()
$publishedAt = [DateTime]::UtcNow.ToString("o")

$windowsManifest = [ordered]@{
  version = $version
  platform = "windows"
  publishedAt = $publishedAt
  url = "$base/releases/$version/nomsod-mcp-windows-$version.zip"
  sha256 = $windowsSha
  bytes = (Get-Item $windowsStageArchive).Length
  installer = "$base/install/windows.ps1"
  checkIntervalSeconds = 60
}

$macManifest = [ordered]@{
  version = $version
  platform = "macos"
  publishedAt = $publishedAt
  url = "$base/releases/$version/nomsod-mcp-macos-$version.tar.gz"
  sha256 = $macSha
  bytes = (Get-Item $macStageArchive).Length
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
  bytes = (Get-Item $supportWindowsStageArchive).Length
  bootstrap = "$base/install/support-bootstrap.ps1"
}

$utf8 = New-Object Text.UTF8Encoding($false)
$windowsJson = $windowsManifest | ConvertTo-Json -Depth 5
$macJson = $macManifest | ConvertTo-Json -Depth 5
$supportWindowsJson = $supportWindowsManifest | ConvertTo-Json -Depth 5

$windowsStageManifestPath = Join-Path $releaseStageDir "windows.json"
$macStageManifestPath = Join-Path $releaseStageDir "macos.json"
$supportWindowsStageManifestPath = Join-Path $releaseStageDir "support-windows.json"

[IO.File]::WriteAllText($windowsStageManifestPath, $windowsJson + [Environment]::NewLine, $utf8)
[IO.File]::WriteAllText($macStageManifestPath, $macJson + [Environment]::NewLine, $utf8)
[IO.File]::WriteAllText($supportWindowsStageManifestPath, $supportWindowsJson + [Environment]::NewLine, $utf8)

if ((Test-Path $signingScript) -and $signingKeyPath -and (Test-Path $signingKeyPath)) {
  $winInstallerPath = Join-Path $installStageDir "windows.ps1"
  $macInstallerPath = Join-Path $installStageDir "macos.sh"
  $supportInstallerPath = Join-Path $installStageDir "support-bootstrap.ps1"
  & node $signingScript sign --manifest $windowsStageManifestPath --private $signingKeyPath --installer $winInstallerPath
  if ($LASTEXITCODE -ne 0) { throw "Failed to sign windows.json manifest" }
  & node $signingScript sign --manifest $macStageManifestPath --private $signingKeyPath --installer $macInstallerPath
  if ($LASTEXITCODE -ne 0) { throw "Failed to sign macos.json manifest" }
  if (Test-Path $supportInstallerPath) {
    & node $signingScript sign --manifest $supportWindowsStageManifestPath --private $signingKeyPath --installer $supportInstallerPath
  } else {
    & node $signingScript sign --manifest $supportWindowsStageManifestPath --private $signingKeyPath
  }
  if ($LASTEXITCODE -ne 0) { throw "Failed to sign support-windows.json manifest" }
  Write-Host "Signed release manifests with Ed25519 key."
} elseif ($AllowUnsigned) {
  Write-Warning "Ed25519 release signing key not found; publishing unsigned manifests (-AllowUnsigned specified)."
} else {
  throw "Ed25519 release signing key not found at '$signingKeyPath'. Refusing to publish unsigned release manifests (pass -AllowUnsigned to override)."
}

# Push origin/main BEFORE moving staged artifacts into data/distribution/releases/<version> or promoting latest pointers.
if ($Push -or $SyncPeers) {
  $branchCheck = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $Root, "rev-parse", "--abbrev-ref", "HEAD")
  $curBranch = $branchCheck.Output
  if ($curBranch -eq "main") {
    if (-not $checkedOriginSync) {
      Assert-MainNotBehindOrigin -RepoRoot $Root
    }
    Write-Host "Pushing origin/main before promoting release pointers..."
    $pushRes = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $Root, "push", "origin", "main")
    if ($pushRes.Output) { Write-Host $pushRes.Output }
    if ($pushRes.ExitCode -ne 0) { throw "git push origin main failed (release was NOT published or promoted to latest)" }
    $pushedOriginMain = $true
  } else {
    Write-Warning "Skipping git push: current branch is '$curBranch' (expected 'main')."
  }
}

New-Item -ItemType Directory -Force -Path $releasesRoot,$latestDir,$installDir | Out-Null
if ((Test-Path $releaseDir) -and (Get-ChildItem $releaseDir -File -ErrorAction SilentlyContinue | Select-Object -First 1)) {
  throw "Release $version already exists. Bump VERSION before publishing; versioned artifacts are immutable."
}
if (Test-Path $releaseDir) {
  Remove-Item -LiteralPath $releaseDir -Recurse -Force
}
Move-Item -LiteralPath $releaseStageDir -Destination $releaseDir

Copy-Item (Join-Path $installStageDir "windows.ps1") (Join-Path $installDir "windows.ps1") -Force
Copy-Item (Join-Path $installStageDir "macos.sh") (Join-Path $installDir "macos.sh") -Force
if (Test-Path (Join-Path $installStageDir "support-bootstrap.ps1")) {
  Copy-Item (Join-Path $installStageDir "support-bootstrap.ps1") (Join-Path $installDir "support-bootstrap.ps1") -Force
}

Copy-Item $windowsManifestPath (Join-Path $latestDir "windows.json") -Force
Copy-Item $macManifestPath (Join-Path $latestDir "macos.json") -Force
Copy-Item $supportWindowsManifestPath (Join-Path $latestDir "support-windows.json") -Force
} finally {
  Remove-Item $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
}

if (($verifiedReadyToStamp -or $preBumpVerified) -and (Test-Path $releaseUtilsScript)) {
  [void](Invoke-NativeQuiet -FilePath "node" -Arguments @($releaseUtilsScript, "write-verify-stamp", $Root))
}

$promotedTo = ""
$runtimeRoot = ""
if ($DistributionTarget) {
  $sourceDistribution = [IO.Path]::GetFullPath($distribution)
  $targetDistribution = [IO.Path]::GetFullPath($DistributionTarget)
  $runtimeRoot = Split-Path (Split-Path $targetDistribution -Parent) -Parent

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
if ($DistributionTarget -and $runtimeRoot) {
  $nasPublisher = Join-Path $Root "scripts\nas-bootstrap\publish-to-nas.ps1"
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
if ($pushedOriginMain) { Write-Host "Git push:     origin/main updated before promote" }
if ($promotedTo) { Write-Host "Promoted to:  $promotedTo" }
if ($nasBootstrapSynced) { Write-Host "NAS bootstrap: KKSM2 / KKS updated" }

if ($SyncPeers) {
  $peerSyncMjs = Join-Path $PSScriptRoot "sync-cluster-repos.mjs"
  $peerSyncPs1 = Join-Path $PSScriptRoot "sync-cluster-repos.ps1"
  Write-Host "Syncing registered dev repos across SSH Mesh peers (parallel, timeout=${PeerSyncTimeoutSeconds}s)..."
  $prevSyncEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    if (Test-Path $peerSyncMjs) {
      & node $peerSyncMjs --timeout $PeerSyncTimeoutSeconds
    } elseif (Test-Path $peerSyncPs1) {
      & $peerSyncPs1 -ConnectTimeoutSeconds $PeerSyncTimeoutSeconds
    }
  } finally {
    $ErrorActionPreference = $prevSyncEap
  }
}

if (Test-Path $releaseUtilsScript) {
  $driftRes = Invoke-NativeQuiet -FilePath "node" -Arguments @($releaseUtilsScript, "mini-drift", "--root", $Root)
  if ($driftRes.Output) {
    Write-Host ""
    Write-Host $driftRes.Output
  }
}

if ($DeployMini) {
  $miniSshLabel = $MiniSshHost
  $miniSshPort = 22
  Write-Host ""
  Write-Host "Checking non-interactive Docker access on $miniSshLabel ($MiniRemoteDir)..."
  $escapedMiniDir = $MiniRemoteDir.Replace("'", "'\''")
  $probeCmd = @(
    "if [ ! -f '$escapedMiniDir/docker-compose.yml' ]; then echo 'MISSING_COMPOSE'; exit 42; fi"
    "if /usr/local/bin/docker info >/dev/null 2>&1; then echo 'DOCKER_MODE=synology-direct'"
    "elif sudo -n /usr/local/bin/docker info >/dev/null 2>&1; then echo 'DOCKER_MODE=synology-sudo'"
    "elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo 'DOCKER_MODE=path-direct'"
    "elif command -v docker >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then echo 'DOCKER_MODE=path-sudo'"
    "else echo 'DOCKER_UNAVAILABLE'; exit 43; fi"
  ) -join "`n"
  $sshBaseOpts = @("-o", "BatchMode=yes", "-o", "ConnectTimeout=5")
  $probeRes = Invoke-NativeQuiet -FilePath "ssh" -Arguments ($sshBaseOpts + @("--", $MiniSshHost, $probeCmd))
  if ($probeRes.ExitCode -eq 255) {
    $resolvedMini = Resolve-MiniSshTargetFromCluster -TargetId $MiniSshHost -RuntimeRoot $runtimeRoot -ReleaseUtilsScript $releaseUtilsScript
    if ($null -ne $resolvedMini) {
      $MiniSshHost = $resolvedMini.Target
      $miniSshPort = [int]$resolvedMini.Port
      if ($miniSshPort -ne 22) {
        $sshBaseOpts = @("-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-p", [string]$miniSshPort)
      }
      Write-Host "Resolved SSH target '$miniSshLabel' via local cluster SSH registry (port $miniSshPort)."
      $probeRes = Invoke-NativeQuiet -FilePath "ssh" -Arguments ($sshBaseOpts + @("--", $MiniSshHost, $probeCmd))
    }
  }
  if ($probeRes.ExitCode -ne 0) {
    if ($probeRes.Output -match '(?m)^MISSING_COMPOSE\r?$') {
      throw "Cannot deploy Nomsod Mini on ${miniSshLabel}: missing $MiniRemoteDir/docker-compose.yml."
    }
    if ($probeRes.ExitCode -eq 255) {
      throw "Cannot reach SSH target '$miniSshLabel' (exit=255). Configure an SSH host alias, set NOMSOD_MINI_SSH_HOST, or register the target in Nomsod Hub SSH Targets."
    }
    if ($probeRes.Output -match '(?m)^DOCKER_UNAVAILABLE\r?$') {
      throw "Cannot deploy Nomsod Mini non-interactively on $miniSshLabel (neither direct docker nor passwordless 'sudo -n' docker succeeded). Check Docker daemon/sudoers or run compose interactively per deploy/nomsod-mini/README.md."
    }
    $probeDetail = if ($probeRes.Output) { $probeRes.Output } else { "exit=$($probeRes.ExitCode)" }
    throw "Cannot deploy Nomsod Mini non-interactively on $miniSshLabel ($probeDetail)."
  }
  $dockerMode = ""
  if ($probeRes.Output -match '(?m)^DOCKER_MODE=([a-z-]+)\r?$') {
    $dockerMode = $Matches[1]
  }
  $remoteDockerCmd = switch ($dockerMode) {
    "synology-direct" { "/usr/local/bin/docker" }
    "synology-sudo"   { "sudo -n /usr/local/bin/docker" }
    "path-direct"     { "docker" }
    "path-sudo"       { "sudo -n docker" }
    default           { "" }
  }
  if (-not $remoteDockerCmd) {
    throw "Cannot deploy Nomsod Mini on ${miniSshLabel}: unexpected Docker mode returned by remote probe."
  }
  Write-Host "Detected remote Docker mode on ${miniSshLabel}: $dockerMode"

  $headShaRes = Invoke-NativeQuiet -FilePath "git" -Arguments @("-C", $Root, "rev-parse", "--short=7", "HEAD")
  if ($headShaRes.ExitCode -ne 0 -or $headShaRes.Output -notmatch '^[0-9a-f]{7,40}$') {
    throw "Cannot resolve short git commit SHA for Nomsod Mini image tag."
  }
  $miniShortSha = $headShaRes.Output
  $miniImageTag = "nomsod-mini:${version}-${miniShortSha}"
  if ($miniImageTag -notmatch '^[a-z0-9._:/-]+$') {
    throw "Invalid Nomsod Mini image tag: '$miniImageTag'"
  }

  $miniArchivePaths = @(
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "tsconfig.build.json",
    "VERSION",
    "src",
    "scripts/mini",
    "scripts/windows/NomsodMiniControl.cs",
    "scripts/macos/NomsodMiniMenuBar.swift",
    "assets/nomsod-mini-icon.ico",
    "assets/nomsod-mini-icon.png",
    "assets/nomsod-mini-transparent.ico",
    "assets/nomsod-mini-transparent.png",
    "deploy/nomsod-mini/Dockerfile"
  )

  $miniStamp = [Guid]::NewGuid().ToString("N").Substring(0, 12)
  $miniLocalTar = Join-Path ([IO.Path]::GetTempPath()) "nomsod-mini-src-${miniStamp}.tar.gz"
  $miniRemoteStage = "/tmp/nomsod-mini-build-${miniStamp}"
  $miniRemoteTar = "${miniRemoteStage}/src.tar.gz"
  $remoteStageCreated = $false
  $remoteDeployInvoked = $false
  $deployRes = $null
  try {
    Write-Host "Packaging clean Nomsod Mini build context from HEAD ($miniShortSha)..."
    $archiveRes = Invoke-NativeQuiet -FilePath "git" -Arguments (@("-C", $Root, "archive", "--format=tar.gz", "-o", $miniLocalTar, "HEAD", "--") + $miniArchivePaths)
    if ($archiveRes.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $miniLocalTar)) {
      $archiveErr = if ($archiveRes.Output) { $archiveRes.Output } else { "exit=$($archiveRes.ExitCode)" }
      throw "Failed to create Nomsod Mini source archive: $archiveErr"
    }
    $miniTarSha = (Get-FileHash -LiteralPath $miniLocalTar -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($miniTarSha -notmatch '^[0-9a-f]{64}$') {
      throw "Failed to compute SHA-256 for Nomsod Mini source archive."
    }

    $mkdirRes = Invoke-NativeQuiet -FilePath "ssh" -Arguments ($sshBaseOpts + @("--", $MiniSshHost, "umask 077 && mkdir -p '$miniRemoteStage'"))
    if ($mkdirRes.ExitCode -ne 0) {
      $mkdirErr = if ($mkdirRes.Output) { $mkdirRes.Output } else { "exit=$($mkdirRes.ExitCode)" }
      throw "Failed to create remote staging directory on $miniSshLabel ($mkdirErr)."
    }
    $remoteStageCreated = $true

    $scpCmd = Get-Command "scp.exe" -ErrorAction SilentlyContinue
    $scpExe = if ($scpCmd) { $scpCmd.Source } else { "scp" }
    $scpBaseOpts = @("-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10")
    if ($miniSshPort -ne 22) {
      $scpBaseOpts += @("-P", [string]$miniSshPort)
    }
    $scpDest = "${MiniSshHost}:${miniRemoteTar}"
    Write-Host "Uploading Nomsod Mini source archive to $miniSshLabel (legacy SCP -O)..."
    $scpLegacyArgs = @("-O") + $scpBaseOpts + @("--", $miniLocalTar, $scpDest)
    $scpRes = Invoke-NativeQuiet -FilePath $scpExe -Arguments $scpLegacyArgs
    if ($scpRes.ExitCode -ne 0 -and $scpRes.Output -match 'unknown option -- O|invalid option -- O') {
      Write-Host "Local scp does not support -O; retrying with default SCP/SFTP mode..."
      $scpFallbackArgs = $scpBaseOpts + @("--", $miniLocalTar, $scpDest)
      $scpRes = Invoke-NativeQuiet -FilePath $scpExe -Arguments $scpFallbackArgs
    }
    if ($scpRes.ExitCode -ne 0) {
      $scpErr = if ($scpRes.Output) { $scpRes.Output } else { "exit=$($scpRes.ExitCode)" }
      throw "Failed to upload Nomsod Mini source archive to $miniSshLabel ($scpErr)."
    }

    # Build with inline POSIX sh (avoids executing files inside a noexec /tmp) and omit the BuildKit-only progress flag rejected by Synology Docker.
    $deployCmd = @(
      "set -eu"
      "STAGE='$miniRemoteStage'"
      "trap 'rm -rf `"`$STAGE`"' EXIT INT TERM"
      "TAR=`"`$STAGE/src.tar.gz`""
      "SRC=`"`$STAGE/src`""
      "EXPECTED='$miniTarSha'"
      "if command -v sha256sum >/dev/null 2>&1; then ACTUAL=`$(sha256sum `"`$TAR`" | awk '{print `$1}')"
      "elif command -v shasum >/dev/null 2>&1; then ACTUAL=`$(shasum -a 256 `"`$TAR`" | awk '{print `$1}')"
      "else echo 'MISSING_SHA256_TOOL' >&2; exit 44; fi"
      "if [ `"`$ACTUAL`" != `"`$EXPECTED`" ]; then echo 'ARCHIVE_SHA256_MISMATCH' >&2; exit 45; fi"
      "mkdir -p `"`$SRC`""
      "tar -xzf `"`$TAR`" -C `"`$SRC`""
      "PREV_ID=`$($remoteDockerCmd image inspect -f '{{.Id}}' nomsod-mini:local 2>/dev/null || true)"
      "if [ -n `"`$PREV_ID`" ]; then"
      "  PREV_SHORT=`$(printf '%s' `"`$PREV_ID`" | sed 's/^sha256://' | cut -c1-7)"
      "  if [ -n `"`$PREV_SHORT`" ]; then $remoteDockerCmd tag nomsod-mini:local `"nomsod-mini:rollback-`$PREV_SHORT`" >/dev/null 2>&1 || true; fi"
      "fi"
      "$remoteDockerCmd build -f `"`$SRC/deploy/nomsod-mini/Dockerfile`" -t '$miniImageTag' -t nomsod-mini:local `"`$SRC`""
      "cd '$escapedMiniDir'"
      "$remoteDockerCmd compose -f docker-compose.yml up -d --no-build --force-recreate --wait nomsod-mini"
    ) -join "`n"

    $sshDeployOpts = $sshBaseOpts + @("-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=20")
    Write-Host "Building $miniImageTag and recreating nomsod-mini on $miniSshLabel..."
    $remoteDeployInvoked = $true
    $deployRes = Invoke-NativeQuiet -FilePath "ssh" -Arguments ($sshDeployOpts + @("--", $MiniSshHost, $deployCmd))
    if ($deployRes.Output) { Write-Host $deployRes.Output }
    if ($deployRes.ExitCode -ne 0) {
      throw "Nomsod Mini compose deploy failed on $miniSshLabel (exit=$($deployRes.ExitCode))."
    }
    if (Test-Path $releaseUtilsScript) {
      $postDriftRes = Invoke-NativeQuiet -FilePath "node" -Arguments @($releaseUtilsScript, "mini-drift", "--root", $Root)
      if ($postDriftRes.Output) {
        Write-Host ""
        Write-Host $postDriftRes.Output
      }
    }
  } finally {
    if ($miniLocalTar -and (Test-Path -LiteralPath $miniLocalTar)) {
      Remove-Item -LiteralPath $miniLocalTar -Force -ErrorAction SilentlyContinue
    }
    if ($remoteStageCreated -and (-not $remoteDeployInvoked -or ($null -ne $deployRes -and $deployRes.ExitCode -eq 255))) {
      [void](Invoke-NativeQuiet -FilePath "ssh" -Arguments ($sshBaseOpts + @("--", $MiniSshHost, "rm -rf '$miniRemoteStage'")))
    }
  }
}

$queueLocalUpdater = $false
if ($promotedTo -and -not $NoWakePeers -and $runtimeRoot -and (Test-Path $releaseUtilsScript)) {
  $nudgeBodyB64 = ConvertTo-Utf8Base64 '{"reason":"release_published"}'
  $nudgeRes = Invoke-NativeQuiet -FilePath "node" -Arguments @(
    $releaseUtilsScript, "control-call",
    "--runtime-root", $runtimeRoot,
    "--method", "POST",
    "--path", "/cluster/update-nudge-peers",
    "--body-base64", $nudgeBodyB64,
    "--timeout", "4000"
  )
  $nudgeOk = $false
  $nudgeParsed = $null
  if ($nudgeRes.ExitCode -eq 0 -and $nudgeRes.Output) {
    try {
      $nudgeParsed = $nudgeRes.Output | ConvertFrom-Json
      if ($null -ne $nudgeParsed -and $nudgeParsed.ok -eq $true) {
        $nudgeOk = $true
      }
    } catch {}
  }
  if ($nudgeOk) {
    $peerResults = if ($nudgeParsed.PSObject.Properties['json'] -and $null -ne $nudgeParsed.json -and $nudgeParsed.json.PSObject.Properties['results'] -and $null -ne $nudgeParsed.json.results) {
      @($nudgeParsed.json.results)
    } else {
      @()
    }
    $failedPeers = @($peerResults | Where-Object { $null -ne $_ -and $_.ok -ne $true })
    if ($failedPeers.Count -gt 0) {
      $failedSummary = ($failedPeers | ForEach-Object {
        $label = if ($_.PSObject.Properties['peer'] -and $_.peer) { [string]$_.peer } elseif ($_.PSObject.Properties['url'] -and $_.url) { [string]$_.url } else { "peer" }
        $err = if ($_.PSObject.Properties['error'] -and $_.error) { [string]$_.error } elseif ($_.PSObject.Properties['status']) { "status=$($_.status)" } else { "failed" }
        "${label}:${err}"
      }) -join ", "
      Write-Warning ("Peer update nudge partially failed ({0}/{1} failed: {2})." -f $failedPeers.Count, $peerResults.Count, $failedSummary)
    } else {
      Write-Host "Peer update nudge dispatched."
    }
  } else {
    $detail = if ($nudgeRes.Output) { $nudgeRes.Output } else { "exit=$($nudgeRes.ExitCode)" }
    Write-Warning "Peer update nudge was not confirmed: $detail"
  }
  $queueLocalUpdater = $true
}

function Start-DeferredLocalUpdater {
  # Schedule local updater slightly after publish.ps1 exits so this shell finishes cleanly before restart.
  try {
    Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -ArgumentList @(
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "Start-Sleep -Seconds 3; schtasks.exe /Run /TN NomsodMCP-Updater 1>`$null 2>`$null"
    ) | Out-Null
    Write-Host "Local updater nudge queued (3s delay)."
  } catch {
    Write-Warning ("Could not queue local updater nudge: " + $_.Exception.Message)
  }
}

if ($WaitForNodes -and (Test-Path $convergenceScript)) {
  Write-Host ""
  if ($queueLocalUpdater) {
    Write-Host "Waiting up to ${WaitTimeoutSeconds}s for remote online cluster nodes to reach v$version before queuing local updater..."
  } else {
    Write-Host "Waiting up to ${WaitTimeoutSeconds}s for online cluster nodes to reach v$version..."
  }
  $prevWaitEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $waitArgs = @($convergenceScript, "--root", $Root, "--public-base", $base, "--expected-version", $version, "--wait", "--timeout", $WaitTimeoutSeconds)
    if ($runtimeRoot) {
      $waitArgs += @("--runtime-root", $runtimeRoot)
    }
    if ($queueLocalUpdater) {
      $waitArgs += "--skip-local"
    }
    & node @waitArgs
    if ($LASTEXITCODE -ne 0) {
      throw "Cluster nodes did not fully converge to v$version within ${WaitTimeoutSeconds}s."
    }
  } finally {
    $ErrorActionPreference = $prevWaitEap
  }
}

if ($queueLocalUpdater) {
  Start-DeferredLocalUpdater
}

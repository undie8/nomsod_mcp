param(
  [ValidateSet("Agent", "Supervisor", "Both")]
  [string]$Role = "Agent",
  [string]$InstallRoot = "",
  [string]$GatewayWs = "wss://mcp.nomsod.net/agent",
  [string]$PublicBaseUrl = "https://mcp.nomsod.net",
  [string]$PairingKey = "",
  [string]$OwnerKey = "",
  [string]$ClusterKey = "",
  [string]$ClusterId = "",
  [string]$DeviceName = "",
  [string]$EnrollmentToken = "",
  [string]$RecoveryBundleRoot = "",
  [string]$BootstrapPayloadFile = "",
  [switch]$PrepareOnly,
  [switch]$RecoveryMode,
  [switch]$NoElevate
)

$ErrorActionPreference = "Stop"

if ($BootstrapPayloadFile -and (Test-Path -LiteralPath $BootstrapPayloadFile)) {
  try {
    $payloadObj = [IO.File]::ReadAllText($BootstrapPayloadFile) | ConvertFrom-Json
    if (-not $PairingKey -and $payloadObj.PairingKey) { $PairingKey = [string]$payloadObj.PairingKey }
    if (-not $OwnerKey -and $payloadObj.OwnerKey) { $OwnerKey = [string]$payloadObj.OwnerKey }
    if (-not $ClusterKey -and $payloadObj.ClusterKey) { $ClusterKey = [string]$payloadObj.ClusterKey }
    if (-not $EnrollmentToken -and $payloadObj.EnrollmentToken) { $EnrollmentToken = [string]$payloadObj.EnrollmentToken }
  } finally {
    Remove-Item -LiteralPath $BootstrapPayloadFile -Force -ErrorAction SilentlyContinue
  }
}

if ($env:NOMSOD_PUBLIC_BASE_URL -and -not $PSBoundParameters.ContainsKey("PublicBaseUrl")) {
  $PublicBaseUrl = $env:NOMSOD_PUBLIC_BASE_URL
}

if (-not $ClusterId) {
  $ClusterId = if ($env:NOMSOD_CLUSTER_ID) { $env:NOMSOD_CLUSTER_ID.Trim() } else { "nomsod-main-v1" }
}
$ExpectedClusterId = $ClusterId

if (-not $PrepareOnly -and -not $NoElevate) {
  $currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $currentPrincipal = New-Object Security.Principal.WindowsPrincipal($currentIdentity)
  if (-not $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "Requesting Administrator privileges so Nomsod MCP installs all components (including UAC Secure Desktop & boot mode) in one step..."
    $targetScript = $PSCommandPath
    $tempElevatedScript = ""
    if (-not $targetScript -or -not (Test-Path $targetScript)) {
      $tempElevatedScript = Join-Path $env:TEMP ("nomsod-mcp-bootstrap-" + [guid]::NewGuid().ToString("N") + ".ps1")
      $bootstrapUrl = $PublicBaseUrl.TrimEnd("/") + "/install/windows.ps1"
      Invoke-WebRequest -UseBasicParsing -Headers @{ "User-Agent" = "Nomsod-MCP-Bootstrap"; "Cache-Control" = "no-cache" } -Uri $bootstrapUrl -OutFile $tempElevatedScript
      $targetScript = $tempElevatedScript
    }

    $forwardArgs = New-Object Collections.Generic.List[string]
    $forwardArgs.Add("-NoLogo")
    $forwardArgs.Add("-NoProfile")
    $forwardArgs.Add("-ExecutionPolicy")
    $forwardArgs.Add("Bypass")
    $forwardArgs.Add("-File")
    $forwardArgs.Add('"' + $targetScript + '"')

    $resolvedEnroll = if ($EnrollmentToken) { $EnrollmentToken } elseif ($env:NOMSOD_ENROLLMENT_TOKEN) { $env:NOMSOD_ENROLLMENT_TOKEN } else { "" }
    $resolvedRecovery = if ($RecoveryBundleRoot) { $RecoveryBundleRoot } elseif ($env:NOMSOD_RECOVERY_ROOT) { $env:NOMSOD_RECOVERY_ROOT } else { "" }
    $resolvedPairing = if ($PairingKey) { $PairingKey } elseif ($env:NOMSOD_PAIRING_TOKEN) { $env:NOMSOD_PAIRING_TOKEN } else { "" }
    $resolvedOwner = if ($OwnerKey) { $OwnerKey } elseif ($env:NOMSOD_OWNER_KEY) { $env:NOMSOD_OWNER_KEY } else { "" }
    $resolvedClusterKey = if ($ClusterKey) { $ClusterKey } elseif ($env:NOMSOD_CLUSTER_KEY) { $env:NOMSOD_CLUSTER_KEY } else { "" }

    $tempPayloadFile = ""
    if ($resolvedPairing -or $resolvedOwner -or $resolvedClusterKey -or $resolvedEnroll) {
      $tempPayloadFile = Join-Path $env:TEMP ("nomsod-mcp-secrets-" + [guid]::NewGuid().ToString("N") + ".json")
      $secretPayload = [ordered]@{
        PairingKey = $resolvedPairing
        OwnerKey = $resolvedOwner
        ClusterKey = $resolvedClusterKey
        EnrollmentToken = $resolvedEnroll
      } | ConvertTo-Json -Compress
      [IO.File]::WriteAllText($tempPayloadFile, $secretPayload, (New-Object Text.UTF8Encoding($false)))
      $userSid = $currentIdentity.User.Value
      & icacls.exe $tempPayloadFile /inheritance:r /grant:r "*${userSid}:(R,W,D)" "*S-1-5-32-544:(F)" "*S-1-5-18:(F)" 1>$null 2>$null
    }

    $kvPairs = [ordered]@{
      Role = $Role
      InstallRoot = $InstallRoot.TrimEnd('\')
      GatewayWs = $GatewayWs
      PublicBaseUrl = $PublicBaseUrl
      ClusterId = $ClusterId
      DeviceName = $DeviceName
      RecoveryBundleRoot = $resolvedRecovery.TrimEnd('\')
      BootstrapPayloadFile = $tempPayloadFile
    }
    foreach ($k in $kvPairs.Keys) {
      $v = [string]$kvPairs[$k]
      if ($v) {
        $escapedV = $v.Replace('"', '\"')
        $forwardArgs.Add("-$k")
        $forwardArgs.Add('"' + $escapedV + '"')
      }
    }
    if ($RecoveryMode) { $forwardArgs.Add("-RecoveryMode") }

    try {
      $proc = Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList ($forwardArgs -join " ") -PassThru -Wait
      $code = if ($proc) { $proc.ExitCode } else { 1 }
      if ($code -ne 0) {
        throw "Elevated Nomsod MCP installer exited with code $code."
      }
      return
    } catch {
      throw ("Administrator elevation was canceled or failed. Re-run as Administrator for full setup (or pass -NoElevate for limited user install). Details: " + $_.Exception.Message)
    } finally {
      if ($tempPayloadFile -and (Test-Path -LiteralPath $tempPayloadFile)) {
        Remove-Item -LiteralPath $tempPayloadFile -Force -ErrorAction SilentlyContinue
      }
      if ($tempElevatedScript -and (Test-Path $tempElevatedScript)) {
        Remove-Item -LiteralPath $tempElevatedScript -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

$GatewayWsList = $GatewayWs

if (-not $InstallRoot) {
  $InstallRoot = Join-Path $env:LOCALAPPDATA "Nomsod MCP"
 }

function Read-Secret([string]$Prompt) {
  $secure = Read-Host $Prompt -AsSecureString
  return ([pscredential]::new("nomsod", $secure)).GetNetworkCredential().Password
}

function Ensure-Cloudflared([string]$Root) {
  $candidates = @(
    (Get-Command cloudflared.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
    "$env:ProgramFiles\cloudflared\cloudflared.exe",
    "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe",
    "${env:ProgramFiles(x86)}\cloudflared.exe",
    (Join-Path $Root ".runtime\cloudflared\cloudflared.exe")
  ) | Where-Object { $_ -and (Test-Path $_) }

  if ($candidates.Count -gt 0) {
    return [IO.Path]::GetFullPath([string]$candidates[0])
  }

  if (-not [Environment]::Is64BitOperatingSystem) {
    throw "Automatic cloudflared provisioning currently requires 64-bit Windows."
  }

  $runtimeDir = Join-Path $Root ".runtime\cloudflared"
  $target = Join-Path $runtimeDir "cloudflared.exe"
  New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

  Write-Host "Downloading Cloudflare connector..."
  $release = Invoke-RestMethod -UseBasicParsing -Headers @{
    "User-Agent" = "Nomsod-MCP-Installer"
    "Accept" = "application/vnd.github+json"
  } -Uri "https://api.github.com/repos/cloudflare/cloudflared/releases/latest"

  $asset = $release.assets |
    Where-Object { $_.name -eq "cloudflared-windows-amd64.exe" } |
    Select-Object -First 1

  if (-not $asset -or -not $asset.browser_download_url -or -not $asset.digest) {
    throw "Cloudflare release metadata does not contain a verifiable Windows amd64 binary."
  }

  $expected = ([string]$asset.digest -replace '^sha256:', '').ToLowerInvariant()
  $tempExe = $target + ".download"
  Invoke-WebRequest -UseBasicParsing -Headers @{ "User-Agent" = "Nomsod-MCP-Installer" } `
    -Uri ([string]$asset.browser_download_url) -OutFile $tempExe

  $actual = (Get-FileHash -Algorithm SHA256 -Path $tempExe).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    Remove-Item $tempExe -Force -ErrorAction SilentlyContinue
    throw "cloudflared checksum mismatch. Expected $expected, got $actual"
  }

  Move-Item $tempExe $target -Force
  return $target
}

if (-not $EnrollmentToken -and $env:NOMSOD_ENROLLMENT_TOKEN) {
  $EnrollmentToken = $env:NOMSOD_ENROLLMENT_TOKEN
}
if (-not $RecoveryBundleRoot -and $env:NOMSOD_RECOVERY_ROOT) {
  $RecoveryBundleRoot = $env:NOMSOD_RECOVERY_ROOT
}

$EnrollmentBundle = $null
$GatewayPort = 34100
$PeerPort = 34104
$CloudflareTunnelId = ""
$CloudflareCredentialsBase64 = ""
$CloudflareHealthUrl = ""
$GoogleAuthClientId = ""
$GoogleAuthClientSecret = ""
$GoogleAuthOwnerEmails = ""
$RecoveryDistribution = ""

if ($RecoveryBundleRoot) {
  $RecoveryBundleRoot = [IO.Path]::GetFullPath($RecoveryBundleRoot)
  $recoveryFile = Join-Path $RecoveryBundleRoot "recovery.json"
  if (-not (Test-Path $recoveryFile)) {
    throw "Recovery kit is incomplete: recovery.json is missing."
  }

  $RecoveryBundle = [IO.File]::ReadAllText($recoveryFile) | ConvertFrom-Json
  if ([int]$RecoveryBundle.version -ne 1 -or [string]$RecoveryBundle.kind -ne "nomsod-single-cluster-recovery") {
    throw "Unsupported Nomsod MCP recovery kit format."
  }

  $recoveryClusterId = [string]$RecoveryBundle.clusterId
  if (-not $recoveryClusterId -or $recoveryClusterId -ne $ExpectedClusterId) {
    throw "Recovery cluster mismatch. Expected '$ExpectedClusterId', got '$recoveryClusterId'."
  }

  $PairingKey = [string]$RecoveryBundle.pairingToken
  $OwnerKey = [string]$RecoveryBundle.ownerKey
  $ClusterKey = [string]$RecoveryBundle.clusterKey
  if (-not $PairingKey -or -not $OwnerKey -or -not $ClusterKey) {
    throw "Recovery kit does not contain the existing cluster credentials."
  }

  $ClusterId = $recoveryClusterId
  $PublicBaseUrl = ([string]$RecoveryBundle.publicBaseUrl).TrimEnd("/")
  $GatewayPort = [int]$RecoveryBundle.gatewayPort
  $PeerPort = [int]$RecoveryBundle.peerPort
  if (-not $GatewayPort) { $GatewayPort = 34100 }
  if (-not $PeerPort) { $PeerPort = 34104 }

  if ($RecoveryBundle.cloudflare) {
    $CloudflareTunnelId = [string]$RecoveryBundle.cloudflare.tunnelId
    $CloudflareCredentialsBase64 = [string]$RecoveryBundle.cloudflare.credentialsBase64
    $CloudflareHealthUrl = [string]$RecoveryBundle.cloudflare.healthUrl
  }
  if (-not $CloudflareTunnelId -or -not $CloudflareCredentialsBase64) {
    throw "Recovery kit does not contain the public tunnel credential."
  }

  $RecoveryDistribution = Join-Path $RecoveryBundleRoot "distribution"
  if (-not (Test-Path $RecoveryDistribution)) {
    throw "Recovery kit is incomplete: distribution directory is missing."
  }

  $RecoveryMode = $true
  Write-Host "Recovery kit accepted. Restoring existing cluster $ClusterId without contacting an old Nomsod computer."
}

if (-not $EnrollmentToken -and -not $RecoveryMode) {
  throw "Nomsod MCP has one existing cluster. This installer cannot create a second cluster. Use Add new computer on any online Nomsod node. If every node was wiped, use the single-cluster recovery procedure."
}

if ($RecoveryMode) {
  if (-not $PairingKey -or -not $OwnerKey -or -not $ClusterKey) {
    throw "RecoveryMode requires the existing cluster pairing, owner and cluster keys. It never creates new cluster secrets."
  }
  $Role = "Both"
  $GatewayWs = "ws://127.0.0.1:$GatewayPort/agent"
  $publicGatewayWs = (($PublicBaseUrl.TrimEnd("/") -replace "^https://", "wss://") -replace "^http://", "ws://") + "/agent"
  $GatewayWsList = "$GatewayWs,$publicGatewayWs"
}

if ($EnrollmentToken) {
  Write-Host "Joining Nomsod MCP cluster..."
  $EnrollmentBundle = Invoke-RestMethod -UseBasicParsing -Headers @{
    "Authorization" = "Bearer $EnrollmentToken"
    "Cache-Control" = "no-store"
    "User-Agent" = "Nomsod-MCP-Bootstrap"
  } -Uri ($PublicBaseUrl.TrimEnd('/') + "/enroll/bootstrap?platform=windows")

  if (
    -not $EnrollmentBundle -or
    -not $EnrollmentBundle.pairingToken -or
    -not $EnrollmentBundle.ownerKey -or
    -not $EnrollmentBundle.clusterKey
  ) {
    throw "Enrollment response is incomplete."
  }

  $enrollmentClusterId = [string]$EnrollmentBundle.clusterId
  if (-not $enrollmentClusterId -or $enrollmentClusterId -ne $ExpectedClusterId) {
    throw "Enrollment cluster mismatch. Expected '$ExpectedClusterId', got '$enrollmentClusterId'."
  }

  $Role = "Both"
  $ClusterId = $enrollmentClusterId
  $PublicBaseUrl = [string]$EnrollmentBundle.publicBaseUrl
  $PairingKey = [string]$EnrollmentBundle.pairingToken
  $OwnerKey = [string]$EnrollmentBundle.ownerKey
  $ClusterKey = [string]$EnrollmentBundle.clusterKey
  if ($null -ne $EnrollmentBundle.gatewayPort -and ([int]$EnrollmentBundle.gatewayPort) -gt 0) {
    $GatewayPort = [int]$EnrollmentBundle.gatewayPort
  }
  if ($null -ne $EnrollmentBundle.peerPort -and ([int]$EnrollmentBundle.peerPort) -gt 0) {
    $PeerPort = [int]$EnrollmentBundle.peerPort
  }
  $GatewayWs = "ws://127.0.0.1:$GatewayPort/agent"
  $publicGatewayWs = (($PublicBaseUrl.TrimEnd("/") -replace "^https://", "wss://") -replace "^http://", "ws://") + "/agent"
  $GatewayWsList = "$GatewayWs,$publicGatewayWs"

  if ($EnrollmentBundle.cloudflare) {
    $CloudflareTunnelId = [string]$EnrollmentBundle.cloudflare.tunnelId
    $CloudflareCredentialsBase64 = [string]$EnrollmentBundle.cloudflare.credentialsBase64
    $CloudflareHealthUrl = [string]$EnrollmentBundle.cloudflare.healthUrl
  }

  if ($EnrollmentBundle.googleAuth) {
    $GoogleAuthClientId = [string]$EnrollmentBundle.googleAuth.clientId
    $GoogleAuthClientSecret = [string]$EnrollmentBundle.googleAuth.clientSecret
    $GoogleAuthOwnerEmails = [string]$EnrollmentBundle.googleAuth.ownerEmails
  }

  Write-Host "Enrollment accepted. Installing this computer as Gateway + Agent."
}

if ($Role -in @("Agent", "Both") -and -not $PairingKey) {
  if ($env:NOMSOD_PAIRING_TOKEN) {
    $PairingKey = $env:NOMSOD_PAIRING_TOKEN
  } else {
    $PairingKey = Read-Secret "Nomsod MCP pairing key"
  }
}

if ($Role -in @("Supervisor", "Both") -and -not $OwnerKey) {
  if ($env:NOMSOD_OWNER_KEY) {
    $OwnerKey = $env:NOMSOD_OWNER_KEY
  } else {
    $OwnerKey = Read-Secret "Nomsod MCP owner key"
  }
}

if (-not $ClusterKey -and $env:NOMSOD_CLUSTER_KEY) {
  $ClusterKey = $env:NOMSOD_CLUSTER_KEY
}

$manifestUrl = $PublicBaseUrl.TrimEnd('/') + "/releases/latest/windows.json"
$headers = @{
  "Cache-Control" = "no-cache"
  "Pragma" = "no-cache"
  "User-Agent" = "Nomsod-MCP-Bootstrap"
}

if ($RecoveryDistribution) {
  Write-Host "Reading Nomsod MCP release manifest from recovery kit..."
  $recoveryManifest = Join-Path $RecoveryDistribution "releases\latest\windows.json"
  if (-not (Test-Path $recoveryManifest)) { throw "Recovery kit is missing the Windows release manifest." }
  $manifest = [IO.File]::ReadAllText($recoveryManifest) | ConvertFrom-Json
} else {
  Write-Host "Fetching Nomsod MCP release manifest..."
  $manifest = Invoke-RestMethod -UseBasicParsing -Headers $headers -Uri ($manifestUrl + "?t=" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
}
if (-not $manifest.version -or -not $manifest.url -or -not $manifest.sha256) {
  throw "Invalid Nomsod MCP release manifest."
}

$temp = Join-Path $env:TEMP ("nomsod-mcp-install-" + [guid]::NewGuid().ToString("N"))
$archive = Join-Path $temp "release.zip"
$stage = Join-Path $temp "stage"
New-Item -ItemType Directory -Force -Path $stage | Out-Null

try {
  if ($RecoveryDistribution) {
    $artifactName = [IO.Path]::GetFileName(([Uri][string]$manifest.url).AbsolutePath)
    $recoveryArchive = Join-Path $RecoveryDistribution ("releases\" + [string]$manifest.version + "\" + $artifactName)
    if (-not (Test-Path $recoveryArchive)) { throw "Recovery kit is missing the Windows release archive." }
    Write-Host "Loading Nomsod MCP $($manifest.version) from recovery kit..."
    Copy-Item $recoveryArchive $archive -Force
  } else {
    Write-Host "Downloading Nomsod MCP $($manifest.version)..."
    Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri ([string]$manifest.url) -OutFile $archive
  }

  $actual = (Get-FileHash -Algorithm SHA256 -Path $archive).Hash.ToLowerInvariant()
  $expected = ([string]$manifest.sha256).ToLowerInvariant()
  if ($actual -ne $expected) {
    throw "Release checksum mismatch. Expected $expected, got $actual"
  }

  Expand-Archive -LiteralPath $archive -DestinationPath $stage -Force
  $releaseRoot = $stage
  if (-not (Test-Path (Join-Path $releaseRoot "VERSION"))) {
    $dirs = Get-ChildItem $stage -Directory
    if ($dirs.Count -eq 1 -and (Test-Path (Join-Path $dirs[0].FullName "VERSION"))) {
      $releaseRoot = $dirs[0].FullName
    } else {
      throw "Release package does not contain VERSION."
    }
  }

  New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null

  if ($RecoveryDistribution) {
    $localDistribution = Join-Path $InstallRoot "data\distribution"
    New-Item -ItemType Directory -Force -Path $localDistribution | Out-Null
    Copy-Item (Join-Path $RecoveryDistribution "*") $localDistribution -Recurse -Force
  }

  Get-ChildItem $releaseRoot -Force | ForEach-Object {
    $target = Join-Path $InstallRoot $_.Name
    if ($_.PSIsContainer) {
      if ($_.Name -in @("data", ".runtime", "build", "node_modules")) { return }
      Remove-Item $target -Recurse -Force -ErrorAction SilentlyContinue
      New-Item -ItemType Directory -Force -Path $target | Out-Null
      & robocopy.exe $_.FullName $target /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) {
        throw "Failed to copy directory $($_.Name) into $target (robocopy exit $LASTEXITCODE)."
      }
      $global:LASTEXITCODE = 0
    } else {
      if ($_.Name -eq ".env") { return }
      Copy-Item $_.FullName -Destination $target -Force
    }
  }

  $CloudflaredExe = ""
  $CloudflareCredentialsPath = ""

  if ($CloudflareTunnelId -and $CloudflareCredentialsBase64) {
    $CloudflaredExe = Ensure-Cloudflared $InstallRoot
    $cloudflareDir = Join-Path $InstallRoot "data\cloudflared"
    New-Item -ItemType Directory -Force -Path $cloudflareDir | Out-Null
    $CloudflareCredentialsPath = Join-Path $cloudflareDir ($CloudflareTunnelId + ".json")
    [IO.File]::WriteAllBytes(
      $CloudflareCredentialsPath,
      [Convert]::FromBase64String($CloudflareCredentialsBase64)
    )
  }

  $envFile = Join-Path $InstallRoot ".env"
  if (-not (Test-Path $envFile)) {
    $identity = Join-Path $InstallRoot "data\device.json"
    $logDir = Join-Path $InstallRoot "data\logs"
    $lines = New-Object Collections.Generic.List[string]
    $lines.Add("NOMSOD_CLUSTER_ID=$ClusterId")

    if ($Role -in @("Supervisor", "Both")) {
      $lines.Add("NOMSOD_GATEWAY_HOST=127.0.0.1")
      $lines.Add("NOMSOD_GATEWAY_PORT=$GatewayPort")
      $lines.Add("NOMSOD_PUBLIC_BASE_URL=$PublicBaseUrl")
      $lines.Add("NOMSOD_OWNER_KEY=$OwnerKey")
      if ($ClusterKey) { $lines.Add("NOMSOD_CLUSTER_KEY=$ClusterKey") }
      if ($GoogleAuthClientId -and $GoogleAuthClientSecret -and $GoogleAuthOwnerEmails) {
        $lines.Add("NOMSOD_GOOGLE_AUTH_CLIENT_ID=$GoogleAuthClientId")
        $lines.Add("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET=$GoogleAuthClientSecret")
        $lines.Add("NOMSOD_OWNER_EMAILS=$GoogleAuthOwnerEmails")
      }
      $lines.Add("NOMSOD_RUNTIME_PORT_A=$($GatewayPort + 1)")
      $lines.Add("NOMSOD_CONTROL_PORT=$($GatewayPort + 2)")
      $lines.Add("NOMSOD_RUNTIME_PORT_B=$($GatewayPort + 3)")
      $lines.Add("NOMSOD_PEER_PORT=$PeerPort")
      $resolvedName = if ($DeviceName) { $DeviceName } else { $env:COMPUTERNAME }
      $lines.Add("NOMSOD_NODE_NAME=$resolvedName")
    }

    if ($Role -in @("Agent", "Both")) {
      $lines.Add("NOMSOD_GATEWAY_WS=$GatewayWs")
      $lines.Add("NOMSOD_GATEWAY_WS_LIST=$GatewayWsList")
      $lines.Add("NOMSOD_PAIRING_TOKEN=$PairingKey")
      $lines.Add("NOMSOD_IDENTITY_PATH=$identity")
      if ($DeviceName) { $lines.Add("NOMSOD_DEVICE_NAME=$DeviceName") }
      $lines.Add("NOMSOD_AGENT_WORKER_PORT_A=34120")
      $lines.Add("NOMSOD_AGENT_WORKER_PORT_B=34121")
      $lines.Add("NOMSOD_AGENT_GUARDIAN_HEALTH_PORT=34122")
      $lines.Add("NOMSOD_AGENT_DRAIN_TIMEOUT_MS=300000")
      $lines.Add("NOMSOD_HEARTBEAT_MS=5000")
      $lines.Add("NOMSOD_STALE_MS=45000")
      $lines.Add("NOMSOD_DNS_SERVERS=1.1.1.1,8.8.8.8")
      $lines.Add("NOMSOD_PEER_PORT=$PeerPort")
    }

    if ($PairingKey -and $Role -eq "Supervisor") {
      $lines.Add("NOMSOD_PAIRING_TOKEN=$PairingKey")
    }

    if ($CloudflaredExe -and $CloudflareCredentialsPath) {
      $lines.Add("NOMSOD_CLOUDFLARED_EXE=$CloudflaredExe")
      $lines.Add("NOMSOD_TUNNEL_ID=$CloudflareTunnelId")
      $lines.Add("NOMSOD_TUNNEL_CREDENTIALS=$CloudflareCredentialsPath")
      $lines.Add("NOMSOD_TUNNEL_ORIGIN=http://127.0.0.1:$GatewayPort")
      $lines.Add("NOMSOD_TUNNEL_HEALTH_URL=$CloudflareHealthUrl")
      $lines.Add("NOMSOD_CLOUDFLARED_METRICS_PORT=34106")
    }

    $lines.Add("NOMSOD_LOG_DIR=$logDir")
    New-Item -ItemType Directory -Force -Path (Split-Path $identity -Parent) | Out-Null
    [IO.File]::WriteAllLines($envFile, $lines, (New-Object Text.UTF8Encoding($false)))
  }

  if ($PrepareOnly) {
    Write-Host ""
    Write-Host "Nomsod MCP enrollment prepared without installing services."
    Write-Host "Location: $InstallRoot"
    return
  }

  if ($Role -in @("Supervisor", "Both") -and -not $RecoveryDistribution) {
    $syncScript = Join-Path $InstallRoot "scripts\windows\sync-distribution.ps1"
    if (Test-Path $syncScript) {
      try {
        Write-Host "Synchronizing release mirror..."
        & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $syncScript -Root $InstallRoot -PublicBaseUrl $PublicBaseUrl
        if ($LASTEXITCODE -ne 0) { throw "distribution sync exited with code $LASTEXITCODE" }
      } catch {
        Write-Warning ("Initial distribution mirror sync failed; federation remains available: " + $_.Exception.Message)
      }
    }
  }

  Write-Host "Installing Nomsod MCP $Role..."
  & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallRoot "scripts\windows\install.ps1") -Mode $Role
  if ($LASTEXITCODE -ne 0) { throw "Nomsod MCP service installation failed." }

  Write-Host ""
  Write-Host "Nomsod MCP $($manifest.version) installed."
  Write-Host "Location: $InstallRoot"
  Write-Host "MCP: $($PublicBaseUrl.TrimEnd('/'))/mcp"
  if ($EnrollmentToken) {
    Write-Host "Enrollment: complete"
  }
  if ($RecoveryDistribution) {
    Write-Host "Recovery: existing cluster restored"
  }
} finally {
  Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
}

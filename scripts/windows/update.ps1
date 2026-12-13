param(
  [string]$Root = "",
  [string]$ManifestUrl = "https://mcp.nomsod.net/releases/latest/windows.json",
  [switch]$Force,
  [switch]$SkipCuaDriver,
  [switch]$SkipSshMesh
)

$ErrorActionPreference = "Stop"

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

$mutex = $null
try {
  $mutex = New-Object Threading.Mutex($false, "Global\NomsodMcpUpdater")
} catch {
  if ($_.Exception -is [System.UnauthorizedAccessException] -or $_.Exception.InnerException -is [System.UnauthorizedAccessException]) {
    $mutex = New-Object Threading.Mutex($false, "Local\NomsodMcpUpdater")
  } else {
    throw
  }
}
$hasLock = $false
$updaterLockFile = Join-Path $Root "data\updater.lock"
$wroteLockFile = $false
$backupRoot = $null
$backedUpDirs = @()
$backedUpFiles = @()

function Write-UpdaterLog {
  param(
    [string]$Message,
    [switch]$Incident
  )
  try {
    $logDir = Join-Path $Root "data\logs"
    [IO.Directory]::CreateDirectory($logDir) | Out-Null
    $logFile = Join-Path $logDir "updater.log"
    if ((Test-Path $logFile) -and (Get-Item $logFile).Length -ge 2097152) {
      $rotated = "$logFile.1"
      Remove-Item $rotated -Force -ErrorAction SilentlyContinue
      Move-Item -Path $logFile -Destination $rotated -Force -ErrorAction SilentlyContinue
    }
    $utf8NoBom = New-Object Text.UTF8Encoding($false)
    $line = "[{0}] {1}{2}" -f ([DateTime]::UtcNow.ToString("o")), $Message, [Environment]::NewLine
    [IO.File]::AppendAllText($logFile, $line, $utf8NoBom)
    if ($Incident) {
      $incFile = Join-Path $logDir "incidents.log"
      $incLine = "[{0}] [updater] {1}{2}" -f ([DateTime]::UtcNow.ToString("o")), $Message, [Environment]::NewLine
      [IO.File]::AppendAllText($incFile, $incLine, $utf8NoBom)
    }
  } catch {}
}

try {
  try {
    $hasLock = $mutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    $hasLock = $true
  }
  if (-not $hasLock) { exit 0 }

  $lockDir = Split-Path -Parent $updaterLockFile
  if (-not (Test-Path $lockDir)) { [IO.Directory]::CreateDirectory($lockDir) | Out-Null }

  $lockPayload = @{ pid = $PID; startedAtUtc = [DateTime]::UtcNow.ToString("o") } | ConvertTo-Json -Compress
  $lockBytes = (New-Object Text.UTF8Encoding($false)).GetBytes($lockPayload)

  for ($lockAttempt = 0; $lockAttempt -lt 2; $lockAttempt++) {
    try {
      $lockStream = [IO.File]::Open(
        $updaterLockFile,
        [IO.FileMode]::CreateNew,
        [IO.FileAccess]::Write,
        [IO.FileShare]::None
      )
      try {
        $lockStream.Write($lockBytes, 0, $lockBytes.Length)
        $lockStream.Flush()
      } finally {
        $lockStream.Dispose()
      }
      $wroteLockFile = $true
      break
    } catch [System.IO.IOException] {
      if ($lockAttempt -ge 1) {
        Write-UpdaterLog "INFO another updater instance acquired updater.lock concurrently; exiting."
        exit 0
      }
      $lockIsLive = $false
      $lockPid = 0
      try {
        $existingLock = ([IO.File]::ReadAllText($updaterLockFile)).Trim() | ConvertFrom-Json
        $lockPid = if ($null -ne $existingLock -and $existingLock.PSObject.Properties['pid']) { [int]$existingLock.pid } else { 0 }
        if ($lockPid -gt 0 -and $lockPid -ne $PID) {
          $liveProc = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
          if ($null -ne $liveProc) {
            try {
              if (-not $liveProc.HasExited) {
                $lockIsLive = $true
              }
            } catch {
              # Cross-session or higher-privilege process (e.g. SYSTEM) — treat as live
              $lockIsLive = $true
            }
          }
        }
      } catch {
        # Stale or unreadable lock file; reclaim below
      }
      if ($lockIsLive) {
        Write-UpdaterLog ("INFO another updater instance is active (pid={0}); exiting." -f $lockPid)
        exit 0
      }
      try {
        Remove-Item $updaterLockFile -Force -ErrorAction Stop
      } catch {
        Write-UpdaterLog "INFO updater.lock could not be reclaimed; exiting."
        exit 0
      }
    }
  }

  $versionFile = Join-Path $Root "VERSION"
  $hadVersionFile = Test-Path $versionFile
  $current = if ($hadVersionFile) { ([IO.File]::ReadAllText($versionFile)).Trim() } else { "0.0.0" }
  $updateStarted = $false
  $updateCommitted = $false

  $distributionBase = $ManifestUrl -replace '/releases/latest/windows\.json(?:\?.*)?$', ''
  if (-not $distributionBase) { $distributionBase = "https://mcp.nomsod.net" }

  function Sync-DistributionBestEffort {
    $syncScript = Join-Path $Root "scripts\windows\sync-distribution.ps1"
    if (-not (Test-Path $syncScript)) { return }

    try {
      & powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $syncScript -Root $Root -PublicBaseUrl $distributionBase 1>$null
      if ($LASTEXITCODE -ne 0) {
        throw "distribution sync exited with code $LASTEXITCODE"
      }
    } catch {
      Write-UpdaterLog ("WARN distribution sync failed: {0}" -f $_.Exception.Message) -Incident
    }
  }

  if (-not $ManifestUrl -or -not $ManifestUrl.StartsWith("https://", [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing non-HTTPS ManifestUrl: $ManifestUrl"
  }

  $headers = @{
    "Cache-Control" = "no-cache"
    "Pragma" = "no-cache"
    "User-Agent" = "Nomsod-MCP-Updater/$current"
  }
  $manifestResponse = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Headers $headers -Uri ($ManifestUrl + "?t=" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
  $manifestRaw = $manifestResponse.Content
  $manifest = $manifestRaw | ConvertFrom-Json

  $signingScript = Join-Path $Root "scripts\release\release-signing.mjs"
  $signingPublicKey = Join-Path $Root "scripts\release\release-public.pem"
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  $nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { Join-Path $Root ".runtime\node\node.exe" }
  if (-not (Test-Path $signingScript) -or -not (Test-Path $signingPublicKey) -or -not $nodeExe -or -not (Test-Path $nodeExe)) {
    throw "Refusing unverified manifest: Ed25519 verifier, public key, or node runtime is missing."
  }
  $manifestVerifyTmp = Join-Path $Root ("data\manifest-verify-" + [guid]::NewGuid().ToString("N") + ".json")
  try {
    [IO.File]::WriteAllText($manifestVerifyTmp, $manifestRaw, (New-Object Text.UTF8Encoding($false)))
    & $nodeExe $signingScript verify --manifest $manifestVerifyTmp --public $signingPublicKey 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "Manifest Ed25519 signature verification failed (exit=$LASTEXITCODE)."
    }
  } finally {
    Remove-Item $manifestVerifyTmp -Force -ErrorAction SilentlyContinue
  }

  if (-not $manifest.version -or -not $manifest.url -or -not $manifest.sha256) {
    throw "Invalid Nomsod MCP update manifest."
  }

  if (([string]$manifest.version) -notmatch '^\d+\.\d+\.\d+$') {
    throw "Invalid manifest version: $($manifest.version)"
  }
  if (([string]$manifest.sha256) -notmatch '^[0-9a-fA-F]{64}$') {
    throw "Invalid manifest sha256."
  }
  try {
    $expectedManifestOrigin = [uri]$ManifestUrl
    $parsedManifestUri = [uri]$manifest.url
  } catch {
    throw "Invalid manifest release url: $($manifest.url)"
  }
  if (
    $parsedManifestUri.Scheme -ne 'https' -or
    -not $parsedManifestUri.Host.Equals($expectedManifestOrigin.Host, [StringComparison]::OrdinalIgnoreCase) -or
    $parsedManifestUri.Port -ne $expectedManifestOrigin.Port -or
    -not $parsedManifestUri.AbsolutePath.StartsWith("/releases/$($manifest.version)/", [StringComparison]::Ordinal)
  ) {
    throw "Invalid manifest release url (origin mismatch or invalid path): $($manifest.url)"
  }

  try {
    $currentVersion = [version]$current
    $latestVersion = [version]([string]$manifest.version)
  } catch {
    throw "Invalid semantic version in updater. current=$current latest=$($manifest.version)"
  }

  Sync-DistributionBestEffort

  $roleFile = Join-Path $Root "data\install-role.txt"
  $role = if (Test-Path $roleFile) { ([IO.File]::ReadAllText($roleFile)).Trim() } else { "Agent" }
  if ($role -notin @("Agent", "Supervisor", "Both")) { $role = "Agent" }

  $driftReasons = @()
  if (-not $Force -and $latestVersion -eq $currentVersion) {
    $driftScript = Join-Path $PSScriptRoot "install-drift.ps1"
    if (Test-Path $driftScript) {
      . $driftScript
      $driftReasons = @(Get-NomsodInstallDriftReasons -Root $Root -TargetVersion ([string]$manifest.version) -Role $role)
    }
  }

  $repairMarker = Join-Path $Root "data\update-repair-last.txt"
  if (-not $Force -and $latestVersion -le $currentVersion) {
    if ($driftReasons.Count -eq 0) {
      Remove-Item $repairMarker -Force -ErrorAction SilentlyContinue
      exit 0
    }
    $expectedKey = "{0}:{1}" -f $manifest.version, ($driftReasons -join ",")
    if (Test-Path $repairMarker) {
      try {
        $parts = ([IO.File]::ReadAllText($repairMarker)).Trim().Split("|", 2)
        if ($parts.Count -eq 2 -and $parts[1] -eq $expectedKey) {
          $lastAttempt = [DateTimeOffset]::Parse($parts[0], [Globalization.CultureInfo]::InvariantCulture)
          if (([DateTimeOffset]::UtcNow - $lastAttempt).TotalSeconds -lt 600) {
            exit 0
          }
        }
      } catch {}
    }
  }

  # A non-elevated run cannot re-register admin-owned scheduled tasks, so the
  # installer would fail after stopping the tray. Skip before touching anything
  # and log once per (version, blocked task set) instead of every minute.
  $blockedMarker = Join-Path $Root "data\update-blocked.txt"
  $taskAccessScript = Join-Path $PSScriptRoot "task-access.ps1"
  $blockers = @()
  if (Test-Path $taskAccessScript) {
    . $taskAccessScript
    # install.ps1 preserves pre-login SYSTEM tasks when running non-elevated, so
    # they must not deadlock auto-updates for user-owned tasks and code files.
    $blockers = @(Get-NomsodTaskWriteBlockers -PreservedSystemTasks @("NomsodMCP-Supervisor", "NomsodMCP-Watchdog"))
  }
  if ($blockers.Count -gt 0) {
    $signature = "{0}|{1}" -f $manifest.version, ($blockers -join ",")
    $previous = if (Test-Path $blockedMarker) { ([IO.File]::ReadAllText($blockedMarker)).Trim() } else { "" }
    if ($previous -ne $signature) {
      [IO.File]::WriteAllText($blockedMarker, $signature + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
      Write-UpdaterLog ("BLOCKED update {0} -> {1}: cannot re-register scheduled tasks {2} without elevation. Run scripts\windows\update.ps1 once from an elevated PowerShell." -f $current, $manifest.version, ($blockers -join ", ")) -Incident
    }
    exit 0
  }
  Remove-Item $blockedMarker -Force -ErrorAction SilentlyContinue

  if (-not $Force -and $latestVersion -eq $currentVersion -and $driftReasons.Count -gt 0) {
    $repairEntry = "{0}|{1}:{2}" -f [DateTime]::UtcNow.ToString("o"), $manifest.version, ($driftReasons -join ",")
    [IO.File]::WriteAllText($repairMarker, $repairEntry + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
    Write-UpdaterLog ("repairing drifted installation version={0} reasons={1}" -f $manifest.version, ($driftReasons -join ", "))
  } else {
    Write-UpdaterLog ("updating {0} -> {1}" -f $current, $manifest.version)
  }

  $updateRoot = Join-Path $Root "data\update-staging"
  $temp = Join-Path $updateRoot ([guid]::NewGuid().ToString("N"))
  $archive = Join-Path $temp "release.zip"
  $stage = Join-Path $temp "stage"
  New-Item -ItemType Directory -Force -Path $stage | Out-Null

  try {
    Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 300 -Headers $headers -Uri ([string]$manifest.url) -OutFile $archive
    $actual = (Get-FileHash -Algorithm SHA256 -Path $archive).Hash.ToLowerInvariant()
    $expected = ([string]$manifest.sha256).ToLowerInvariant()
    if ($actual -ne $expected) {
      throw "Release checksum mismatch. Expected $expected, got $actual"
    }

    $extractedWithTar = $false
    if (Get-Command tar.exe -ErrorAction SilentlyContinue) {
      $prevTarEap = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      try {
        & tar.exe -xf $archive -C $stage 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
          $extractedWithTar = $true
        } else {
          Write-UpdaterLog ("WARN tar.exe extract exited with code {0}; falling back to Expand-Archive." -f $LASTEXITCODE)
          Get-ChildItem -Path $stage -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        }
      } finally {
        $ErrorActionPreference = $prevTarEap
      }
    }
    if (-not $extractedWithTar) {
      Expand-Archive -LiteralPath $archive -DestinationPath $stage -Force
    }

    $releaseRoot = $stage
    if (-not (Test-Path (Join-Path $releaseRoot "VERSION"))) {
      $dirs = Get-ChildItem $stage -Directory
      if ($dirs.Count -eq 1 -and (Test-Path (Join-Path $dirs[0].FullName "VERSION"))) {
        $releaseRoot = $dirs[0].FullName
      } else {
        throw "Release package does not contain VERSION."
      }
    }

    $updateStarted = $true

    function Wait-NomsodActiveJobsDrain {
      param([int]$MaxWaitSeconds = 60)

      if ($Force) { return }
      $healthPort = "3232"
      $envPath = Join-Path $Root ".env"
      if (Test-Path $envPath) {
        try {
          foreach ($line in [IO.File]::ReadAllLines($envPath)) {
            if ($line -match '^\s*NOMSOD_AGENT_GUARDIAN_HEALTH_PORT\s*=\s*"?(\d+)"?\s*$') {
              $healthPort = $Matches[1]
            }
          }
        } catch {}
      }
      $healthUrl = "http://127.0.0.1:${healthPort}/health"
      $deadline = [DateTime]::UtcNow.AddSeconds($MaxWaitSeconds)
      $loggedWait = $false
      while ([DateTime]::UtcNow -lt $deadline) {
        try {
          $info = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri $healthUrl -ErrorAction Stop
          $active = 0
          if ($null -ne $info -and $info.PSObject.Properties['activeJobs']) {
            $active = [int]$info.activeJobs
          }
          if ($active -le 0) {
            if ($loggedWait) {
              Write-UpdaterLog "active async jobs drained; proceeding with update"
            }
            return
          }
          if (-not $loggedWait) {
            Write-UpdaterLog ("waiting up to {0}s for {1} active async job(s) to drain before restarting services" -f $MaxWaitSeconds, $active)
            $loggedWait = $true
          }
        } catch {
          return
        }
        Start-Sleep -Seconds 2
      }
      if ($loggedWait) {
        Write-UpdaterLog ("active async job drain timed out after {0}s; proceeding with update" -f $MaxWaitSeconds)
      }
    }

    Wait-NomsodActiveJobsDrain -MaxWaitSeconds 60

    $controlTask = "NomsodMCP-Control"
    & schtasks.exe /End /TN $controlTask 1>$null 2>$null
    Get-Process -Name "Nomsod MCP Control" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

    $backupRoot = Join-Path $updateRoot ("backup-" + [guid]::NewGuid().ToString("N"))
    $backupFilesRoot = Join-Path $backupRoot "_files"
    $backedUpDirs = @()
    $backedUpFiles = @()
    $releaseEntries = @(Get-ChildItem $releaseRoot -Force)
    foreach ($entry in $releaseEntries) {
      $existingPath = Join-Path $Root $entry.Name
      if ($entry.PSIsContainer) {
        if ($entry.Name -in @("data", ".runtime", "build", "node_modules")) { continue }
        if (Test-Path $existingPath -PathType Container) {
          $backupDir = Join-Path $backupRoot $entry.Name
          New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
          & robocopy.exe $existingPath $backupDir /E /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
          if ($LASTEXITCODE -ge 8) {
            throw "Failed to back up directory $($entry.Name) before update (robocopy exit $LASTEXITCODE)."
          }
          $global:LASTEXITCODE = 0
          $backedUpDirs += $entry.Name
        }
      } else {
        if ($entry.Name -eq ".env") { continue }
        if (Test-Path $existingPath -PathType Leaf) {
          New-Item -ItemType Directory -Force -Path $backupFilesRoot | Out-Null
          Copy-Item -LiteralPath $existingPath -Destination (Join-Path $backupFilesRoot $entry.Name) -Force
          $backedUpFiles += $entry.Name
        }
      }
    }

    foreach ($entry in $releaseEntries) {
      $target = Join-Path $Root $entry.Name
      if ($entry.PSIsContainer) {
        if ($entry.Name -in @("data", ".runtime", "build", "node_modules")) { continue }
        New-Item -ItemType Directory -Force -Path $target | Out-Null
        & robocopy.exe $entry.FullName $target /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) {
          throw "Failed to copy directory $($entry.Name) into $target (robocopy exit $LASTEXITCODE)."
        }
        $global:LASTEXITCODE = 0
      } else {
        if ($entry.Name -eq ".env") { continue }
        Copy-Item -LiteralPath $entry.FullName -Destination $target -Force
      }
    }

    $roleFile = Join-Path $Root "data\install-role.txt"
    $role = if (Test-Path $roleFile) { ([IO.File]::ReadAllText($roleFile)).Trim() } else { "Agent" }
    if ($role -notin @("Agent", "Supervisor", "Both")) { $role = "Agent" }

    $oldUpdateFlag = $env:NOMSOD_UPDATE_IN_PROGRESS
    $env:NOMSOD_UPDATE_IN_PROGRESS = "1"
    try {
      $installArgs = @(
        "-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
        "-ExecutionPolicy", "Bypass",
        "-File", (Join-Path $Root "scripts\windows\install.ps1"),
        "-Mode", $role,
        "-NoStart"
      )
      if ($SkipCuaDriver) { $installArgs += "-SkipCuaDriver" }
      if ($SkipSshMesh) { $installArgs += "-SkipSshMesh" }
      & powershell.exe @installArgs
    } finally {
      if ($null -eq $oldUpdateFlag) {
        Remove-Item Env:NOMSOD_UPDATE_IN_PROGRESS -ErrorAction SilentlyContinue
      } else {
        $env:NOMSOD_UPDATE_IN_PROGRESS = $oldUpdateFlag
      }
    }
    if ($LASTEXITCODE -ne 0) {
      throw "Nomsod MCP installer failed after update."
    }

    function Restart-NomsodTask {
      param(
        [string]$TaskName,
        [switch]$AllowFailureWhenNonElevated
      )

      & schtasks.exe /End /TN $TaskName 1>$null 2>$null

      $deadline = [DateTime]::UtcNow.AddSeconds(20)
      while ([DateTime]::UtcNow -lt $deadline) {
        $taskObj = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($null -ne $taskObj) {
          if ([string]$taskObj.State -ne "Running") { break }
        } else {
          $query = (& schtasks.exe /Query /TN $TaskName /V /FO LIST 2>$null | Out-String)
          if ($query -notmatch '(?m)^Status:\s+Running\s*$') { break }
        }
        Start-Sleep -Milliseconds 250
      }

      & schtasks.exe /Run /TN $TaskName 1>$null 2>$null
      if ($LASTEXITCODE -ne 0) {
        $isElevated = if (Get-Command Test-CurrentTokenElevated -ErrorAction SilentlyContinue) { Test-CurrentTokenElevated } else { $false }
        if ($AllowFailureWhenNonElevated -and -not $isElevated) {
          Write-UpdaterLog ("WARN could not restart elevated task {0} from non-elevated updater (exit={1}); leaving existing service running." -f $TaskName, $LASTEXITCODE)
          return $false
        }
        throw "Failed to restart scheduled task $TaskName after update."
      }
      return $true
    }

    function Get-NomsodGatewayBaseUrl {
      $gwHost = "127.0.0.1"
      $gwPort = "3219"
      $envPath = Join-Path $Root ".env"
      if (Test-Path $envPath) {
        try {
          foreach ($line in [IO.File]::ReadAllLines($envPath)) {
            if ($line -match '^\s*NOMSOD_GATEWAY_HOST\s*=\s*"?([^"\s#]+)"?\s*$') {
              $h = $Matches[1].Trim()
              if ($h -and $h -notin @("0.0.0.0", "::", "[::]")) { $gwHost = $h }
            } elseif ($line -match '^\s*NOMSOD_GATEWAY_PORT\s*=\s*"?(\d+)"?\s*$') {
              $gwPort = $Matches[1]
            }
          }
        } catch {}
      }
      return "http://${gwHost}:${gwPort}"
    }

    function Wait-NomsodSupervisorHealth {
      param([int]$TimeoutSeconds = 15)

      $gwHost = "127.0.0.1"
      $gwPort = "3219"
      $envPath = Join-Path $Root ".env"
      if (Test-Path $envPath) {
        try {
          foreach ($line in [IO.File]::ReadAllLines($envPath)) {
            if ($line -match '^\s*NOMSOD_GATEWAY_HOST\s*=\s*"?([^"\s#]+)"?\s*$') {
              $h = $Matches[1].Trim()
              if ($h -and $h -notin @("0.0.0.0", "::", "[::]")) { $gwHost = $h }
            } elseif ($line -match '^\s*NOMSOD_GATEWAY_PORT\s*=\s*"?(\d+)"?\s*$') {
              $gwPort = $Matches[1]
            }
          }
        } catch {}
      }

      $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
      $healthUrl = "http://${gwHost}:${gwPort}/health"
      while ([DateTime]::UtcNow -lt $deadline) {
        try {
          $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri $healthUrl -ErrorAction Stop
          if ($resp.StatusCode -eq 200) { return $true }
        } catch {}
        Start-Sleep -Milliseconds 350
      }
      return $false
    }

    function Invoke-NomsodPreRestartDrain {
      $cfTask = Get-ScheduledTask -TaskName "NomsodMCP-Cloudflared" -ErrorAction SilentlyContinue
      if ($null -eq $cfTask -or [string]$cfTask.State -ne "Running") { return $false }

      $healthUrl = (Get-NomsodGatewayBaseUrl) + "/health"
      $health = $null
      try {
        $health = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri $healthUrl -ErrorAction Stop
      } catch {
        return $false
      }

      $readyPeers = 0
      if ($health -and $health.cluster -and $null -ne $health.cluster.readyTunnelPeers) {
        $readyPeers = [int]$health.cluster.readyTunnelPeers
      }
      if ($readyPeers -lt 1) { return $false }

      Write-UpdaterLog ("INFO draining local cloudflared before Supervisor restart (readyTunnelPeers={0})" -f $readyPeers)
      try { & schtasks.exe /End /TN "NomsodMCP-Cloudflared" 1>$null 2>$null } catch {}
      Start-Sleep -Milliseconds 1500

      $drainDeadline = [DateTime]::UtcNow.AddSeconds(15)
      while ([DateTime]::UtcNow -lt $drainDeadline) {
        try {
          $h = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri $healthUrl -ErrorAction Stop
          $inFlight = if ($h -and $h.runtime -and $null -ne $h.runtime.inFlight) { [int]$h.runtime.inFlight } else { 0 }
          if ($inFlight -le 0) { break }
        } catch {
          break
        }
        Start-Sleep -Milliseconds 300
      }
      return $true
    }

    function Wait-NomsodTunnelReady {
      param([int]$TimeoutSeconds = 20)
      $healthUrl = (Get-NomsodGatewayBaseUrl) + "/health"
      $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
      while ([DateTime]::UtcNow -lt $deadline) {
        try {
          $h = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri $healthUrl -ErrorAction Stop
          if ($null -ne $h -and $h.PSObject.Properties['tunnelReady'] -and $h.tunnelReady -eq $true) {
            return $true
          }
        } catch {}
        Start-Sleep -Milliseconds 500
      }
      return $false
    }

    function Invoke-NomsodControlApi {
      param(
        [string]$Method,
        [string]$UrlPath,
        [hashtable]$Body = $null
      )
      $utilsScript = Join-Path $Root "scripts\release\release-utils.mjs"
      if (-not $nodeExe -or -not (Test-Path $nodeExe) -or -not (Test-Path $utilsScript)) {
        return $null
      }
      $cliArgs = @($utilsScript, "control-call", "--runtime-root", $Root, "--method", $Method, "--path", $UrlPath, "--timeout", "4000")
      if ($null -ne $Body) {
        $jsonBody = $Body | ConvertTo-Json -Compress
        $bodyB64 = [Convert]::ToBase64String((New-Object Text.UTF8Encoding($false)).GetBytes($jsonBody))
        $cliArgs += @("--body-base64", $bodyB64)
      }
      $prevCtrlEap = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      try {
        $raw = (& $nodeExe @cliArgs 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
        return ($raw | ConvertFrom-Json)
      } catch {
        return $null
      } finally {
        $ErrorActionPreference = $prevCtrlEap
      }
    }

    function Unquote-NomsodDotEnvValue {
      param([string]$Raw)
      if ($null -eq $Raw) { return "" }
      $val = $Raw.Trim()
      if ($val.Length -eq 0 -or $val.StartsWith("#")) { return "" }
      if ($val.StartsWith('"')) {
        if ($val -match '^"([^"]*)"(?:\s*(?:#.*)?)?$') { return $Matches[1].Trim() }
        return $val.Trim('"').Trim()
      }
      if ($val.StartsWith("'")) {
        if ($val -match "^'([^']*)'(?:\s*(?:#.*)?)?$") { return $Matches[1].Trim() }
        return $val.Trim("'").Trim()
      }
      $val = $val -replace '\s+#.*$', ''
      return $val.Trim()
    }

    function Test-NomsodHasClusterPeers {
      try {
        $healthUrl = (Get-NomsodGatewayBaseUrl) + "/health"
        $h = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri $healthUrl -ErrorAction Stop
        if ($h -and $h.cluster) {
          if ($null -ne $h.cluster.readyTunnelPeers -and [int]$h.cluster.readyTunnelPeers -gt 0) { return $true }
          if ($null -ne $h.cluster.expectedPeers -and [int]$h.cluster.expectedPeers -gt 0) { return $true }
        }
      } catch {}
      $envPath = Join-Path $Root ".env"
      if (Test-Path $envPath) {
        try {
          $peerVars = @{}
          foreach ($line in [IO.File]::ReadAllLines($envPath)) {
            if ($line -match '^\s*(NOMSOD_PEER_URLS|NOMSOD_CLUSTER_PEERS|NOMSOD_PEERS)\s*=(.*)$') {
              $peerVars[$Matches[1]] = Unquote-NomsodDotEnvValue $Matches[2]
            }
          }
          foreach ($v in $peerVars.Values) {
            if ($v.Length -gt 0) { return $true }
          }
        } catch {}
      }
      return $false
    }

    function Get-NomsodFallbackStaggerSeconds {
      param([switch]$AssumePeers)
      $envPath = Join-Path $Root ".env"
      $nodeName = $env:COMPUTERNAME
      $envStagger = $null
      if (Test-Path $envPath) {
        try {
          foreach ($line in [IO.File]::ReadAllLines($envPath)) {
            if ($line -match '^\s*NOMSOD_UPDATE_STAGGER_SECONDS\s*=(.*)$') {
              $staggerVal = Unquote-NomsodDotEnvValue $Matches[1]
              if ($staggerVal -match '^\d+$') {
                $envStagger = [int]$staggerVal
              }
            } elseif ($line -match '^\s*NOMSOD_NODE_NAME\s*=(.*)$') {
              $parsedName = Unquote-NomsodDotEnvValue $Matches[1]
              if ($parsedName.Length -gt 0) {
                $nodeName = $parsedName
              }
            }
          }
        } catch {}
      }
      if ($null -ne $envStagger) {
        return $envStagger
      }
      if (-not $AssumePeers -and -not (Test-NomsodHasClusterPeers)) {
        return 0
      }
      if ($nodeName -and $nodeName -match '^[A-Ma-m]') {
        return 30
      }
      return 0
    }

    $script:hubUpdateLeaseHeld = $false
    function Acquire-NomsodHubUpdateLease {
      param(
        [string]$TargetVersion,
        [int]$MaxWaitSeconds = 195
      )
      if ($Force) { return $false }
      $deadline = [DateTime]::UtcNow.AddSeconds($MaxWaitSeconds)
      $loggedWait = $false
      while ([DateTime]::UtcNow -lt $deadline) {
        $resp = Invoke-NomsodControlApi -Method "POST" -UrlPath "/cluster/update-lease/acquire" -Body @{
          targetVersion = $TargetVersion
          ttlMs = 180000
        }
        $status = if ($null -ne $resp -and $null -ne $resp.status) { [int]$resp.status } else { 0 }
        if ($null -eq $resp -or $status -eq 0 -or $status -eq 404) {
          $stagger = Get-NomsodFallbackStaggerSeconds
          if ($stagger -gt 0) {
            Write-UpdaterLog ("INFO rolling update lease endpoint unavailable; waiting fallback stagger {0}s before Supervisor restart" -f $stagger)
            Start-Sleep -Seconds $stagger
          }
          return $false
        }
        if ($status -eq 200 -and $resp.json -and $resp.json.granted -eq $true) {
          $legacyPeers = if ($null -ne $resp.json.legacyPeers) { [int]$resp.json.legacyPeers } else { 0 }
          if ($legacyPeers -gt 0) {
            $stagger = Get-NomsodFallbackStaggerSeconds -AssumePeers
            if ($stagger -gt 0) {
              Write-UpdaterLog ("INFO acquired update lease with {0} legacy peer(s); applying {1}s stagger before restart" -f $legacyPeers, $stagger)
              Start-Sleep -Seconds $stagger
            }
          } elseif ($loggedWait) {
            Write-UpdaterLog "INFO acquired cluster rolling-update lease; proceeding with Supervisor restart"
          }
          return $true
        }
        if ($status -eq 409 -and $resp.json -and $resp.json.granted -eq $false) {
          $holderName = "peer"
          if ($resp.json.holder -and $resp.json.holder.nodeName) {
            $holderName = [string]$resp.json.holder.nodeName
          }
          if (-not $loggedWait) {
            Write-UpdaterLog ("INFO waiting up to {0}s for cluster update lease held by {1}" -f $MaxWaitSeconds, $holderName)
            $loggedWait = $true
          }
          Start-Sleep -Seconds 5
          continue
        }
        Write-UpdaterLog ("WARN unexpected cluster update lease response (status={0}); stopping poll before Supervisor restart" -f $status)
        $stagger = Get-NomsodFallbackStaggerSeconds
        if ($stagger -gt 0) {
          Write-UpdaterLog ("INFO applying fallback stagger {0}s after unexpected lease status" -f $stagger)
          Start-Sleep -Seconds $stagger
        }
        return $false
      }
      Write-UpdaterLog ("WARN timed out waiting {0}s for cluster update lease; proceeding with Supervisor restart" -f $MaxWaitSeconds)
      return $false
    }

    function Release-NomsodHubUpdateLease {
      param([int]$MaxAttempts = 5)
      if (-not $script:hubUpdateLeaseHeld) { return }
      $attempts = [Math]::Max(1, $MaxAttempts)
      $delaySeconds = 1
      $confirmed = $false
      for ($i = 1; $i -le $attempts; $i++) {
        $resp = Invoke-NomsodControlApi -Method "POST" -UrlPath "/cluster/update-lease/release" -Body @{}
        if ($null -ne $resp -and [int]$resp.status -eq 200 -and $resp.json -and $resp.json.ok -eq $true) {
          $cfgPeers = if ($resp.json.PSObject.Properties['configuredPeers'] -and $null -ne $resp.json.configuredPeers) { [int]$resp.json.configuredPeers } else { 0 }
          $notified = if ($resp.json.PSObject.Properties['peersNotified'] -and $null -ne $resp.json.peersNotified) { [int]$resp.json.peersNotified } else { 0 }
          $legacy = if ($resp.json.PSObject.Properties['legacyPeers'] -and $null -ne $resp.json.legacyPeers) { [int]$resp.json.legacyPeers } else { 0 }
          if ($cfgPeers -le 0 -or ($notified + $legacy) -ge $cfgPeers) {
            $confirmed = $true
            break
          }
        }
        if ($i -lt $attempts) {
          Start-Sleep -Seconds $delaySeconds
          $delaySeconds = [Math]::Min(4, $delaySeconds * 2)
        }
      }
      $script:hubUpdateLeaseHeld = $false
      if (-not $confirmed) {
        Write-UpdaterLog ("WARN could not confirm cluster update lease release after {0} attempt(s); lease will expire via TTL." -f $attempts)
      }
    }

    # Start Supervisor first and wait briefly for /health before restarting Agent
    # so Agent connects cleanly without an ECONNREFUSED storm.
    $tunnelDrainedForUpdate = $false
    if ($role -in @("Supervisor", "Both")) {
      $canRestartSupervisor = $true
      if (Get-Command Get-NomsodTaskWriteBlockers -ErrorAction SilentlyContinue) {
        $supBlockers = @(Get-NomsodTaskWriteBlockers -TaskNames @("NomsodMCP-Supervisor"))
        if ($supBlockers.Count -gt 0) { $canRestartSupervisor = $false }
      }
      if ($canRestartSupervisor) {
        $script:hubUpdateLeaseHeld = Acquire-NomsodHubUpdateLease -TargetVersion ([string]$manifest.version) -MaxWaitSeconds 195
        $tunnelDrainedForUpdate = Invoke-NomsodPreRestartDrain
        $restarted = Restart-NomsodTask "NomsodMCP-Supervisor" -AllowFailureWhenNonElevated
        if ($restarted) {
          Remove-Item (Join-Path $Root "data\runtime-state.json") -Force -ErrorAction SilentlyContinue
          if (-not (Wait-NomsodSupervisorHealth -TimeoutSeconds 20)) {
            Write-UpdaterLog "WARN Supervisor did not report healthy on /health within 20s after restart."
          }
        }
      } else {
        Write-UpdaterLog "INFO skipping restart of elevated NomsodMCP-Supervisor from non-elevated updater; existing service and runtime-state.json preserved."
      }
      # install.ps1 ran with -NoStart (or we drained cloudflared above); bring Cloudflared back once Supervisor is healthy.
      $cfTask = Get-ScheduledTask -TaskName "NomsodMCP-Cloudflared" -ErrorAction SilentlyContinue
      $restoredTunnel = $false
      if ($null -ne $cfTask -and ($tunnelDrainedForUpdate -or [string]$cfTask.State -ne "Running")) {
        try { & schtasks.exe /Run /TN "NomsodMCP-Cloudflared" 1>$null 2>$null; $restoredTunnel = $true } catch {}
        $tunnelDrainedForUpdate = $false
      }
      if ($restoredTunnel -and $script:hubUpdateLeaseHeld) {
        if (-not (Wait-NomsodTunnelReady -TimeoutSeconds 20)) {
          Write-UpdaterLog "WARN local tunnel did not report tunnelReady=true within 20s after restarting NomsodMCP-Cloudflared."
        }
      }
      Release-NomsodHubUpdateLease -MaxAttempts 5
    }
    if ($role -in @("Agent", "Both")) {
      Remove-Item (Join-Path $Root "data\agent-runtime-state.json") -Force -ErrorAction SilentlyContinue
      [void](Restart-NomsodTask "NomsodMCP-Agent")
    }
    try { & schtasks.exe /Run /TN "NomsodMCP-Control" 1>$null 2>$null } catch {}

    $installedVersion = if (Test-Path $versionFile) { ([IO.File]::ReadAllText($versionFile)).Trim() } else { "" }
    if ($installedVersion -ne [string]$manifest.version) {
      throw "Installed version mismatch. Expected $($manifest.version), got $installedVersion"
    }

    function Sync-NomsodDevRepo {
      $envPath = Join-Path $Root ".env"
      if (-not (Test-Path $envPath)) { return }
      $repoDir = ""
      try {
        foreach ($line in [IO.File]::ReadAllLines($envPath)) {
          if ($line -match '^\s*NOMSOD_DEV_REPO_DIR\s*=\s*(.+?)\s*$') {
            $repoDir = $Matches[1].Trim().Trim('"').Trim("'")
            break
          }
        }
      } catch { return }
      if (-not $repoDir -or -not (Test-Path (Join-Path $repoDir ".git"))) { return }
      if (-not (Get-Command git -ErrorAction SilentlyContinue)) { return }

      # Windows PowerShell 5.1 promotes informational git stderr (e.g. "From https://...")
      # into terminating ErrorRecords under $ErrorActionPreference = "Stop".
      $prevGitEap = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      try {
        $branch = (& git -C $repoDir rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
        if ($branch -ne "main") {
          Write-UpdaterLog ("INFO skipping dev repo sync ({0}): branch={1}" -f $repoDir, $branch)
          return
        }
        $dirty = (& git -C $repoDir status --porcelain 2>$null | Out-String).Trim()
        if ($dirty) {
          Write-UpdaterLog ("INFO skipping dev repo sync ({0}): working tree dirty" -f $repoDir)
          return
        }
        $beforeSha = (& git -C $repoDir rev-parse --short HEAD 2>$null | Out-String).Trim()
        & git -C $repoDir fetch --prune origin 1>$null 2>$null
        if ($LASTEXITCODE -ne 0) {
          Write-UpdaterLog ("WARN dev repo fetch failed ({0})" -f $repoDir)
          return
        }
        & git -C $repoDir pull --ff-only origin main 1>$null 2>$null
        if ($LASTEXITCODE -ne 0) {
          Write-UpdaterLog ("INFO skipping dev repo sync ({0}): cannot fast-forward" -f $repoDir)
          return
        }
        $afterSha = (& git -C $repoDir rev-parse --short HEAD 2>$null | Out-String).Trim()
        if ($afterSha -and $afterSha -ne $beforeSha) {
          Write-UpdaterLog ("INFO dev repo synced ({0}): {1} -> {2}" -f $repoDir, $beforeSha, $afterSha)
        }
      } catch {
        Write-UpdaterLog ("WARN dev repo sync error: {0}" -f $_.Exception.Message)
      } finally {
        $ErrorActionPreference = $prevGitEap
      }
    }

    $updateCommitted = $true
    Sync-NomsodDevRepo
    $remainingDrift = @()
    if ($driftReasons.Count -gt 0 -and (Get-Command Get-NomsodInstallDriftReasons -ErrorAction SilentlyContinue)) {
      $remainingDrift = @(Get-NomsodInstallDriftReasons -Root $Root -TargetVersion ([string]$manifest.version) -Role $role)
    }
    if ($remainingDrift.Count -eq 0) {
      Remove-Item $repairMarker -Force -ErrorAction SilentlyContinue
      Write-UpdaterLog ("update complete version={0}" -f $manifest.version)
    } else {
      Write-UpdaterLog ("update complete version={0} (unresolved drift kept under cooldown: {1})" -f $manifest.version, ($remainingDrift -join ", ")) -Incident
    }
  } finally {
    if ($tunnelDrainedForUpdate) {
      try { & schtasks.exe /Run /TN "NomsodMCP-Cloudflared" 1>$null 2>$null } catch {}
    }
    if (Get-Command Release-NomsodHubUpdateLease -ErrorAction SilentlyContinue) {
      try { Release-NomsodHubUpdateLease -MaxAttempts 2 } catch {}
    }
    Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
  }
} catch {
  if ($updateStarted -and -not $updateCommitted) {
    if ($backupRoot -and $backedUpDirs.Count -gt 0) {
      foreach ($dirName in $backedUpDirs) {
        try {
          $backupDir = Join-Path $backupRoot $dirName
          $targetDir = Join-Path $Root $dirName
          if (Test-Path $backupDir) {
            New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
            & robocopy.exe $backupDir $targetDir /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
            $global:LASTEXITCODE = 0
          }
        } catch {}
      }
    }
    if ($backupRoot -and $backedUpFiles.Count -gt 0) {
      $backupFilesRoot = Join-Path $backupRoot "_files"
      foreach ($fileName in $backedUpFiles) {
        try {
          $backupFile = Join-Path $backupFilesRoot $fileName
          $targetFile = Join-Path $Root $fileName
          if (Test-Path $backupFile -PathType Leaf) {
            Copy-Item -LiteralPath $backupFile -Destination $targetFile -Force
          }
        } catch {}
      }
    }
    try {
      if ($hadVersionFile) {
        [IO.File]::WriteAllText($versionFile, $current + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
      } else {
        Remove-Item $versionFile -Force -ErrorAction SilentlyContinue
      }
    } catch {}

    # The update stopped the tray before installing; bring it back so the
    # owner keeps the Control UI even when the update could not finish.
    try { & schtasks.exe /Run /TN "NomsodMCP-Control" 1>$null 2>$null } catch {}
  }

  Write-UpdaterLog ("ERROR {0}" -f $_.Exception.Message) -Incident
  throw
} finally {
  if ($backupRoot -and (Test-Path $backupRoot)) {
    try { Remove-Item $backupRoot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  }
  if ($wroteLockFile) {
    try { Remove-Item $updaterLockFile -Force -ErrorAction SilentlyContinue } catch {}
  }
  if ($hasLock) {
    try { $mutex.ReleaseMutex() } catch {}
  }
  if ($null -ne $mutex) {
    $mutex.Dispose()
  }
}

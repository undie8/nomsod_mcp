param(
  [Parameter(Mandatory = $true)]
  [string]$Root,
  [Parameter(Mandatory = $true)]
  [ValidateSet("Agent", "Supervisor", "Cloudflared")]
  [string]$Role
)

$ErrorActionPreference = "Continue"
$Root = [IO.Path]::GetFullPath($Root)
$dataDir = Join-Path $Root "data"
$logDir = Join-Path $dataDir "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir "boot-runner.log"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-BootLog([string]$msg) {
  try {
    $line = "[{0}] [{1}] {2}" -f [DateTime]::UtcNow.ToString("o"), $Role, $msg
    Add-Content -Encoding UTF8 -Path $logFile -Value $line -ErrorAction SilentlyContinue
  } catch {}
}

function Get-CurrentReleaseVersion {
  $verFile = Join-Path $Root "VERSION"
  if (Test-Path $verFile) {
    $v = ([IO.File]::ReadAllText($verFile, [Text.Encoding]::UTF8)).Trim()
    if ($v -match '^\d+\.\d+\.\d+$') { return $v }
  }
  return $null
}

function Resolve-RoleExecutable([string]$exeName) {
  $rolesRoot = Join-Path $Root ".runtime\roles"
  $ver = Get-CurrentReleaseVersion
  if ($ver) {
    $exact = Join-Path (Join-Path $rolesRoot $ver) $exeName
    if (Test-Path $exact) { return $exact }
  }
  if (Test-Path $rolesRoot) {
    $dirs = Get-ChildItem -LiteralPath $rolesRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' } |
      Sort-Object { [version]$_.Name } -Descending
    foreach ($d in $dirs) {
      $candidate = Join-Path $d.FullName $exeName
      if (Test-Path $candidate) { return $candidate }
    }
  }
  return $null
}

function Get-DotEnvMap {
  $map = @{}
  $envPath = Join-Path $Root ".env"
  if (Test-Path $envPath) {
    foreach ($line in [IO.File]::ReadAllLines($envPath, [Text.Encoding]::UTF8)) {
      if ($line -match '^\s*([^#=]+?)=(.*)$') {
        $map[$Matches[1].Trim()] = $Matches[2].Trim().Trim('"').Trim("'")
      }
    }
  }
  return $map
}

function Test-InteractiveUserLoggedIn {
  try {
    $explorers = @(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
    return ($explorers.Count -gt 0)
  } catch {
    return $false
  }
}

function Test-InteractiveRoleRunning([string]$processName) {
  try {
    $procs = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
    return ($procs.Count -gt 0)
  } catch {
    return $false
  }
}

function Test-AnyOtherRoleRunning([string]$processName, $managedChild) {
  try {
    $managedPid = if ($null -ne $managedChild) { [int]$managedChild.Id } else { -1 }
    $procs = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $managedPid })
    return ($procs.Count -gt 0)
  } catch {
    return $false
  }
}

function Invoke-AutoLogonScript([string]$action, [int]$rebootDelay = 3, [bool]$lockAfter = $false, [bool]$keepLockFlag = $false) {
  $script = Join-Path $Root "scripts\windows\autologon.ps1"
  if (-not (Test-Path $script)) {
    return [ordered]@{ ok = $false; error = "Missing autologon.ps1 at $script" }
  }
  $args = @(
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", $script,
    "-Action", $action,
    "-Root", $Root,
    "-Json"
  )
  if ($action -eq "arm_and_reboot") {
    $args += @("-RebootDelaySeconds", [string]$rebootDelay)
  }
  if ($lockAfter -and ($action -in @("arm", "arm_and_reboot"))) {
    $args += "-LockAfterLogon"
  }
  if ($keepLockFlag -and $action -eq "disarm") {
    $args += "-KeepLockFlag"
  }
  try {
    $raw = (& powershell.exe @args 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
      return [ordered]@{ ok = $false; error = $raw }
    }
    $lastLine = ($raw -split "\r?\n" | Where-Object { $_.Trim().StartsWith("{") } | Select-Object -Last 1)
    if ($lastLine) {
      return ($lastLine | ConvertFrom-Json)
    }
    return [ordered]@{ ok = $true; raw = $raw }
  } catch {
    return [ordered]@{ ok = $false; error = $_.Exception.Message }
  }
}

function Get-SystemBootId {
  try {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    if ($os -and $os.LastBootUpTime) {
      return ([DateTime]$os.LastBootUpTime).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    }
  } catch {}
  return ""
}

$scriptBootId = Get-SystemBootId

function Check-AutoDisarm([bool]$userLoggedIn) {
  $armedPath = Join-Path $dataDir "autologon-armed.json"
  if (-not (Test-Path $armedPath)) { return }
  try {
    $info = ([IO.File]::ReadAllText($armedPath, [Text.Encoding]::UTF8) | ConvertFrom-Json)
    $armedMs = if ($null -ne $info.armedAtUnixMs) { [int64]$info.armedAtUnixMs } else { 0 }
    $ageSec = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $armedMs) / 1000.0
    if ($userLoggedIn) {
      $armedBootId = if ($null -ne $info.armedBootId) { [string]$info.armedBootId } else { "" }
      $sameBoot = ($armedBootId -and $scriptBootId -and ($armedBootId -eq $scriptBootId))
      if ($sameBoot -and $ageSec -lt 90) {
        # Still in the pre-reboot interactive session counting down to restart; do not disarm before reboot.
        return
      }
      if (-not $armedBootId -and $ageSec -lt 15) {
        return
      }
      Write-BootLog "interactive session detected; auto-disarming one-shot auto-logon"
      $null = Invoke-AutoLogonScript -action "disarm" -keepLockFlag $true
    } elseif ($ageSec -gt 180) {
      Write-BootLog ("one-shot auto-logon failsafe timeout ({0:N0}s > 180s); auto-disarming" -f $ageSec)
      $null = Invoke-AutoLogonScript -action "disarm"
    }
  } catch {
    Write-BootLog ("auto-disarm check warning: " + $_.Exception.Message)
  }
}

function Get-BootBridgeKey {
  $keyPath = Join-Path $dataDir "boot-bridge.key"
  if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
    return $null
  }
  try {
    $key = ([IO.File]::ReadAllText($keyPath, [Text.Encoding]::UTF8)).Trim()
    if ($key -match '^[0-9a-fA-F]{64}$') {
      return $key.ToLowerInvariant()
    }
  } catch {}
  return $null
}

function Test-BridgeHmac([string]$Canonical, [string]$ProvidedHmac) {
  if ([string]::IsNullOrWhiteSpace($ProvidedHmac) -or ($ProvidedHmac -notmatch '^[0-9a-fA-F]{64}$')) {
    return $false
  }
  $key = Get-BootBridgeKey
  if (-not $key) {
    return $false
  }
  $hmacObj = New-Object System.Security.Cryptography.HMACSHA256 (,[Text.Encoding]::UTF8.GetBytes($key))
  try {
    $computedBytes = $hmacObj.ComputeHash([Text.Encoding]::UTF8.GetBytes($Canonical))
    $expectedHex = ([BitConverter]::ToString($computedBytes) -replace '-', '').ToLowerInvariant()
  } finally {
    $hmacObj.Dispose()
  }
  $providedLower = $ProvidedHmac.Trim().ToLowerInvariant()
  $a = [Text.Encoding]::ASCII.GetBytes($expectedHex)
  $b = [Text.Encoding]::ASCII.GetBytes($providedLower)
  if ($a.Length -ne $b.Length) {
    return $false
  }
  $diff = 0
  for ($i = 0; $i -lt $a.Length; $i++) {
    $diff = $diff -bor ($a[$i] -bxor $b[$i])
  }
  return ($diff -eq 0)
}

function Test-ValidCloudflaredExe([string]$ExePath) {
  if ([string]::IsNullOrWhiteSpace($ExePath)) { return $false }
  if ($ExePath -notmatch '^[A-Za-z]:[\\/]') { return $false }
  if (-not [IO.Path]::IsPathRooted($ExePath)) { return $false }
  if ([IO.Path]::GetFileName($ExePath) -ine "cloudflared.exe") { return $false }
  if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { return $false }
  return $true
}

function Process-AutoLogonBridgeRequest {
  $reqPath = Join-Path $dataDir "autologon-request.json"
  $resPath = Join-Path $dataDir "autologon-response.json"
  if (-not (Test-Path $reqPath)) { return }

  $raw = ""
  try {
    $raw = [IO.File]::ReadAllText($reqPath, [Text.Encoding]::UTF8)
  } catch {
    return
  } finally {
    Remove-Item -LiteralPath $reqPath -Force -ErrorAction SilentlyContinue
  }

  if (-not $raw.Trim()) { return }
  $nonce = ""
  try {
    $req = $raw | ConvertFrom-Json
    $nonce = [string]$req.nonce
    $reqAt = [int64]$req.requestedAtMs
    $nowUnixMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $ageMs = $nowUnixMs - $reqAt
    if ($ageMs -lt -60000 -or $ageMs -gt 30000) {
      throw "Stale auto-logon request expired (ageMs=$ageMs)."
    }
    if ($null -eq $req.PSObject.Properties['expiresAtMs'] -or $null -eq $req.expiresAtMs) {
      throw "Auto-logon request missing expiresAtMs."
    }
    $expiresAtMs = [int64]$req.expiresAtMs
    if ($nowUnixMs -gt $expiresAtMs) {
      throw "Auto-logon request past expiresAtMs."
    }
    $act = [string]$req.action
    if ($act -notin @("status", "arm", "arm_and_reboot", "disarm", "reconnect_console")) {
      throw "Unsupported bridged auto-logon action: $act"
    }
    $delay = if ($null -ne $req.rebootDelaySeconds) { [int]$req.rebootDelaySeconds } else { 3 }
    $lockAfter = ($req.lockAfterLogon -eq $true)
    $providedHmac = if ($null -ne $req.PSObject.Properties['hmac']) { [string]$req.hmac } else { "" }
    $lockStr = if ($lockAfter) { "true" } else { "false" }
    $canonical = "autologon-v1`n$nonce`n$act`n$reqAt`n$expiresAtMs`n$delay`n$lockStr"
    if (-not (Test-BridgeHmac -Canonical $canonical -ProvidedHmac $providedHmac)) {
      Write-BootLog "REJECTED unauthorized auto-logon bridge request (invalid HMAC)"
      throw "Unauthorized auto-logon bridge request (invalid HMAC)."
    }
    Write-BootLog "processing bridged auto-logon action=$act lockAfter=$lockAfter"
    $payload = Invoke-AutoLogonScript -action $act -rebootDelay $delay -lockAfter $lockAfter
    $envelope = [ordered]@{
      nonce = $nonce
      completedAt = [DateTime]::UtcNow.ToString("o")
      result = $payload
    }
    $tmp = "$resPath.$([guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($tmp, ($envelope | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $resPath -Force
  } catch {
    $envelope = [ordered]@{
      nonce = $nonce
      completedAt = [DateTime]::UtcNow.ToString("o")
      result = [ordered]@{ ok = $false; error = $_.Exception.Message }
    }
    try {
      $errTmp = "$resPath.$([guid]::NewGuid().ToString('N')).tmp"
      [IO.File]::WriteAllText($errTmp, ($envelope | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)
      Move-Item -LiteralPath $errTmp -Destination $resPath -Force
    } catch {}
  }
}

function Resolve-DesktopWinExecutable {
  $candidates = @(
    (Join-Path $Root "NomsodDesktopWin.exe"),
    (Join-Path $Root "build\windows\NomsodDesktopWin.exe")
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  $bgDir = Join-Path $Root "build\windows\background"
  if (Test-Path $bgDir) {
    $dirs = Get-ChildItem -LiteralPath $bgDir -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' } |
      Sort-Object { [version]$_.Name } -Descending
    foreach ($d in $dirs) {
      $candidate = Join-Path $d.FullName "NomsodDesktopWin.exe"
      if (Test-Path $candidate) { return $candidate }
    }
  }
  return $null
}

function Process-SecureDesktopBridgeRequest {
  $reqPath = Join-Path $dataDir "secure-desktop-request.json"
  $resPath = Join-Path $dataDir "secure-desktop-response.json"
  if (-not (Test-Path $reqPath)) { return }

  $raw = ""
  try {
    $raw = [IO.File]::ReadAllText($reqPath, [Text.Encoding]::UTF8)
  } catch {
    return
  } finally {
    Remove-Item -LiteralPath $reqPath -Force -ErrorAction SilentlyContinue
  }

  if (-not $raw.Trim()) { return }
  $nonce = ""
  $resultJsonPath = ""
  try {
    $req = $raw | ConvertFrom-Json
    $nonce = [string]$req.nonce
    if (-not $nonce -or $nonce.Length -gt 128) {
      throw "Invalid secure desktop bridge nonce."
    }
    $reqAt = [int64]$req.requestedAtMs
    $nowUnixMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $ageMs = $nowUnixMs - $reqAt
    if ($ageMs -lt -60000 -or $ageMs -gt 30000) {
      throw "Stale secure desktop request expired (ageMs=$ageMs)."
    }
    if ($null -eq $req.PSObject.Properties['expiresAtMs'] -or $null -eq $req.expiresAtMs) {
      throw "Secure desktop request missing expiresAtMs."
    }
    $expiresAtMs = [int64]$req.expiresAtMs
    if ($nowUnixMs -gt $expiresAtMs) {
      throw "Secure desktop request past expiresAtMs."
    }
    $cmd = ([string]$req.command).Trim().ToLowerInvariant()
    $allowedCmds = @("screenshot", "windows", "pos", "move", "click", "key", "type", "focus")
    if ($cmd -notin $allowedCmds) {
      throw "Unsupported secure desktop command: $cmd"
    }
    $reqArgs = @()
    if ($null -ne $req.args) {
      foreach ($a in @($req.args)) {
        $reqArgs += [string]$a
      }
    }
    if ($reqArgs.Count -gt 8) {
      throw "Too many secure desktop arguments."
    }
    $providedHmac = if ($null -ne $req.PSObject.Properties['hmac']) { [string]$req.hmac } else { "" }
    $argsB64 = (@($reqArgs) | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_)) }) -join ","
    $canonical = "secure-desktop-v1`n$nonce`n$cmd`n$reqAt`n$expiresAtMs`n$argsB64"
    if (-not (Test-BridgeHmac -Canonical $canonical -ProvidedHmac $providedHmac)) {
      Write-BootLog "REJECTED unauthorized secure desktop bridge request (invalid HMAC)"
      throw "Unauthorized secure desktop bridge request (invalid HMAC)."
    }
    $desktopExe = Resolve-DesktopWinExecutable
    if (-not $desktopExe) {
      throw "NomsodDesktopWin.exe not found under $Root."
    }

    $shotsDir = Join-Path $dataDir "secure-shots"
    New-Item -ItemType Directory -Force -Path $shotsDir | Out-Null
    try {
      $pruneCutoff = [DateTime]::UtcNow.AddMinutes(-5)
      Get-ChildItem -LiteralPath $shotsDir -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTimeUtc -lt $pruneCutoff } |
        Remove-Item -Force -ErrorAction SilentlyContinue
    } catch {}
    $safeNonce = ($nonce -replace '[^a-zA-Z0-9_-]', '')
    if (-not $safeNonce) { $safeNonce = [guid]::NewGuid().ToString("N") }
    $resultJsonPath = Join-Path $shotsDir ("res-" + $safeNonce + ".json")

    $execArgs = @("session-run", $resultJsonPath, $cmd)
    if ($cmd -eq "screenshot") {
      $screenMode = if ($reqArgs.Count -ge 1 -and $reqArgs[0] -eq "virtual") { "virtual" } else { "primary" }
      $format = if ($reqArgs.Count -ge 2 -and $reqArgs[1] -eq "jpeg") { "jpeg" } else { "png" }
      $maxEdge = if ($reqArgs.Count -ge 3) { $reqArgs[2] } else { "0" }
      $quality = if ($reqArgs.Count -ge 4) { $reqArgs[3] } else { "82" }
      $ext = if ($format -eq "jpeg") { ".jpg" } else { ".png" }
      $shotOutPath = Join-Path $shotsDir ("shot-" + $safeNonce + $ext)
      $execArgs += @($shotOutPath, $screenMode, $format, $maxEdge, $quality)
    } else {
      $execArgs += $reqArgs
    }

    Write-BootLog "processing secure desktop bridge cmd=$cmd"
    $stdout = (& $desktopExe @execArgs 2>&1 | Out-String).Trim()
    $lastLine = ($stdout -split "\r?\n" | Where-Object { $_.Trim().StartsWith("{") } | Select-Object -Last 1)
    $parsed = $null
    if ($lastLine) {
      $parsed = $lastLine | ConvertFrom-Json
    } elseif (Test-Path $resultJsonPath) {
      $parsed = ([IO.File]::ReadAllText($resultJsonPath, [Text.Encoding]::UTF8)).Trim() | ConvertFrom-Json
    }
    if ($null -eq $parsed) {
      throw ("NomsodDesktopWin session-run returned non-JSON output: " + $stdout)
    }

    $envelope = [ordered]@{
      nonce = $nonce
      completedAt = [DateTime]::UtcNow.ToString("o")
      result = $parsed
    }
    $tmp = "$resPath.$([guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($tmp, ($envelope | ConvertTo-Json -Depth 8) + "`n", $utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $resPath -Force
  } catch {
    $envelope = [ordered]@{
      nonce = $nonce
      completedAt = [DateTime]::UtcNow.ToString("o")
      result = [ordered]@{ ok = $false; error = $_.Exception.Message }
    }
    try {
      $tmp = "$resPath.$([guid]::NewGuid().ToString('N')).tmp"
      [IO.File]::WriteAllText($tmp, ($envelope | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)
      Move-Item -LiteralPath $tmp -Destination $resPath -Force
    } catch {}
  } finally {
    if ($resultJsonPath -and (Test-Path $resultJsonPath)) {
      Remove-Item -LiteralPath $resultJsonPath -Force -ErrorAction SilentlyContinue
    }
  }
}

function Stop-ManagedChild($proc) {
  if ($null -eq $proc) { return }
  try {
    if (-not $proc.HasExited) {
      Write-BootLog "stopping pre-login child pid=$($proc.Id) for interactive handoff"
      & taskkill.exe /PID $proc.Id /T /F 1>$null 2>$null
      $proc.WaitForExit(3000) | Out-Null
    }
  } catch {} finally {
    try { $proc.Dispose() } catch {}
  }
}

$mutexName = "Global\NomsodMcpBootRunner_$Role"
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$hasLock = $false
try {
  $hasLock = $mutex.WaitOne(0)
  if (-not $hasLock) { exit 0 }

  Write-BootLog "boot-runner started (session=$([System.Diagnostics.Process]::GetCurrentProcess().SessionId), root=$Root)"
  $child = $null
  $ownerMetaPath = Join-Path $dataDir "boot-owner.json"
  $lastLoggedStandby = $false
  $lastFullCheckMs = [int64]0
  $userLoggedIn = $false
  $userLoggedInSinceMs = [int64]0

  while ($true) {
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($Role -eq "Agent") {
      Process-AutoLogonBridgeRequest
      Process-SecureDesktopBridgeRequest
    }

    $needFullCheck = ($nowMs - $lastFullCheckMs) -ge 2000
    if (-not $needFullCheck -and $lastLoggedStandby -and $Role -eq "Agent") {
      Start-Sleep -Milliseconds 150
      continue
    }
    $lastFullCheckMs = $nowMs
    $userLoggedIn = Test-InteractiveUserLoggedIn

    if ($Role -eq "Agent") {
      Check-AutoDisarm -userLoggedIn $userLoggedIn
    }

    $shouldYield = $false
    if ($userLoggedIn) {
      if ($userLoggedInSinceMs -eq 0) { $userLoggedInSinceMs = $nowMs }
      $interactiveRoleRunning = $false
      switch ($Role) {
        "Agent"       { $interactiveRoleRunning = Test-InteractiveRoleRunning "Nomsod MCP Agent" }
        "Supervisor"  { $interactiveRoleRunning = Test-InteractiveRoleRunning "Nomsod MCP Supervisor" }
        "Cloudflared" { $interactiveRoleRunning = Test-InteractiveRoleRunning "cloudflared" }
      }
      # Yield immediately once the interactive role process is running, or after an 8s LogonTrigger grace period.
      $shouldYield = $interactiveRoleRunning -or (($nowMs - $userLoggedInSinceMs) -ge 8000)
    } else {
      $userLoggedInSinceMs = [int64]0
    }

    if (-not $shouldYield) {
      switch ($Role) {
        "Supervisor"  { if (Test-AnyOtherRoleRunning "Nomsod MCP Supervisor" $child) { $shouldYield = $true } }
        "Cloudflared" { if (Test-AnyOtherRoleRunning "cloudflared" $child) { $shouldYield = $true } }
      }
    }

    if ($shouldYield) {
      if ($null -ne $child) {
        Stop-ManagedChild $child
        $child = $null
      }
      if (-not $lastLoggedStandby) {
        Write-BootLog "interactive session active; standing by"
        $lastLoggedStandby = $true
      }
      if ($Role -eq "Agent") {
        Start-Sleep -Milliseconds 150
      } else {
        Start-Sleep -Seconds 2
      }
      continue
    }

    $lastLoggedStandby = $false

    if ($null -ne $child) {
      if ($child.HasExited) {
        Write-BootLog "pre-login child exited code=$($child.ExitCode); restarting after 3s"
        try { $child.Dispose() } catch {}
        $child = $null
        Start-Sleep -Seconds 3
      } else {
        Start-Sleep -Seconds 2
        continue
      }
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.WorkingDirectory = $Root
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables["NOMSOD_PRELOGIN_MODE"] = "1"

    $started = $false
    switch ($Role) {
      "Agent" {
        $exe = Resolve-RoleExecutable "Nomsod MCP Agent.exe"
        if (-not $exe) {
          Write-BootLog "WARN: Nomsod MCP Agent.exe not found under .runtime\roles"
          Start-Sleep -Seconds 10
          continue
        }
        $workerExe = Resolve-RoleExecutable "Nomsod MCP Worker.exe"
        if ($workerExe) { $psi.EnvironmentVariables["NOMSOD_WORKER_EXECUTABLE"] = $workerExe }
        $envMapForAgent = Get-DotEnvMap
        $resolvedIdentityPath = ""
        if ($envMapForAgent["NOMSOD_IDENTITY_PATH"]) {
          $resolvedIdentityPath = [string]$envMapForAgent["NOMSOD_IDENTITY_PATH"]
        } elseif (Test-Path (Join-Path $dataDir "device.json")) {
          $resolvedIdentityPath = Join-Path $dataDir "device.json"
        }
        if (Test-Path $ownerMetaPath) {
          try {
            $owner = ([IO.File]::ReadAllText($ownerMetaPath, [Text.Encoding]::UTF8) | ConvertFrom-Json)
            if ($owner.userProfile) {
              $psi.EnvironmentVariables["USERPROFILE"] = [string]$owner.userProfile
              $psi.EnvironmentVariables["HOME"] = [string]$owner.userProfile
            }
            if (-not $resolvedIdentityPath -and $owner.identityPath) {
              $resolvedIdentityPath = [string]$owner.identityPath
            }
            if ($owner.username) {
              $psi.EnvironmentVariables["NOMSOD_SSH_USER"] = [string]$owner.username
            }
          } catch {}
        }
        if ($resolvedIdentityPath) {
          $psi.EnvironmentVariables["NOMSOD_IDENTITY_PATH"] = $resolvedIdentityPath
        }
        $psi.FileName = $exe
        $psi.Arguments = '"dist\bootstrap\agent.js"'
        $started = $true
      }
      "Supervisor" {
        $exe = Resolve-RoleExecutable "Nomsod MCP Supervisor.exe"
        if (-not $exe) {
          Write-BootLog "WARN: Nomsod MCP Supervisor.exe not found under .runtime\roles"
          Start-Sleep -Seconds 10
          continue
        }
        $gwExe = Resolve-RoleExecutable "Nomsod MCP Gateway.exe"
        if ($gwExe) { $psi.EnvironmentVariables["NOMSOD_GATEWAY_EXECUTABLE"] = $gwExe }
        $psi.FileName = $exe
        $psi.Arguments = '"dist\bootstrap\supervisor.js"'
        $started = $true
      }
      "Cloudflared" {
        $envMap = Get-DotEnvMap
        $tunnelId = $envMap["NOMSOD_TUNNEL_ID"]
        $cfExe = if ($envMap["NOMSOD_CLOUDFLARED_EXE"]) { $envMap["NOMSOD_CLOUDFLARED_EXE"] } else { Join-Path $Root ".runtime\cloudflared\cloudflared.exe" }
        $credFile = if ($envMap["NOMSOD_TUNNEL_CREDENTIALS"]) { $envMap["NOMSOD_TUNNEL_CREDENTIALS"] } else { Join-Path $Root "data\cloudflared\$tunnelId.json" }
        if (-not (Test-ValidCloudflaredExe $cfExe)) {
          Write-BootLog "WARN: rejecting invalid NOMSOD_CLOUDFLARED_EXE path: $cfExe"
          Start-Sleep -Seconds 30
          continue
        }
        if (-not $tunnelId -or -not (Test-Path $credFile)) {
          Start-Sleep -Seconds 30
          continue
        }
        $gwPort = if ($envMap["NOMSOD_GATEWAY_PORT"]) { $envMap["NOMSOD_GATEWAY_PORT"] } else { "3219" }
        $originUrl = if ($envMap["NOMSOD_TUNNEL_ORIGIN"]) { $envMap["NOMSOD_TUNNEL_ORIGIN"] } else { "http://127.0.0.1:$gwPort" }
        $metricsPort = if ($envMap["NOMSOD_CLOUDFLARED_METRICS_PORT"]) { $envMap["NOMSOD_CLOUDFLARED_METRICS_PORT"] } else { "34106" }
        $psi.FileName = $cfExe
        $psi.Arguments = "tunnel --no-autoupdate --metrics 127.0.0.1:$metricsPort run --credentials-file `"$credFile`" --url `"$originUrl`" $tunnelId"
        $started = $true
      }
    }

    if ($started) {
      try {
        $child = [System.Diagnostics.Process]::Start($psi)
        Write-BootLog "launched pre-login $Role pid=$($child.Id) exe=$($psi.FileName)"
      } catch {
        Write-BootLog ("ERROR launching pre-login ${Role}: " + $_.Exception.Message)
        $child = $null
        Start-Sleep -Seconds 10
      }
    }
  }
} finally {
  if ($null -ne $child) {
    Stop-ManagedChild $child
    $child = $null
  }
  if ($hasLock) { try { $mutex.ReleaseMutex() } catch {} }
  $mutex.Dispose()
}

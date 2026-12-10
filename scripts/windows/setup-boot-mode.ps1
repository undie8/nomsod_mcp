param(
  [string]$Root = "",
  [ValidateSet("Auto", "Both", "Supervisor", "Agent")]
  [string]$Role = "Auto",
  [switch]$BootOnly,
  [switch]$ConfigureAutoLogon,
  [switch]$ClearAutoLogon,
  [switch]$Uninstall,
  [string]$Username = "",
  [string]$Domain = "",
  [string]$LocalUsername = "",
  [switch]$SkipVerify
)

$ErrorActionPreference = "Stop"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Please run setup-boot-mode.ps1 from an elevated PowerShell (Run as Administrator)."
}

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}
$Root = [IO.Path]::GetFullPath($Root)
$dataDir = Join-Path $Root "data"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$bootRunner = Join-Path $Root "scripts\windows\boot-runner.ps1"
$autoLogonScript = Join-Path $Root "scripts\windows\autologon.ps1"

if ($Uninstall) {
  foreach ($taskName in @("NomsodMCP-BootAgent", "NomsodMCP-BootSupervisor", "NomsodMCP-BootCloudflared")) {
    & schtasks.exe /End /TN $taskName 1>$null 2>$null
    & schtasks.exe /Delete /TN $taskName /F 1>$null 2>$null
  }
  if (Test-Path $autoLogonScript) {
    & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $autoLogonScript -Action clear -Root $Root | Out-Null
  }
  Remove-Item -LiteralPath (Join-Path $dataDir "boot-owner.json") -Force -ErrorAction SilentlyContinue
  Write-Host "Removed Nomsod MCP Windows boot-mode tasks and cleared stored auto-logon secret."
  exit 0
}

if ($ClearAutoLogon) {
  & powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $autoLogonScript -Action clear -Root $Root | Out-Host
  exit $LASTEXITCODE
}

if (-not (Test-Path $bootRunner)) {
  throw "Missing boot-runner.ps1 at $bootRunner"
}

if ($Role -eq "Auto") {
  $roleFile = Join-Path $dataDir "install-role.txt"
  if (Test-Path $roleFile) {
    $saved = ([IO.File]::ReadAllText($roleFile, [Text.Encoding]::UTF8)).Trim()
    if ($saved -in @("Both", "Supervisor", "Agent")) { $Role = $saved }
  }
  if ($Role -eq "Auto") { $Role = "Agent" }
}

$ownerUser = if ($LocalUsername.Trim()) { $LocalUsername.Trim() } else { $env:USERNAME }
$ownerProfile = $env:USERPROFILE
$ownerIdentity = Join-Path $ownerProfile ".nomsod-mcp\device.json"
$envPathForIdentity = Join-Path $Root ".env"
if (Test-Path $envPathForIdentity) {
  foreach ($line in [IO.File]::ReadAllLines($envPathForIdentity, [Text.Encoding]::UTF8)) {
    if ($line -match '^\s*NOMSOD_IDENTITY_PATH=(.+)$') {
      $val = $Matches[1].Trim().Trim('"').Trim("'")
      if ($val) { $ownerIdentity = $val; break }
    }
  }
}
if ($ownerIdentity -eq (Join-Path $ownerProfile ".nomsod-mcp\device.json")) {
  $dataIdentity = Join-Path $dataDir "device.json"
  if (Test-Path $dataIdentity) { $ownerIdentity = $dataIdentity }
}

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$ownerMeta = [ordered]@{
  username = $ownerUser
  userProfile = $ownerProfile
  identityPath = $ownerIdentity
  userSid = $identity.User.Value
  updatedAt = [DateTime]::UtcNow.ToString("o")
}
[IO.File]::WriteAllText((Join-Path $dataDir "boot-owner.json"), ($ownerMeta | ConvertTo-Json -Depth 4) + "`n", $utf8NoBom)

# Initialize per-install HMAC secret key for BootAgent file bridges with restricted ACLs
$bridgeKeyPath = Join-Path $dataDir "boot-bridge.key"
$needBridgeKey = $true
if (Test-Path -LiteralPath $bridgeKeyPath -PathType Leaf) {
  try {
    $existingKey = ([IO.File]::ReadAllText($bridgeKeyPath, [Text.Encoding]::UTF8)).Trim()
    if ($existingKey -match '^[0-9a-fA-F]{64}$') { $needBridgeKey = $false }
  } catch {}
}
if ($needBridgeKey) {
  $keyBytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($keyBytes)
  } finally {
    $rng.Dispose()
  }
  $keyHex = ([BitConverter]::ToString($keyBytes) -replace '-', '').ToLowerInvariant()
  [IO.File]::WriteAllText($bridgeKeyPath, $keyHex + "`n", $utf8NoBom)
}
try {
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $systemSid = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::LocalSystemSid, $null)
  $adminsSid = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid, $null)
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adminsSid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  if ($identity.User) {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($identity.User, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  }
  Set-Acl -LiteralPath $bridgeKeyPath -AclObject $acl
} catch {
  Write-Warning ("Could not restrict ACLs on boot-bridge.key: " + $_.Exception.Message)
}

function Register-BootTask([string]$TaskName, [string]$RunnerRole, [string]$Description) {
  $arg = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$bootRunner`" -Root `"$Root`" -Role $RunnerRole"
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg -WorkingDirectory $Root
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $trigger.Delay = "PT5S"
  $taskPrincipal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1)

  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $taskPrincipal `
    -Settings $settings `
    -Description $Description `
    -Force | Out-Null
  Write-Host "Registered boot task: $TaskName (SYSTEM, AtStartup -> $RunnerRole)"
}

function Test-SystemBootTaskExists([string]$TaskName) {
  try {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) { return $false }
    $uid = [string]$existing.Principal.UserId
    $isSystem = ($uid -in @("S-1-5-18", "SYSTEM", "NT AUTHORITY\SYSTEM")) -or ($uid -match '(^|\\)SYSTEM$')
    $hasBootTrigger = @($existing.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' }).Count -gt 0
    return ($isSystem -and $hasBootTrigger)
  } catch {
    return $false
  }
}

if ($Role -in @("Both", "Agent")) {
  Register-BootTask "NomsodMCP-BootAgent" "Agent" "Nomsod MCP pre-login headless Agent & on-demand auto-logon bridge (yields automatically on user logon)"
  Start-ScheduledTask -TaskName "NomsodMCP-BootAgent" -ErrorAction SilentlyContinue
}
if ($Role -in @("Both", "Supervisor")) {
  if (Test-SystemBootTaskExists "NomsodMCP-Supervisor") {
    & schtasks.exe /End /TN "NomsodMCP-BootSupervisor" 1>$null 2>$null
    & schtasks.exe /Delete /TN "NomsodMCP-BootSupervisor" /F 1>$null 2>$null
    Write-Host "NomsodMCP-Supervisor already runs at startup as SYSTEM; skipping redundant NomsodMCP-BootSupervisor."
  } else {
    Register-BootTask "NomsodMCP-BootSupervisor" "Supervisor" "Nomsod MCP pre-login Supervisor gateway (yields automatically on user logon)"
    Start-ScheduledTask -TaskName "NomsodMCP-BootSupervisor" -ErrorAction SilentlyContinue
  }

  $envPath = Join-Path $Root ".env"
  $hasTunnel = (Test-Path $envPath) -and (([IO.File]::ReadAllText($envPath, [Text.Encoding]::UTF8)) -match '(?m)^NOMSOD_TUNNEL_ID=\S+')
  if ($hasTunnel) {
    if (Test-SystemBootTaskExists "NomsodMCP-Cloudflared") {
      & schtasks.exe /End /TN "NomsodMCP-BootCloudflared" 1>$null 2>$null
      & schtasks.exe /Delete /TN "NomsodMCP-BootCloudflared" /F 1>$null 2>$null
      Write-Host "NomsodMCP-Cloudflared already runs at startup as SYSTEM; skipping redundant NomsodMCP-BootCloudflared."
    } else {
      Register-BootTask "NomsodMCP-BootCloudflared" "Cloudflared" "Nomsod MCP pre-login Cloudflare tunnel (yields automatically on user logon)"
      Start-ScheduledTask -TaskName "NomsodMCP-BootCloudflared" -ErrorAction SilentlyContinue
    }
  }
}

Write-Host ""
Write-Host "Pre-login boot mode is enabled (Mode=$Role)."
Write-Host "Future auto-updates will NOT overwrite these SYSTEM boot tasks; boot-runner.ps1 resolves VERSION dynamically."

$shouldConfigureAutoLogon = $ConfigureAutoLogon
if (-not $BootOnly -and -not $ConfigureAutoLogon) {
  $answer = Read-Host "`nConfigure encrypted LSA Secret for on-demand one-shot auto-logon via Nomsod MCP? [y/N]"
  if ($answer -match '^(?i)y(es)?$') { $shouldConfigureAutoLogon = $true }
}

if ($shouldConfigureAutoLogon) {
  $lu = Get-LocalUser -Name $ownerUser -ErrorAction SilentlyContinue
  $principalSource = if ($lu) { [string]$lu.PrincipalSource } else { "Unknown" }

  Write-Host ""
  Write-Host "=== On-Demand Auto-Logon Vault Setup ==="
  Write-Host "Local Windows account: $ownerUser (PrincipalSource: $principalSource)"
  Write-Host "Normal reboots and physical sign-ins will STILL require your password/PIN."
  Write-Host "Password is stored ONLY in Windows kernel LSA Secrets (never plaintext, never sent to cloud)."

  if ($principalSource -eq "MicrosoftAccount") {
    Write-Host "NOTE: This is a Microsoft Account. Enter your Microsoft Account EMAIL and ACCOUNT PASSWORD (not your Windows Hello PIN)."
    if (-not $Username) {
      $Username = (Read-Host "Microsoft Account email").Trim()
    }
    if (-not $PSBoundParameters.ContainsKey("Domain")) {
      $Domain = ""
    }
  } else {
    if (-not $Username) {
      $inputUser = (Read-Host "Windows username [$ownerUser]").Trim()
      $Username = if ($inputUser) { $inputUser } else { $ownerUser }
    }
    if (-not $PSBoundParameters.ContainsKey("Domain")) {
      $Domain = $env:COMPUTERNAME
    }
  }

  if (-not $Username) {
    throw "Username/email cannot be empty."
  }

  $secPwd = Read-Host "Account password (input hidden)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
  $plain = ""
  $envName = "NOMSOD_AUTOLOGON_TMP_" + [guid]::NewGuid().ToString("N")
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    if ([string]::IsNullOrEmpty($plain)) {
      throw "Password cannot be empty."
    }
    [Environment]::SetEnvironmentVariable($envName, $plain, "Process")
    $setArgs = @(
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", $autoLogonScript,
      "-Action", "set",
      "-Root", $Root,
      "-Username", $Username,
      "-LocalUsername", $ownerUser,
      "-PasswordEnvVar", $envName
    )
    if ($Domain) { $setArgs += @("-Domain", $Domain) }
    if ($SkipVerify) { $setArgs += "-SkipVerify" }
    $out = (& powershell.exe @setArgs | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to save LSA secret: $out"
    }
    $parsed = $out | ConvertFrom-Json
    Write-Host ""
    Write-Host "Saved encrypted LSA Secret for '$($parsed.username)'."
    Write-Host "Active AutoAdminLogon is currently: $($parsed.winlogonAutoAdminLogon) (normal login still requires password)."
    if ($parsed.credentialVerified -eq $true) {
      Write-Host "Credential check (LogonUserW): PASSED."
    } elseif ($parsed.credentialVerified -eq $false) {
      Write-Warning "Credential check (LogonUserW) returned Win32 error $($parsed.credentialVerifyWin32Error). If this is a Microsoft Account with cached Hello-only login, verify your account password carefully before relying on unattended reboot."
    }
  } finally {
    [Environment]::SetEnvironmentVariable($envName, $null, "Process")
    if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    $plain = $null
    if ($secPwd) { $secPwd.Dispose() }
  }
}

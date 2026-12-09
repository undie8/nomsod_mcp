param(
  [string]$Root = "",
  [int]$SshPort = 22
)

$ErrorActionPreference = "Stop"

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}

function Test-IsElevated {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Update-SshdConfigForUserAuthorizedKeys {
  param(
    [Parameter(Mandatory = $true)][string]$Content
  )

  $eol = if ($Content.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = $Content -split "\r?\n", -1
  $inAdminMatch = $false
  $changed = $false
  $result = New-Object System.Collections.Generic.List[string]

  foreach ($line in $lines) {
    $trimmed = $line.Trim()
    if ($trimmed -and -not $trimmed.StartsWith("#")) {
      if ($trimmed -match '^(?i)match\s+') {
        $inAdminMatch = ($trimmed -match '^(?i)match\s+group\s+administrators\b')
      } elseif ($inAdminMatch -and $trimmed -match '^(?i)authorizedkeysfile\s+(.+)$') {
        $value = $Matches[1].Trim()
        if ($value -notmatch '(?i)(?:^|\s)(?:~/|%h/)?\.ssh/authorized_keys(?:\s|$)') {
          $indent = if ($line -match '^(\s*)') { $Matches[1] } else { "       " }
          $result.Add("${indent}AuthorizedKeysFile .ssh/authorized_keys $value")
          $changed = $true
          continue
        }
      }
    }
    $result.Add($line)
  }

  return [pscustomobject]@{
    Changed = $changed
    Content = ($result -join $eol)
  }
}

# 1. Always ensure per-device SSH mesh keypair and strict ~/.ssh/authorized_keys ACL (no admin needed).
$sshDir = Join-Path $env:USERPROFILE ".ssh"
$isAdmin = Test-IsElevated
$account = if ($env:USERDOMAIN) { "$env:USERDOMAIN\$env:USERNAME" } else { $env:USERNAME }
if (-not (Test-Path $sshDir)) {
  New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
}
if ($isAdmin) {
  & icacls.exe $sshDir /grant "${account}:(OI)(CI)(F)" "NT AUTHORITY\SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 1>$null 2>$null
}

$keyPath = Join-Path $sshDir "nomsod_mesh_ed25519"
$pubPath = "$keyPath.pub"
$hasPriv = Test-Path $keyPath
$hasPub = Test-Path $pubPath
if (-not $hasPriv -or -not $hasPub) {
  $sshKeygen = Get-Command ssh-keygen.exe -ErrorAction SilentlyContinue
  if ($sshKeygen) {
    $comment = "nomsod-mesh:$env:COMPUTERNAME"
    if ($hasPriv -and -not $hasPub) {
      # Derive .pub from existing private key without risking an interactive overwrite prompt
      $derived = (& $sshKeygen.Source -y -f $keyPath 2>$null | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $derived) {
        [IO.File]::WriteAllText($pubPath, "$derived $comment`n", (New-Object Text.UTF8Encoding($false)))
        Write-Host "SSH Mesh: derived missing public key $pubPath"
      } else {
        Write-Warning "SSH Mesh: failed to derive public key from existing $keyPath (exit $LASTEXITCODE)"
      }
    } else {
      & $sshKeygen.Source -t ed25519 -N "" -C $comment -f $keyPath -q
      if ($LASTEXITCODE -eq 0) {
        Write-Host "SSH Mesh: generated keypair $keyPath"
      } else {
        Write-Warning "SSH Mesh: ssh-keygen exited with code $LASTEXITCODE"
      }
    }
  } else {
    Write-Warning "SSH Mesh: ssh-keygen.exe not found; Agent will retry when OpenSSH Client is available."
  }
}

$authKeysPath = Join-Path $sshDir "authorized_keys"
if (Test-Path $authKeysPath) {
  & icacls.exe $authKeysPath /inheritance:r /grant:r "${account}:(F)" "NT AUTHORITY\SYSTEM:(F)" "BUILTIN\Administrators:(F)" 1>$null 2>$null
}

# 2. Check OpenSSH Server & Option A sshd_config rule.
$sshdService = Get-Service -Name sshd -ErrorAction SilentlyContinue
$sshdConfigPath = Join-Path $env:ProgramData "ssh\sshd_config"
$needsConfigUpdate = $false
if (Test-Path $sshdConfigPath) {
  $rawConfig = [IO.File]::ReadAllText($sshdConfigPath, [Text.Encoding]::UTF8)
  $preview = Update-SshdConfigForUserAuthorizedKeys -Content $rawConfig
  $needsConfigUpdate = $preview.Changed
}

$isUserInAdminGroup = ((& whoami.exe /groups 2>$null | Out-String) -match 'S-1-5-32-544')

if (-not $isAdmin) {
  $pending = @()
  if (-not $sshdService) { $pending += "install OpenSSH.Server" }
  elseif ($sshdService.Status -ne "Running" -or $sshdService.StartType -ne "Automatic") { $pending += "start/enable sshd" }
  if ($isUserInAdminGroup -and $needsConfigUpdate) { $pending += "allow ~/.ssh/authorized_keys alongside administrators_authorized_keys" }

  if ($pending.Count -gt 0) {
    Write-Warning ("SSH Mesh: skipping elevated setup ({0}). Run once from an elevated PowerShell: powershell -ExecutionPolicy Bypass -File `"{1}`"" -f ($pending -join ", "), $PSCommandPath)
  } else {
    Write-Host "SSH Mesh: ready (sshd running, user authorized_keys enabled)."
  }
  exit 0
}

# Elevated setup (Option A: preserve existing administrators_authorized_keys AND allow ~/.ssh/authorized_keys).
if (-not $sshdService) {
  Write-Host "SSH Mesh: installing OpenSSH Server..."
  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
  $sshdService = Get-Service -Name sshd -ErrorAction SilentlyContinue
}

if (-not $sshdService) {
  Write-Warning "SSH Mesh: OpenSSH Server service (sshd) is still unavailable."
  exit 0
}

Set-Service -Name sshd -StartupType Automatic
if ($sshdService.Status -ne "Running") {
  Start-Service -Name sshd
}

$fwName = "NomsodMCP-OpenSSH-Server-In-TCP"
$existingFw = Get-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue
if (-not $existingFw) {
  $existingFw = Get-NetFirewallRule -Name $fwName -ErrorAction SilentlyContinue
}
if (-not $existingFw) {
  New-NetFirewallRule -Name $fwName -DisplayName "OpenSSH Server (Nomsod MCP SSH Mesh)" -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort $SshPort | Out-Null
  Write-Host "SSH Mesh: created inbound firewall rule for TCP port $SshPort."
}

if (Test-Path $sshdConfigPath) {
  $utf8NoBom = New-Object Text.UTF8Encoding($false)
  $rawConfig = [IO.File]::ReadAllText($sshdConfigPath, $utf8NoBom)
  $updated = Update-SshdConfigForUserAuthorizedKeys -Content $rawConfig
  if ($updated.Changed) {
    $backupPath = "$sshdConfigPath.nomsod-backup"
    if (-not (Test-Path $backupPath)) {
      Copy-Item -LiteralPath $sshdConfigPath -Destination $backupPath -Force
    }
    $rollbackPath = "$sshdConfigPath.nomsod-prev"
    Copy-Item -LiteralPath $sshdConfigPath -Destination $rollbackPath -Force
    [IO.File]::WriteAllText($sshdConfigPath, $updated.Content, $utf8NoBom)

    $sshdExe = Join-Path $env:WINDIR "System32\OpenSSH\sshd.exe"
    if (Test-Path $sshdExe) {
      & $sshdExe -t
      if ($LASTEXITCODE -ne 0) {
        Copy-Item -LiteralPath $rollbackPath -Destination $sshdConfigPath -Force
        Remove-Item -LiteralPath $rollbackPath -Force -ErrorAction SilentlyContinue
        throw "sshd -t validation failed; restored previous sshd_config."
      }
    }
    Remove-Item -LiteralPath $rollbackPath -Force -ErrorAction SilentlyContinue
    Restart-Service -Name sshd
    Write-Host "SSH Mesh: enabled ~/.ssh/authorized_keys alongside administrators_authorized_keys and restarted sshd."
  } else {
    Write-Host "SSH Mesh: sshd_config already allows ~/.ssh/authorized_keys."
  }
}

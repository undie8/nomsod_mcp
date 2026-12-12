# Decides whether the current token can re-register existing Nomsod scheduled tasks.
# The updater checks this before stopping the tray so a non-elevated run never
# tears down the Control UI for an install that is guaranteed to fail.

function Test-TaskSddlWritable {
  param(
    [string]$Sddl,
    [string[]]$Sids
  )

  if (-not $Sddl -or -not $Sids -or $Sids.Count -eq 0) { return $false }

  try {
    $descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($Sddl)
  } catch {
    return $false
  }

  # FILE_WRITE_DATA (0x2) | GENERIC_ALL (0x10000000) | GENERIC_WRITE (0x40000000).
  $writeMask = 0x2 -bor 0x10000000 -bor 0x40000000
  $allowed = $false

  if ($descriptor.DiscretionaryAcl) {
    foreach ($ace in $descriptor.DiscretionaryAcl) {
      if (-not ($ace -is [System.Security.AccessControl.CommonAce])) { continue }
      # InheritOnly (0x08) ACEs do not apply to the task itself. Integer math avoids PS 5.1 enum casts.
      if (([int]$ace.AceFlags -band 0x08) -ne 0) { continue }
      if ($Sids -notcontains $ace.SecurityIdentifier.Value) { continue }
      if (($ace.AccessMask -band $writeMask) -eq 0) { continue }

      if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied) { return $false }
      if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessAllowed) { $allowed = $true }
    }
  }

  return $allowed
}

function Test-CurrentTokenElevated {
  try {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Test-TaskPrincipalRequiresElevation {
  param(
    [string]$UserId,
    [int]$RunLevel = 0
  )

  if ($RunLevel -eq 1) { return $true }
  if (-not $UserId) { return $false }
  $normalized = $UserId.Trim().ToUpperInvariant()
  return $normalized -in @("SYSTEM", "NT AUTHORITY\SYSTEM", "S-1-5-18")
}

function Get-CurrentTokenSids {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $sids = New-Object Collections.Generic.List[string]
  $sids.Add($identity.User.Value)
  foreach ($group in $identity.Groups) {
    try { $sids.Add($group.Value) } catch {}
  }
  return ,$sids.ToArray()
}

# Returns the names of existing tasks the current token cannot overwrite.
# Returns nothing when access is fine or cannot be determined; callers wrap with @().
function Get-NomsodTaskWriteBlockers {
  param(
    [string[]]$TaskNames = @(
      "NomsodMCP-Supervisor",
      "NomsodMCP-Agent",
      "NomsodMCP-Control",
      "NomsodMCP-Updater",
      "NomsodMCP-Watchdog",
      "NomsodMCP-Cloudflared",
      "NomsodMCP-Cloudflared-Watchdog"
    ),
    [string[]]$PreservedSystemTasks = @()
  )

  $blocked = New-Object Collections.Generic.List[string]

  try {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    $folder = $service.GetFolder("\")
  } catch {
    return $blocked.ToArray()
  }

  $sids = Get-CurrentTokenSids
  $isElevated = Test-CurrentTokenElevated

  foreach ($name in $TaskNames) {
    try {
      $task = $folder.GetTask($name)
    } catch {
      continue
    }

    $isPreservedSystemTask = ($PreservedSystemTasks -contains $name)

    if (-not $isElevated) {
      try {
        $principal = $task.Definition.Principal
        $taskUserId = if ($principal) { [string]$principal.UserId } else { "" }
        $taskRunLevel = if ($principal) { [int]$principal.RunLevel } else { 0 }
        if (Test-TaskPrincipalRequiresElevation -UserId $taskUserId -RunLevel $taskRunLevel) {
          if ($isPreservedSystemTask) {
            continue
          }
          $blocked.Add($name)
          continue
        }
      } catch {}
    }

    try {
      # Request OWNER|GROUP|DACL (0x7), never SACL (0x8) which requires SeSecurityPrivilege.
      $sddl = $task.GetSecurityDescriptor(0x7)
    } catch {
      if (-not $isElevated -and -not $isPreservedSystemTask) {
        $blocked.Add($name)
      }
      continue
    }

    if (-not (Test-TaskSddlWritable -Sddl $sddl -Sids $sids)) {
      if (-not $isPreservedSystemTask) {
        $blocked.Add($name)
      }
    }
  }

  return $blocked.ToArray()
}

# Ensures the installing user's SID has Full Access (FA) in the task's DACL so
# later non-elevated auto-updates can re-register tasks even if install.ps1 was
# run from an elevated PowerShell (where Windows defaults Owner=BA and user=FR).
function Add-UserWriteAccessToTaskSddl {
  param(
    [string]$Sddl,
    [string]$UserSid
  )

  if (-not $Sddl -or -not $UserSid) { return $Sddl }

  $descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($Sddl)
  if (-not $descriptor.DiscretionaryAcl) { return $Sddl }

  $sid = New-Object System.Security.Principal.SecurityIdentifier($UserSid)
  # FILE_ALL_ACCESS (0x1f01ff) matches SDDL "FA" on scheduled tasks.
  $fullAccessMask = 0x1f01ff
  $updated = $false

  for ($i = 0; $i -lt $descriptor.DiscretionaryAcl.Count; $i++) {
    $ace = $descriptor.DiscretionaryAcl[$i]
    if (-not ($ace -is [System.Security.AccessControl.CommonAce])) { continue }
    if (([int]$ace.AceFlags -band 0x08) -ne 0) { continue }
    if ($ace.SecurityIdentifier.Value -ne $UserSid) { continue }
    if ($ace.AceQualifier -ne [System.Security.AccessControl.AceQualifier]::AccessAllowed) { continue }

    if (($ace.AccessMask -band $fullAccessMask) -ne $fullAccessMask) {
      $ace.AccessMask = $ace.AccessMask -bor $fullAccessMask
    }
    $updated = $true
    break
  }

  if (-not $updated) {
    $newAce = New-Object System.Security.AccessControl.CommonAce(
      [System.Security.AccessControl.AceFlags]::None,
      [System.Security.AccessControl.AceQualifier]::AccessAllowed,
      $fullAccessMask,
      $sid,
      $false,
      $null
    )
    $descriptor.DiscretionaryAcl.InsertAce($descriptor.DiscretionaryAcl.Count, $newAce)
  }

  return $descriptor.GetSddlForm([System.Security.AccessControl.AccessControlSections]::All)
}

function Grant-NomsodTaskUserAccess {
  param(
    [string]$TaskName,
    [string]$UserSid = ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  )

  if (-not $TaskName -or -not $UserSid) { return $false }

  try {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    $folder = $service.GetFolder("\")
    $task = $folder.GetTask($TaskName)
    # Never grant a standard user write/Full Access to a SYSTEM or HighestAvailable task
    # (prevents non-elevated local privilege escalation via scheduled task modification).
    try {
      $principal = $task.Definition.Principal
      $taskUserId = if ($principal) { [string]$principal.UserId } else { "" }
      $taskRunLevel = if ($principal) { [int]$principal.RunLevel } else { 0 }
      if (Test-TaskPrincipalRequiresElevation -UserId $taskUserId -RunLevel $taskRunLevel) {
        return $false
      }
    } catch {
      return $false
    }
    $currentSddl = $task.GetSecurityDescriptor(0x7)
    if (Test-TaskSddlWritable -Sddl $currentSddl -Sids @($UserSid)) {
      return $true
    }
    $newSddl = Add-UserWriteAccessToTaskSddl -Sddl $currentSddl -UserSid $UserSid
    if ($newSddl -and $newSddl -ne $currentSddl) {
      $task.SetSecurityDescriptor($newSddl, 0)
    }
    return $true
  } catch {
    return $false
  }
}

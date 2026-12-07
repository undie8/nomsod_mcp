function Get-NomsodScheduledTaskExecutePath {
  param(
    [Parameter(Mandatory = $true)][string]$TaskName
  )

  try {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task -or -not $task.Actions) { return $null }
    $first = @($task.Actions | Where-Object { $_.Execute } | Select-Object -First 1)
    if ($first.Count -eq 0) { return $null }
    return ([string]$first[0].Execute).Trim().Trim('"')
  } catch {
    return $null
  }
}

function Get-NomsodSnapshotReleaseVersion {
  param(
    [Parameter(Mandatory = $true)][string]$StatePath,
    [Parameter(Mandatory = $true)][string]$ReleasesDir
  )

  if (-not (Test-Path $StatePath)) { return $null }
  try {
    $state = ([IO.File]::ReadAllText($StatePath, [Text.Encoding]::UTF8) | ConvertFrom-Json)
    $releaseId = ([string]$state.lastGoodReleaseId).Trim()
    if (-not $releaseId) { return $null }
    $versionFile = Join-Path (Join-Path $ReleasesDir $releaseId) "VERSION"
    if (-not (Test-Path $versionFile)) { return $null }
    $value = ([IO.File]::ReadAllText($versionFile, [Text.Encoding]::UTF8)).Trim()
    if (-not $value) { return $null }
    return $value
  } catch {
    return $null
  }
}

function Get-NomsodInstallDriftReasons {
  param(
    [Parameter(Mandatory = $true)][string]$Root,
    [Parameter(Mandatory = $true)][string]$TargetVersion,
    [ValidateSet("Agent", "Supervisor", "Both")][string]$Role = "Agent",
    [hashtable]$TaskExecutables = $null
  )

  $reasons = New-Object System.Collections.Generic.List[string]
  $ver = $TargetVersion.Trim()
  if (-not $ver) { return @() }

  $roleDir = Join-Path $Root (".runtime\roles\" + $ver)
  $backgroundExe = Join-Path $Root ("build\windows\background\" + $ver + "\Nomsod MCP Background.exe")

  if ($Role -in @("Supervisor", "Both")) {
    foreach ($exeName in @("Nomsod MCP Supervisor.exe", "Nomsod MCP Gateway.exe")) {
      if (-not (Test-Path (Join-Path $roleDir $exeName))) {
        $reasons.Add("missing-role-exe:$exeName")
      }
    }
  }
  if ($Role -in @("Agent", "Both")) {
    foreach ($exeName in @("Nomsod MCP Agent.exe", "Nomsod MCP Worker.exe")) {
      if (-not (Test-Path (Join-Path $roleDir $exeName))) {
        $reasons.Add("missing-role-exe:$exeName")
      }
    }
  }
  if (-not (Test-Path $backgroundExe)) {
    $reasons.Add("missing-background-exe")
  }

  $resolveTaskExe = {
    param([string]$name)
    if ($null -ne $TaskExecutables) {
      if ($TaskExecutables.ContainsKey($name)) { return [string]$TaskExecutables[$name] }
      return $null
    }
    return Get-NomsodScheduledTaskExecutePath -TaskName $name
  }

  $roleMarker = "\.runtime\roles\" + $ver + "\"
  $bgMarker = "\build\windows\background\" + $ver + "\"

  if ($Role -in @("Supervisor", "Both")) {
    $supExe = & $resolveTaskExe "NomsodMCP-Supervisor"
    if ($supExe -and $supExe.IndexOf($roleMarker, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      $reasons.Add("task-drift:NomsodMCP-Supervisor")
    }
  }
  if ($Role -in @("Agent", "Both")) {
    $agentExe = & $resolveTaskExe "NomsodMCP-Agent"
    if ($agentExe -and $agentExe.IndexOf($roleMarker, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      $reasons.Add("task-drift:NomsodMCP-Agent")
    }
  }
  foreach ($bgTask in @("NomsodMCP-Updater", "NomsodMCP-Watchdog")) {
    $exe = & $resolveTaskExe $bgTask
    if ($exe -and $exe.IndexOf($bgMarker, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      $reasons.Add("task-drift:$bgTask")
    }
  }

  if ($Role -in @("Supervisor", "Both")) {
    $gwVer = Get-NomsodSnapshotReleaseVersion `
      -StatePath (Join-Path $Root "data\runtime-state.json") `
      -ReleasesDir (Join-Path $Root "data\releases")
    if ($gwVer -and $gwVer -ne $ver) {
      $reasons.Add("gateway-release-drift:$gwVer")
    }
  }
  if ($Role -in @("Agent", "Both")) {
    $workerVer = Get-NomsodSnapshotReleaseVersion `
      -StatePath (Join-Path $Root "data\agent-runtime-state.json") `
      -ReleasesDir (Join-Path $Root "data\agent-releases")
    if ($workerVer -and $workerVer -ne $ver) {
      $reasons.Add("agent-release-drift:$workerVer")
    }
  }

  return @($reasons | Sort-Object -Unique)
}

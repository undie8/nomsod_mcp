param(
  [string]$WsUrl = "wss://mcp.nomsod.net/agent",
  [string]$PublicBaseUrl = "https://mcp.nomsod.net",
  [string]$RedeemToken = "",
  [string]$SessionId = "",
  [string]$Persistent = "false",
  [string]$TaskName = "",
  [string]$SelfDeletePath = "",
  [string]$PayloadFile = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$preElevationUserSid = ""
$cleanupElevDir = ""
$statusLogFile = ""

function Test-SafeTempSupportPath([string]$CandidatePath, [string]$RequiredPrefix) {
  if (-not $CandidatePath) { return $false }
  try {
    $tempRoot = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
    $full = [IO.Path]::GetFullPath($CandidatePath)
    if (-not $full.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $false
    }
    $rel = $full.Substring($tempRoot.Length)
    $firstSeg = ($rel -split '[\\/]')[0]
    if (-not $firstSeg.StartsWith($RequiredPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $false
    }
    if (Test-Path -LiteralPath $full) {
      $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $false
      }
    }
    return $true
  } catch {
    return $false
  }
}

if ($PayloadFile -and (Test-Path -LiteralPath $PayloadFile)) {
  try {
    $payloadObj = [IO.File]::ReadAllText($PayloadFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($payloadObj.WsUrl) { $WsUrl = [string]$payloadObj.WsUrl }
    if ($payloadObj.PublicBaseUrl) { $PublicBaseUrl = [string]$payloadObj.PublicBaseUrl }
    if ($payloadObj.RedeemToken) { $RedeemToken = [string]$payloadObj.RedeemToken }
    if ($payloadObj.SessionId) { $SessionId = [string]$payloadObj.SessionId }
    if ($null -ne $payloadObj.Persistent -and [string]$payloadObj.Persistent) { $Persistent = [string]$payloadObj.Persistent }
    if ($payloadObj.TaskName) { $TaskName = [string]$payloadObj.TaskName }
    if ($payloadObj.SelfDeletePath -and (Test-SafeTempSupportPath -CandidatePath ([string]$payloadObj.SelfDeletePath) -RequiredPrefix "nomsod-support-")) {
      $SelfDeletePath = [string]$payloadObj.SelfDeletePath
    }
    if ($payloadObj.UserSid) { $preElevationUserSid = [string]$payloadObj.UserSid }
    if ($payloadObj.CleanupDir -and (Test-SafeTempSupportPath -CandidatePath ([string]$payloadObj.CleanupDir) -RequiredPrefix "nomsod-support-elev-")) {
      $cleanupElevDir = [string]$payloadObj.CleanupDir
    }
    if ($payloadObj.StatusLogFile -and (Test-SafeTempSupportPath -CandidatePath ([string]$payloadObj.StatusLogFile) -RequiredPrefix "nomsod-support-elev-")) {
      $statusLogFile = [string]$payloadObj.StatusLogFile
    }
  } finally {
    Remove-Item -LiteralPath $PayloadFile -Force -ErrorAction SilentlyContinue
  }
}

function Write-SupportStatus([string]$Message) {
  if ($statusLogFile) {
    try {
      $fs = New-Object System.IO.FileStream($statusLogFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
      try {
        $sw = New-Object System.IO.StreamWriter($fs, $utf8NoBom)
        try {
          $sw.WriteLine($Message)
        } finally {
          $sw.Dispose()
        }
      } finally {
        $fs.Dispose()
      }
      return
    } catch {}
  }
  Write-Host $Message
}

function Read-StatusLogLines([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    return @()
  }
  try {
    $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $sr = New-Object System.IO.StreamReader($fs, [Text.Encoding]::UTF8)
      try {
        $text = $sr.ReadToEnd()
      } finally {
        $sr.Dispose()
      }
    } finally {
      $fs.Dispose()
    }
    if (-not $text) { return @() }
    return ($text -split "`r?`n")
  } catch {
    return @()
  }
}

function Download-SupportFile([string]$Url, [string]$OutFile, [hashtable]$Headers) {
  $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curlCmd -and $curlCmd.Source) {
    $curlArgs = @("-fsSL", "--retry", "2", "--connect-timeout", "15", "-o", $OutFile)
    if ($Headers) {
      foreach ($k in $Headers.Keys) {
        $curlArgs += @("-H", "${k}: $($Headers[$k])")
      }
    }
    $curlArgs += $Url
    & $curlCmd.Source @curlArgs 2>$null
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $OutFile)) {
      return
    }
    Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
  }

  Invoke-WebRequest -UseBasicParsing -Headers $Headers -Uri $Url -OutFile $OutFile
}

$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$currentPrincipal = New-Object Security.Principal.WindowsPrincipal($currentIdentity)
$currentUserSid = $currentIdentity.User.Value
if (-not $preElevationUserSid) {
  $preElevationUserSid = $currentUserSid
}

if (-not $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $elevDir = Join-Path $env:TEMP ("nomsod-support-elev-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $elevDir | Out-Null
  & icacls.exe $elevDir /inheritance:r /grant:r "*${currentUserSid}:(OI)(CI)(R,W,D)" "*S-1-5-32-544:(OI)(CI)(F)" "*S-1-5-18:(OI)(CI)(F)" 1>$null 2>$null

  $tempPs1 = Join-Path $elevDir "support-bootstrap.ps1"
  $tempPayload = Join-Path $elevDir "payload.json"
  $tempStatusLog = Join-Path $elevDir "status.log"

  try {
    if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {
      Copy-Item -LiteralPath $PSCommandPath -Destination $tempPs1 -Force
    } elseif ($MyInvocation.MyCommand -and $MyInvocation.MyCommand.ScriptContents) {
      [IO.File]::WriteAllText($tempPs1, [string]$MyInvocation.MyCommand.ScriptContents, $utf8NoBom)
    } else {
      $bootstrapUrl = $PublicBaseUrl.TrimEnd("/") + "/install/support-bootstrap.ps1"
      Download-SupportFile -Url $bootstrapUrl -OutFile $tempPs1 -Headers @{ "User-Agent" = "Nomsod-MCP-Support"; "Cache-Control" = "no-cache" }
    }

    [IO.File]::WriteAllText($tempStatusLog, "", $utf8NoBom)

    $payloadData = [ordered]@{
      WsUrl = $WsUrl
      PublicBaseUrl = $PublicBaseUrl
      RedeemToken = $RedeemToken
      SessionId = $SessionId
      Persistent = $Persistent
      TaskName = $TaskName
      SelfDeletePath = $SelfDeletePath
      UserSid = $currentUserSid
      CleanupDir = ""
      StatusLogFile = $tempStatusLog
    } | ConvertTo-Json -Compress

    [IO.File]::WriteAllText($tempPayload, $payloadData, $utf8NoBom)
    $tempPs1Sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $tempPs1).Hash.ToLowerInvariant()
    $tempPayloadSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $tempPayload).Hash.ToLowerInvariant()
    & icacls.exe $tempPs1 /inheritance:r /grant:r "*${currentUserSid}:(R)" "*S-1-5-32-544:(F)" "*S-1-5-18:(F)" 1>$null 2>$null
    & icacls.exe $tempPayload /inheritance:r /grant:r "*${currentUserSid}:(R)" "*S-1-5-32-544:(F)" "*S-1-5-18:(F)" 1>$null 2>$null
    & icacls.exe $tempStatusLog /inheritance:r /grant:r "*${currentUserSid}:(R,W,D)" "*S-1-5-32-544:(F)" "*S-1-5-18:(F)" 1>$null 2>$null

    $escapedPs1 = $tempPs1.Replace("'", "''")
    $escapedPayload = $tempPayload.Replace("'", "''")
    $verifyAndRun =
      "`$ErrorActionPreference='Stop'; " +
      "`$p='$escapedPs1'; `$pl='$escapedPayload'; " +
      "if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$p).Hash.ToLowerInvariant() -ne '$tempPs1Sha') { throw 'Bootstrap script integrity mismatch' }; " +
      "if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$pl).Hash.ToLowerInvariant() -ne '$tempPayloadSha') { throw 'Bootstrap payload integrity mismatch' }; " +
      "& `$p -PayloadFile `$pl; exit `$LASTEXITCODE"
    $encodedVerify = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($verifyAndRun))

    $argList = @(
      "-NoLogo",
      "-NoProfile",
      "-ExecutionPolicy", "Bypass",
      "-EncodedCommand", $encodedVerify
    )

    Write-Host "Requesting Administrator permission (UAC)..."
    try {
      $proc = Start-Process -FilePath "powershell.exe" -Verb RunAs -WindowStyle Hidden -ArgumentList $argList -PassThru
    } catch {
      Write-Host ""
      Write-Host "[FAILED] Administrator permission was cancelled or denied."
      Write-Host ("Reason: " + $_.Exception.Message)
      exit 1
    }

    $printedCount = 0
    while ($proc -and -not $proc.HasExited) {
      $lines = Read-StatusLogLines -Path $tempStatusLog
      if ($lines.Count -gt 0) {
        $completeCount = $lines.Count - 1
        while ($printedCount -lt $completeCount) {
          Write-Host $lines[$printedCount]
          $printedCount++
        }
      }
      Start-Sleep -Milliseconds 200
    }

    if ($proc) {
      $proc.WaitForExit()
    }

    $finalLines = Read-StatusLogLines -Path $tempStatusLog
    while ($printedCount -lt $finalLines.Count) {
      $line = $finalLines[$printedCount]
      if ($line -ne "" -or $printedCount -lt ($finalLines.Count - 1)) {
        Write-Host $line
      }
      $printedCount++
    }

    $exitCode = 1
    if ($proc) {
      $exitCode = $proc.ExitCode
    }
    if ($exitCode -ne 0) {
      if ($printedCount -eq 0) {
        Write-Host ""
        Write-Host "[FAILED] Nomsod Support installation failed (exit code $exitCode)."
      }
      exit $exitCode
    }
    exit 0
  } finally {
    if (Test-Path -LiteralPath $elevDir) {
      Remove-Item -LiteralPath $elevDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

function Test-SidInLocalAdministrators([string]$SidValue) {
  if (-not $SidValue) { return $false }
  try {
    $adminGroupSid = New-Object System.Security.Principal.SecurityIdentifier("S-1-5-32-544")
    $adminGroupName = $adminGroupSid.Translate([System.Security.Principal.NTAccount]).Value
    $shortGroupName = $adminGroupName.Split('\')[-1]
    $members = Get-LocalGroupMember -Group $shortGroupName -ErrorAction Stop
    foreach ($m in $members) {
      if ($m.SID -and ($m.SID.Value -eq $SidValue)) {
        return $true
      }
    }
  } catch {
    try {
      $curId = [Security.Principal.WindowsIdentity]::GetCurrent()
      if ($curId.User.Value -eq $SidValue) {
        $curPrin = New-Object Security.Principal.WindowsPrincipal($curId)
        return $curPrin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      }
    } catch {}
  }
  return $false
}

function Resolve-NodeExecutable([string]$WorkDir, [string]$TmpDir) {
  $candidates = New-Object System.Collections.Generic.List[string]
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { $candidates.Add([string]$cmd.Source) }
  if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles "nodejs\node.exe")) }
  $pfX86 = ${env:ProgramFiles(x86)}
  if ($pfX86) { $candidates.Add((Join-Path $pfX86 "nodejs\node.exe")) }

  foreach ($cand in $candidates) {
    if ($cand -and (Test-Path -LiteralPath $cand)) {
      try {
        $verOut = ((& $cand --version 2>$null) | Out-String).Trim()
        if ($verOut -and ($verOut -match '^v(\d+)\.')) {
          $major = [int]$Matches[1]
          if ($major -ge 20) {
            Write-SupportStatus ("Using existing Node.js " + $verOut)
            return [IO.Path]::GetFullPath($cand)
          }
        }
      } catch {}
    }
  }

  $nodeDir = Join-Path $WorkDir "node"
  $localNodeExe = Join-Path $nodeDir "node.exe"
  if (Test-Path -LiteralPath $localNodeExe) {
    return $localNodeExe
  }

  $nodeVersion = "24.13.0"
  $arch = "x64"
  if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") {
    $arch = "arm64"
  }

  $base = "https://nodejs.org/dist/v$nodeVersion"
  $archiveName = "node-v$nodeVersion-win-$arch.zip"
  $dlDir = Join-Path $TmpDir ("node-dl-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $dlDir | Out-Null

  try {
    $archivePath = Join-Path $dlDir $archiveName
    $sumPath = Join-Path $dlDir "SHASUMS256.txt"
    $headers = @{ "User-Agent" = "Nomsod-MCP-Support" }

    Write-SupportStatus "Downloading Node.js v$nodeVersion ($arch)..."
    Download-SupportFile -Url "$base/$archiveName" -OutFile $archivePath -Headers $headers
    Download-SupportFile -Url "$base/SHASUMS256.txt" -OutFile $sumPath -Headers $headers

    $expectedLine = Get-Content -LiteralPath $sumPath | Where-Object { $_ -match ("\s+" + [Regex]::Escape($archiveName) + "$") } | Select-Object -First 1
    if (-not $expectedLine) {
      throw "Node.js checksum entry not found for $archiveName."
    }
    $expectedSha = ($expectedLine -split "\s+")[0].ToLowerInvariant()
    $actualSha = (Get-FileHash -Algorithm SHA256 -Path $archivePath).Hash.ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
      throw "Node.js checksum mismatch. Expected $expectedSha, got $actualSha."
    }

    Write-SupportStatus "Extracting Node.js runtime..."
    $extractDir = Join-Path $dlDir "extract"
    Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDir -Force
    $extractedNodeDir = Join-Path $extractDir ("node-v" + $nodeVersion + "-win-" + $arch)
    if (-not (Test-Path -LiteralPath (Join-Path $extractedNodeDir "node.exe"))) {
      throw "Downloaded Node.js archive did not contain node.exe."
    }

    if (Test-Path -LiteralPath $nodeDir) {
      Remove-Item -LiteralPath $nodeDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $extractedNodeDir -Destination $nodeDir
    return $localNodeExe
  } finally {
    Remove-Item -LiteralPath $dlDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Find-CscExecutable {
  $windir = if ($env:WINDIR) { $env:WINDIR } else { "C:\Windows" }
  $candidates = @(
    (Join-Path $windir "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    (Join-Path $windir "Microsoft.NET\Framework\v4.0.30319\csc.exe")
  )
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c) { return $c }
  }
  return ""
}

function Escape-CSharpString([string]$Value) {
  if ($null -eq $Value) { return "" }
  return $Value.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t').Replace([string][char]0, '\0')
}

function Assert-NoControlChars([string]$Name, [string]$Value) {
  if ($Value -and ($Value -match '[\r\n\0]')) {
    throw "Invalid control characters in $Name."
  }
}

function Build-SupportLauncherExe(
  [string]$WorkDir,
  [string]$NodeExe,
  [string]$AppDir,
  [string]$EntryJs,
  [string]$TmpDir,
  [string]$ProfilesDir,
  [string]$TargetWsUrl,
  [string]$TargetTaskName,
  [string]$TargetSessionType
) {
  $csc = Find-CscExecutable
  if (-not $csc) {
    throw "Built-in .NET Framework csc.exe not found."
  }

  $launcherExe = Join-Path $WorkDir "NomsodSupportLauncher.exe"
  $configPath = Join-Path $WorkDir "launcher-config.json"
  $cfgObj = [ordered]@{
    nodeExe = $NodeExe
    wsUrl = $TargetWsUrl
    taskName = $TargetTaskName
    sessionType = $TargetSessionType
    workDir = $WorkDir
    tmpDir = $TmpDir
    profilesDir = $ProfilesDir
  }
  [IO.File]::WriteAllText($configPath, ($cfgObj | ConvertTo-Json -Compress), $utf8NoBom)

  $trayCs = Join-Path $AppDir "scripts\windows\NomsodSupportTray.cs"
  $iconFile = Join-Path $AppDir "assets\nomsod-mcp-transparent.ico"
  if (Test-Path -LiteralPath $trayCs) {
    $cscArgs = @(
      "/nologo",
      "/target:winexe",
      "/optimize+",
      "/reference:System.dll",
      "/reference:System.Core.dll",
      "/reference:System.Drawing.dll",
      "/reference:System.Windows.Forms.dll"
    )
    if (Test-Path -LiteralPath $iconFile) {
      $cscArgs += ("/win32icon:" + $iconFile)
    }
    $cscArgs += @("/out:" + $launcherExe, $trayCs)
    & $csc @cscArgs 1>$null 2>$null
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $launcherExe)) {
      return $launcherExe
    }
  }

  $launcherCs = Join-Path $TmpDir "NomsodSupportLauncher.cs"
  $csLines = @(
    'using System;',
    'using System.Diagnostics;',
    'namespace NomsodSupportLauncher {',
    '  internal static class Program {',
    '    [STAThread]',
    '    private static int Main() {',
    '      var psi = new ProcessStartInfo {',
    ('        FileName = "' + (Escape-CSharpString $NodeExe) + '",'),
    ('        Arguments = "\"' + (Escape-CSharpString $EntryJs) + '\"",'),
    ('        WorkingDirectory = "' + (Escape-CSharpString $WorkDir) + '",'),
    '        UseShellExecute = false,',
    '        CreateNoWindow = true,',
    '        WindowStyle = ProcessWindowStyle.Hidden',
    '      };',
    '      psi.EnvironmentVariables["NOMSOD_EPHEMERAL_SUPPORT"] = "true";',
    ('      psi.EnvironmentVariables["NOMSOD_EPHEMERAL_TMP_DIR"] = "' + (Escape-CSharpString $TmpDir) + '";'),
    ('      psi.EnvironmentVariables["NOMSOD_BROWSER_PROFILES_DIR"] = "' + (Escape-CSharpString $ProfilesDir) + '";'),
    ('      psi.EnvironmentVariables["NOMSOD_SUPPORT_WORK_DIR"] = "' + (Escape-CSharpString $WorkDir) + '";'),
    ('      psi.EnvironmentVariables["NOMSOD_SUPPORT_WS_URL"] = "' + (Escape-CSharpString $TargetWsUrl) + '";'),
    '      psi.EnvironmentVariables["NOMSOD_SUPPORT_PERSISTENT"] = "true";',
    ('      psi.EnvironmentVariables["NOMSOD_SUPPORT_TASK_NAME"] = "' + (Escape-CSharpString $TargetTaskName) + '";'),
    ('      psi.EnvironmentVariables["NOMSOD_SUPPORT_SESSION_TYPE"] = "' + (Escape-CSharpString $TargetSessionType) + '";'),
    '      try {',
    '        using (var p = Process.Start(psi)) {',
    '          if (p == null) return 70;',
    '          p.WaitForExit();',
    '          return p.ExitCode;',
    '        }',
    '      } catch {',
    '        return 70;',
    '      }',
    '    }',
    '  }',
    '}'
  )

  [IO.File]::WriteAllLines($launcherCs, $csLines, $utf8NoBom)
  try {
    & $csc /nologo /target:winexe /optimize+ ("/out:" + $launcherExe) $launcherCs 1>$null 2>$null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $launcherExe)) {
      throw "Failed to compile NomsodSupportLauncher.exe (csc exit $LASTEXITCODE)."
    }
  } finally {
    Remove-Item -LiteralPath $launcherCs -Force -ErrorAction SilentlyContinue
  }

  return $launcherExe
}

$installFailed = $false
try {
  $isPersistent = $false
  if ($Persistent -match '^(?i)(true|1|yes)$') {
    $isPersistent = $true
  }

  $cleanSessionId = ($SessionId -replace '[^a-zA-Z0-9_-]', '')
  if (-not $cleanSessionId) {
    $cleanSessionId = "s-" + [guid]::NewGuid().ToString("N").Substring(0, 12)
  }

  if ($isPersistent -and -not $TaskName) {
    $shortLen = [Math]::Min(12, $cleanSessionId.Length)
    $TaskName = "NomsodSupport-" + $cleanSessionId.Substring(0, $shortLen)
  }

  Write-SupportStatus "[1/5] Preparing Nomsod Support workspace..."
  $programData = if ($env:ProgramData) { $env:ProgramData } else { "C:\ProgramData" }
  $supportRoot = Join-Path $programData "NomsodSupport"
  $workDir = Join-Path $supportRoot $cleanSessionId
  $tmpDir = Join-Path $workDir "tmp"
  $profilesDir = Join-Path $workDir "browser-profiles"
  $appDir = Join-Path $workDir "app"

  New-Item -ItemType Directory -Force -Path $workDir, $tmpDir, $profilesDir, $appDir | Out-Null
  & icacls.exe $workDir /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)(F)" "*S-1-5-18:(OI)(CI)(F)" 1>$null 2>$null

  Write-SupportStatus "[2/5] Checking Node.js runtime..."
  $nodeExe = Resolve-NodeExecutable -WorkDir $workDir -TmpDir $tmpDir

  Write-SupportStatus "[3/5] Downloading Nomsod Support package..."
  Assert-NoControlChars -Name "WsUrl" -Value $WsUrl
  Assert-NoControlChars -Name "PublicBaseUrl" -Value $PublicBaseUrl
  Assert-NoControlChars -Name "TaskName" -Value $TaskName

  $baseUrl = $PublicBaseUrl.TrimEnd("/")
  $headers = @{
    "User-Agent" = "Nomsod-MCP-Support"
    "Cache-Control" = "no-cache"
    "Pragma" = "no-cache"
  }
  $unixTs = [long](([DateTime]::UtcNow - [DateTime]'1970-01-01T00:00:00Z').TotalSeconds)
  $manifestUrl = $baseUrl + "/releases/latest/support-windows.json?t=" + $unixTs
  $manifest = Invoke-RestMethod -UseBasicParsing -Headers $headers -Uri $manifestUrl
  if (-not $manifest -or -not $manifest.url -or -not $manifest.sha256) {
    throw "Invalid support-windows.json manifest."
  }
  $baseOrigin = ([Uri]$baseUrl).GetLeftPart([UriPartial]::Authority)
  $bundleOrigin = ([Uri]([string]$manifest.url)).GetLeftPart([UriPartial]::Authority)
  if ($bundleOrigin -ine $baseOrigin) {
    throw "Support bundle URL origin mismatch ($bundleOrigin != $baseOrigin)."
  }

  $bundleZip = Join-Path $tmpDir ("support-windows-" + [guid]::NewGuid().ToString("N") + ".zip")
  try {
    Download-SupportFile -Url ([string]$manifest.url) -OutFile $bundleZip -Headers $headers
    $actualSha = (Get-FileHash -Algorithm SHA256 -Path $bundleZip).Hash.ToLowerInvariant()
    $expectedSha = ([string]$manifest.sha256).ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
      throw "Support bundle checksum mismatch. Expected $expectedSha, got $actualSha."
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $fullAppDir = [IO.Path]::GetFullPath($appDir).TrimEnd('\') + '\'
    $zipHandle = [System.IO.Compression.ZipFile]::OpenRead($bundleZip)
    try {
      foreach ($entry in $zipHandle.Entries) {
        $destFull = [IO.Path]::GetFullPath((Join-Path $appDir $entry.FullName))
        if (-not $destFull.StartsWith($fullAppDir, [System.StringComparison]::OrdinalIgnoreCase)) {
          throw ("Unsafe zip entry path: " + $entry.FullName)
        }
      }
    } finally {
      $zipHandle.Dispose()
    }

    Expand-Archive -LiteralPath $bundleZip -DestinationPath $appDir -Force
  } finally {
    Remove-Item -LiteralPath $bundleZip -Force -ErrorAction SilentlyContinue
  }

  $entryJs = Join-Path $appDir "dist\agent\support-main.js"
  if (-not (Test-Path -LiteralPath $entryJs)) {
    throw "Support bundle is missing dist\agent\support-main.js."
  }

  $sessionType = "interactive"
  if ($isPersistent) {
    Write-SupportStatus "[4/5] Registering background auto-start task..."
    $isAdminUser = Test-SidInLocalAdministrators -SidValue $preElevationUserSid
    if ($isAdminUser) {
      $sessionType = "interactive"
    } else {
      $sessionType = "service_session0"
    }

    $launcherExe = Build-SupportLauncherExe `
      -WorkDir $workDir `
      -NodeExe $nodeExe `
      -AppDir $appDir `
      -EntryJs $entryJs `
      -TmpDir $tmpDir `
      -ProfilesDir $profilesDir `
      -TargetWsUrl $WsUrl `
      -TargetTaskName $TaskName `
      -TargetSessionType $sessionType

    $action = New-ScheduledTaskAction -Execute $launcherExe -WorkingDirectory $workDir
    $settings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -StartWhenAvailable `
      -MultipleInstances IgnoreNew `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -RestartCount 999 `
      -RestartInterval (New-TimeSpan -Minutes 1)

    if ($isAdminUser) {
      $triggerUser = $preElevationUserSid
      try {
        $sidObj = New-Object System.Security.Principal.SecurityIdentifier($preElevationUserSid)
        $triggerUser = $sidObj.Translate([System.Security.Principal.NTAccount]).Value
      } catch {}
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User $triggerUser
      $taskPrincipal = New-ScheduledTaskPrincipal -UserId $preElevationUserSid -LogonType Interactive -RunLevel Highest
    } else {
      $trigger = New-ScheduledTaskTrigger -AtStartup
      $trigger.Delay = "PT5S"
      $taskPrincipal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    }

    Register-ScheduledTask `
      -TaskName $TaskName `
      -Action $action `
      -Trigger $trigger `
      -Principal $taskPrincipal `
      -Settings $settings `
      -Description "Nomsod MCP Support Mode temporary guest agent" `
      -Force | Out-Null
  } else {
    Write-SupportStatus "[4/5] Temporary mode (no auto-start task needed)."
  }

  Write-SupportStatus "[5/5] Starting Nomsod Support background agent..."
  if ($isPersistent -and $launcherExe -and (Test-Path -LiteralPath $launcherExe)) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $launcherExe
    $psi.WorkingDirectory = $workDir
    $psi.UseShellExecute = $false
    if ($RedeemToken) {
      $psi.EnvironmentVariables["NOMSOD_SUPPORT_REDEEM_TOKEN"] = $RedeemToken
    }
    $startedProc = [System.Diagnostics.Process]::Start($psi)
  } else {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeExe
    $psi.Arguments = '"' + $entryJs + '"'
    $psi.WorkingDirectory = $workDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden

    $psi.EnvironmentVariables["NOMSOD_EPHEMERAL_SUPPORT"] = "true"
    $psi.EnvironmentVariables["NOMSOD_EPHEMERAL_TMP_DIR"] = $tmpDir
    $psi.EnvironmentVariables["NOMSOD_BROWSER_PROFILES_DIR"] = $profilesDir
    $psi.EnvironmentVariables["NOMSOD_SUPPORT_WORK_DIR"] = $workDir
    $psi.EnvironmentVariables["NOMSOD_SUPPORT_WS_URL"] = $WsUrl
    if ($RedeemToken) {
      $psi.EnvironmentVariables["NOMSOD_SUPPORT_REDEEM_TOKEN"] = $RedeemToken
    }
    $psi.EnvironmentVariables["NOMSOD_SUPPORT_PERSISTENT"] = if ($isPersistent) { "true" } else { "false" }
    if ($isPersistent -and $TaskName) {
      $psi.EnvironmentVariables["NOMSOD_SUPPORT_TASK_NAME"] = $TaskName
    }
    $psi.EnvironmentVariables["NOMSOD_SUPPORT_SESSION_TYPE"] = $sessionType

    $startedProc = [System.Diagnostics.Process]::Start($psi)
  }
  if (-not $startedProc) {
    throw "Failed to launch Nomsod Support agent process."
  }
  Start-Sleep -Milliseconds 1500
  if ($startedProc.HasExited) {
    throw ("Nomsod Support agent exited immediately after startup (exit code " + $startedProc.ExitCode + ").")
  }

  Write-SupportStatus ""
  Write-SupportStatus "[SUCCESS] Nomsod Support installed and running in the background."
  if ($isPersistent) {
    Write-SupportStatus "Mode: Permanent support (auto-reconnects after reboot)"
  } else {
    Write-SupportStatus "Mode: Temporary support session"
  }
  Write-SupportStatus "You can safely close this window now."
} catch {
  $installFailed = $true
  Write-SupportStatus ""
  Write-SupportStatus "[FAILED] Nomsod Support installation failed."
  Write-SupportStatus ("Reason: " + $_.Exception.Message)
} finally {
  if ($SelfDeletePath -and (Test-SafeTempSupportPath -CandidatePath $SelfDeletePath -RequiredPrefix "nomsod-support-") -and (Test-Path -LiteralPath $SelfDeletePath)) {
    Remove-Item -LiteralPath $SelfDeletePath -Force -ErrorAction SilentlyContinue
  }
  if ($cleanupElevDir -and (Test-SafeTempSupportPath -CandidatePath $cleanupElevDir -RequiredPrefix "nomsod-support-elev-") -and (Test-Path -LiteralPath $cleanupElevDir)) {
    Remove-Item -LiteralPath $cleanupElevDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($installFailed) {
  exit 1
}

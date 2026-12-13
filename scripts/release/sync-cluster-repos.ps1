param(
  [string]$RuntimeRoot = "",
  [string[]]$Aliases = @(),
  [int]$ConnectTimeoutSeconds = 5,
  [switch]$IncludeLocal
)

$ErrorActionPreference = "Continue"

if (-not $RuntimeRoot) {
  $RuntimeRoot = Join-Path $env:LOCALAPPDATA "Nomsod MCP"
}

$parallelMjs = Join-Path $PSScriptRoot "sync-cluster-repos.mjs"
if ((Test-Path $parallelMjs) -and (Get-Command node -ErrorAction SilentlyContinue)) {
  $nodeArgs = @($parallelMjs, "--runtime-root", $RuntimeRoot, "--timeout", [string]$ConnectTimeoutSeconds)
  if ($IncludeLocal) { $nodeArgs += "--include-local" }
  foreach ($a in $Aliases) {
    if ($a) { $nodeArgs += @("--alias", $a) }
  }
  & node @nodeArgs
  exit $LASTEXITCODE
}

$meshPath = Join-Path $RuntimeRoot "data\ssh-mesh.json"
$localHost = $env:COMPUTERNAME

$targets = @()
if (Test-Path $meshPath) {
  try {
    $mesh = Get-Content -Raw -Path $meshPath | ConvertFrom-Json
    $seenAliases = @{}
    if ($mesh -and $mesh.nodes) {
      foreach ($prop in $mesh.nodes.PSObject.Properties) {
        $n = $prop.Value
        if (-not $n -or -not $n.alias) { continue }
        $alias = [string]$n.alias
        if ($Aliases.Count -gt 0 -and $Aliases -notcontains $alias) { continue }
        if (-not $IncludeLocal -and [string]$n.hostname -ieq $localHost) { continue }
        if ($seenAliases.ContainsKey($alias)) {
          # Prefer the most recently updated entry for the same alias.
          if ([int64]$n.updatedAtMs -gt [int64]$seenAliases[$alias].updatedAtMs) {
            $seenAliases[$alias] = $n
          }
          continue
        }
        $seenAliases[$alias] = $n
      }
      foreach ($entry in $seenAliases.Values) {
        $targets += $entry
      }
    }
  } catch {
    Write-Warning ("Failed to read ssh-mesh.json: " + $_.Exception.Message)
  }
}

if ($targets.Count -eq 0) {
  Write-Host "No SSH Mesh peer nodes found to sync."
  exit 0
}

$posixRemoteScript = @'
ENV_FILE="$HOME/Library/Application Support/Nomsod MCP/.env"
[ -f "$ENV_FILE" ] || ENV_FILE="$HOME/.local/share/nomsod-mcp/.env"
if [ ! -f "$ENV_FILE" ]; then echo "STATUS=skipped:no-env"; exit 0; fi
REPO_DIR=$(sed -n 's/^[[:space:]]*NOMSOD_DEV_REPO_DIR[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -n 1 | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
if [ -z "$REPO_DIR" ]; then echo "STATUS=skipped:no-repo-configured"; exit 0; fi
if [ ! -d "$REPO_DIR/.git" ]; then echo "STATUS=skipped:missing-git-dir REPO=$REPO_DIR"; exit 0; fi
BRANCH=$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
if [ "$BRANCH" != "main" ]; then echo "STATUS=skipped:branch=$BRANCH REPO=$REPO_DIR"; exit 0; fi
DIRTY=$(git -C "$REPO_DIR" status --porcelain 2>/dev/null || true)
if [ -n "$DIRTY" ]; then echo "STATUS=skipped:dirty REPO=$REPO_DIR"; exit 0; fi
BEFORE=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || true)
if ! git -C "$REPO_DIR" fetch --prune origin >/dev/null 2>&1; then echo "STATUS=error:fetch-failed REPO=$REPO_DIR"; exit 0; fi
if ! git -C "$REPO_DIR" pull --ff-only origin main >/dev/null 2>&1; then echo "STATUS=skipped:cannot-ff REPO=$REPO_DIR"; exit 0; fi
AFTER=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || true)
if [ "$AFTER" = "$BEFORE" ]; then
  echo "STATUS=up-to-date SHA=$AFTER REPO=$REPO_DIR"
else
  echo "STATUS=synced FROM=$BEFORE TO=$AFTER REPO=$REPO_DIR"
fi
'@

$winRemoteScript = @'
$envFile = Join-Path $env:LOCALAPPDATA 'Nomsod MCP\.env'
if (-not (Test-Path $envFile)) { Write-Output 'STATUS=skipped:no-env'; exit 0 }
$repoDir = ''
foreach ($line in [IO.File]::ReadAllLines($envFile)) {
  if ($line -match '^\s*NOMSOD_DEV_REPO_DIR\s*=\s*(.+?)\s*$') {
    $repoDir = $Matches[1].Trim().Trim('"').Trim("'")
    break
  }
}
if (-not $repoDir) { Write-Output 'STATUS=skipped:no-repo-configured'; exit 0 }
if (-not (Test-Path (Join-Path $repoDir '.git'))) { Write-Output "STATUS=skipped:missing-git-dir REPO=$repoDir"; exit 0 }
$branch = (& git -C $repoDir rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
if ($branch -ne 'main') { Write-Output "STATUS=skipped:branch=$branch REPO=$repoDir"; exit 0 }
$dirty = (& git -C $repoDir status --porcelain 2>$null | Out-String).Trim()
if ($dirty) { Write-Output "STATUS=skipped:dirty REPO=$repoDir"; exit 0 }
$before = (& git -C $repoDir rev-parse --short HEAD 2>$null | Out-String).Trim()
& git -C $repoDir fetch --prune origin 1>$null 2>$null
if ($LASTEXITCODE -ne 0) { Write-Output "STATUS=error:fetch-failed REPO=$repoDir"; exit 0 }
& git -C $repoDir pull --ff-only origin main 1>$null 2>$null
if ($LASTEXITCODE -ne 0) { Write-Output "STATUS=skipped:cannot-ff REPO=$repoDir"; exit 0 }
$after = (& git -C $repoDir rev-parse --short HEAD 2>$null | Out-String).Trim()
if ($after -eq $before) {
  Write-Output "STATUS=up-to-date SHA=$after REPO=$repoDir"
} else {
  Write-Output "STATUS=synced FROM=$before TO=$after REPO=$repoDir"
}
'@

$results = @()
foreach ($node in ($targets | Sort-Object alias)) {
  $alias = [string]$node.alias
  $name = if ($node.displayName) { [string]$node.displayName } else { $alias }
  $platform = [string]$node.platform

  if ($platform -eq "win32") {
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($winRemoteScript))
    $out = (& ssh -o BatchMode=yes -o "ConnectTimeout=$ConnectTimeoutSeconds" $alias "powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand $encoded" 2>&1 | Out-String).Trim()
  } else {
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($posixRemoteScript))
    $out = (& ssh -o BatchMode=yes -o "ConnectTimeout=$ConnectTimeoutSeconds" $alias "printf '%s' '$encoded' | base64 -d | /bin/sh" 2>&1 | Out-String).Trim()
  }

  $statusLine = ($out -split "`r?`n" | Where-Object { $_ -match '^STATUS=' } | Select-Object -Last 1)
  if (-not $statusLine) {
    $summary = if ($LASTEXITCODE -ne 0) { "unreachable (exit=$LASTEXITCODE)" } else { "unknown ($out)" }
  } else {
    $summary = $statusLine -replace '^STATUS=', ''
  }

  $results += [pscustomobject]@{
    Node = $name
    Alias = $alias
    Platform = $platform
    Result = $summary
  }
}

$results | Format-Table -AutoSize

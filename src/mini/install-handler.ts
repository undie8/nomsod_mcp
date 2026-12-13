import { createReadStream, readFileSync, statSync } from "node:fs";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { URL } from "node:url";
import { z } from "zod";
import { applyMiniSecurityHeaders } from "./mini-oauth-helpers.js";
import { sendMiniJson } from "./server-helpers.js";

export const MINI_AGENT_BUNDLE_FILENAME = "agent-bundle.tgz";
export const MINI_AGENT_MANIFEST_FILENAME = "manifest.json";
const MAX_AGENT_BUNDLE_BYTES = 64 * 1024 * 1024;
const UNSAFE_ORIGIN_CHARS_RE = /['"`$\\\r\n\u0000-\u001f\u007f]/;

export const MiniAgentBundleManifestSchema = z
  .object({
    agentVersion: z.string().min(1).max(64),
    minAgentVersion: z.string().min(1).max(64),
    nodeMinVersion: z.string().min(1).max(16),
    filename: z.literal(MINI_AGENT_BUNDLE_FILENAME),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().positive().max(MAX_AGENT_BUNDLE_BYTES),
    builtAt: z.string().min(1).max(64)
  })
  .strict();

export type MiniAgentBundleManifest = z.infer<typeof MiniAgentBundleManifestSchema>;

export interface MiniInstallHandlerContext {
  readonly miniPublicUrl: string;
  readonly minAgentVersion: string;
  readonly agentBundleDir?: string;
  readonly getAgentBundleManifest: () => MiniAgentBundleManifest | null;
}

function normalizeMiniPublicOrigin(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("miniPublicUrl must use http: or https:");
  }
  if (UNSAFE_ORIGIN_CHARS_RE.test(parsed.origin)) {
    throw new Error("miniPublicUrl contains disallowed characters");
  }
  return parsed.origin;
}

/**
 * Synchronously validates `manifest.json` and verifies `agent-bundle.tgz` exists with the
 * declared byte length inside `bundleDir`. Fails closed (`null`) if absent, symlinked, or invalid.
 */
export function readMiniAgentBundleManifestSync(
  bundleDir: string | undefined
): MiniAgentBundleManifest | null {
  if (!bundleDir || !bundleDir.trim()) return null;
  const resolvedDir = path.resolve(bundleDir);
  const manifestPath = path.join(resolvedDir, MINI_AGENT_MANIFEST_FILENAME);
  const bundlePath = path.join(resolvedDir, MINI_AGENT_BUNDLE_FILENAME);
  try {
    const raw = readFileSync(manifestPath, "utf8");
    const parsed = MiniAgentBundleManifestSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const bundleStat = statSync(bundlePath);
    if (!bundleStat.isFile() || bundleStat.size !== parsed.data.sizeBytes) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Renders the Windows PowerShell 5.1+ user-scope installer script for Nomsod Mini Agent.
 * Reads the enrollment token exclusively from `$env:NOMSOD_MINI_ENROLL_TOKEN` or secure stdin
 * (never positional or named command-line parameters).
 */
export function renderMiniWindowsInstallerPs1(miniPublicUrl: string): string {
  const origin = normalizeMiniPublicOrigin(miniPublicUrl);
  return [
    "#Requires -Version 5.1",
    "[CmdletBinding()]",
    "param(",
    "  [string]$InstallDir = '',",
    "  [string]$DeviceName = '',",
    "  [switch]$Yes,",
    "  [switch]$NoAutostart",
    ")",
    "",
    "Set-StrictMode -Version Latest",
    "$ErrorActionPreference = 'Stop'",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol",
    "",
    `$MiniBaseUrl = '${origin}'`,
    "$DefaultAccessMode = 'managed'",
    "",
    "function Read-EnrollTokenSecure {",
    "  $fromEnv = [Environment]::GetEnvironmentVariable('NOMSOD_MINI_ENROLL_TOKEN', 'Process')",
    "  if (-not [string]::IsNullOrWhiteSpace($fromEnv)) {",
    "    return $fromEnv.Trim()",
    "  }",
    "  $sec = Read-Host -Prompt 'Enter one-time enrollment token (nme_...)' -AsSecureString",
    "  $ptr = [IntPtr]::Zero",
    "  try {",
    "    $ptr = [System.Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($sec)",
    "    return ([System.Runtime.InteropServices.Marshal]::PtrToStringUni($ptr)).Trim()",
    "  } finally {",
    "    if ($ptr -ne [IntPtr]::Zero) {",
    "      [System.Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr)",
    "    }",
    "  }",
    "}",
    "",
    "function Assert-Node22 {",
    "  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue",
    "  if ($null -eq $nodeCmd) {",
    "    throw 'Node.js 22 or newer is required on PATH. Install Node.js 22+ and re-run.'",
    "  }",
    "  $verText = (& $nodeCmd.Source -v).Trim()",
    "  if ($verText -notmatch '^v(\\d+)\\.') {",
    "    throw \"Unable to parse Node.js version: $verText\"",
    "  }",
    "  $major = [int]$Matches[1]",
    "  if ($major -lt 22) {",
    "    throw \"Node.js >= 22 is required (found $verText).\"",
    "  }",
    "  return $nodeCmd.Source",
    "}",
    "",
    "function Set-CurrentUserOnlyAcl([string]$TargetPath) {",
    "  $account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
    "  & icacls.exe $TargetPath /inheritance:r /grant:r \"${account}:(R,W)\" | Out-Null",
    "  if ($LASTEXITCODE -ne 0) {",
    "    throw \"Failed to restrict ACL on $TargetPath (icacls exit $LASTEXITCODE).\"",
    "  }",
    "}",
    "",
    "function Format-DotEnvValue([string]$Value) {",
    "  $clean = $Value -replace \"[`r`n]\", ''",
    "  return $clean",
    "}",
    "",
    "Write-Host ''",
    "Write-Host '=== Nomsod Mini Agent Installer (Windows, per-user) ==='",
    "Write-Host \"Target gateway : $MiniBaseUrl\"",
    "Write-Host \"Default access : accessMode = `\"$DefaultAccessMode`\"\"",
    "Write-Host 'Notice         : By continuing, this device will enroll into your Nomsod Mini cluster.'",
    "Write-Host '                 Clusters start in \"managed\" accessMode; you can switch to \"on-demand\"'",
    "Write-Host \"                 or `\"disabled`\" anytime in $MiniBaseUrl/portal.\"",
    "Write-Host ''",
    "",
    "if (-not $Yes -and $env:NOMSOD_MINI_CONSENT -ne 'YES') {",
    "  $confirm = Read-Host -Prompt 'Type YES to confirm enrollment and continue'",
    "  if ($confirm -ne 'YES') {",
    "    Write-Host 'Installation cancelled.'",
    "    exit 1",
    "  }",
    "}",
    "",
    "$nodeExe = Assert-Node22",
    "$tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue",
    "if ($null -eq $tarCmd) {",
    "  throw 'tar.exe is required to extract agent-bundle.tgz.'",
    "}",
    "",
    "if ([string]::IsNullOrWhiteSpace($InstallDir)) {",
    "  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {",
    "    throw 'LOCALAPPDATA is not set; pass -InstallDir explicitly.'",
    "  }",
    "  $InstallDir = Join-Path $env:LOCALAPPDATA 'NomsodMini'",
    "}",
    "if ([string]::IsNullOrWhiteSpace($DeviceName)) {",
    "  $DeviceName = $env:COMPUTERNAME",
    "}",
    "$DeviceName = $DeviceName.Trim()",
    "if ($DeviceName.Length -gt 80) {",
    "  $DeviceName = $DeviceName.Substring(0, 80)",
    "}",
    "",
    "$enrollToken = Read-EnrollTokenSecure",
    "if ([string]::IsNullOrWhiteSpace($enrollToken) -or -not $enrollToken.StartsWith('nme_')) {",
    "  throw 'Invalid enrollment token: expected a token starting with nme_.'",
    "}",
    "",
    "$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('nomsod-mini-install-' + [Guid]::NewGuid().ToString('N'))",
    "New-Item -ItemType Directory -Path $stageDir -Force | Out-Null",
    "try {",
    "  Write-Host 'Fetching agent bundle manifest...'",
    "  $manifest = Invoke-RestMethod -Method Get -Uri \"$MiniBaseUrl/install/manifest.json\"",
    "  if ([string]::IsNullOrWhiteSpace($manifest.sha256) -or $manifest.filename -ne 'agent-bundle.tgz') {",
    "    throw 'Received invalid manifest.json from Mini server.'",
    "  }",
    "  $bundleFile = Join-Path $stageDir 'agent-bundle.tgz'",
    "  Write-Host \"Downloading agent-bundle.tgz ($($manifest.agentVersion))...\"",
    "  Invoke-WebRequest -Method Get -Uri \"$MiniBaseUrl/install/agent-bundle.tgz\" -OutFile $bundleFile -UseBasicParsing",
    "  $actualHash = (Get-FileHash -Path $bundleFile -Algorithm SHA256).Hash.ToLowerInvariant()",
    "  $expectedHash = ([string]$manifest.sha256).ToLowerInvariant()",
    "  if ($actualHash -ne $expectedHash) {",
    "    throw \"SHA-256 verification failed: expected $expectedHash, got $actualHash.\"",
    "  }",
    "  Write-Host 'SHA-256 verified.'",
    "",
    "  $extractDir = Join-Path $stageDir 'unpacked'",
    "  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null",
    "  & $tarCmd.Source -xzf $bundleFile -C $extractDir",
    "  if ($LASTEXITCODE -ne 0) {",
    "    throw \"Failed to extract agent-bundle.tgz (tar exit $LASTEXITCODE).\"",
    "  }",
    "  if (-not (Test-Path (Join-Path $extractDir 'agent-bundle.mjs'))) {",
    "    throw 'Extracted archive is missing agent-bundle.mjs.'",
    "  }",
    "",
    "  $rawSlug = ($DeviceName.ToLowerInvariant() -replace '[^a-z0-9._-]', '-').Trim('-')",
    "  if ([string]::IsNullOrWhiteSpace($rawSlug)) { $rawSlug = 'win-device' }",
    "  if ($rawSlug.Length -gt 40) { $rawSlug = $rawSlug.Substring(0, 40) }",
    "  $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)",
    "  $innerDeviceId = \"${rawSlug}-${suffix}\"",
    "",
    "  $bootstrapPayload = @{",
    "    enrollToken = $enrollToken",
    "    innerDeviceId = $innerDeviceId",
    "    displayName = $DeviceName",
    "    platform = 'win32'",
    "  } | ConvertTo-Json -Compress",
    "  $enrollToken = ''",
    "  [Environment]::SetEnvironmentVariable('NOMSOD_MINI_ENROLL_TOKEN', $null, 'Process')",
    "",
    "  Write-Host 'Redeeming one-time enrollment token...'",
    "  $enrolled = Invoke-RestMethod -Method Post -Uri \"$MiniBaseUrl/enroll/bootstrap\" -ContentType 'application/json; charset=utf-8' -Body $bootstrapPayload",
    "  $bootstrapPayload = ''",
    "  if ([string]::IsNullOrWhiteSpace($enrolled.deviceToken) -or [string]::IsNullOrWhiteSpace($enrolled.gatewayUrl)) {",
    "    throw 'Enrollment bootstrap returned an incomplete response.'",
    "  }",
    "",
    "  $appDir = Join-Path $InstallDir 'app'",
    "  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null",
    "  if (Test-Path $appDir) {",
    "    Remove-Item -Path $appDir -Recurse -Force",
    "  }",
    "  Move-Item -Path $extractDir -Destination $appDir",
    "",
    "  $identityPath = Join-Path $InstallDir 'device.json'",
    "  $identityJson = @{",
    "    deviceId = [string]$enrolled.innerDeviceId",
    "    deviceToken = [string]$enrolled.deviceToken",
    "    displayName = $DeviceName",
    "  } | ConvertTo-Json -Depth 4",
    "  [System.IO.File]::WriteAllText($identityPath, $identityJson, (New-Object System.Text.UTF8Encoding($false)))",
    "  Set-CurrentUserOnlyAcl $identityPath",
    "",
    "  $envPath = Join-Path $appDir '.env'",
    "  $envLines = @(",
    "    'NOMSOD_MINI_MODE=1'",
    "    ('NOMSOD_GATEWAY_WS=' + (Format-DotEnvValue ([string]$enrolled.gatewayUrl)))",
    "    ('NOMSOD_IDENTITY_PATH=' + (Format-DotEnvValue $identityPath))",
    "    ('NOMSOD_DEVICE_NAME=' + (Format-DotEnvValue $DeviceName))",
    "    'NOMSOD_AGENT_INSTALL_ROLE=agent'",
    "    'NOMSOD_SSH_MESH_ENABLED=0'",
    "    'NOMSOD_ALLOW_AUTOLOGON=0'",
    "    'NOMSOD_CDP_AUTO_ENABLE=0'",
    "  )",
    "  [System.IO.File]::WriteAllText($envPath, ($envLines -join \"`n\") + \"`n\", (New-Object System.Text.UTF8Encoding($false)))",
    "  Set-CurrentUserOnlyAcl $envPath",
    "",
    "  $launcherPath = Join-Path $InstallDir 'start-agent.cmd'",
    "  $launcherBody = \"@echo off`r`ncd /d `\"$appDir`\"`r`n`\"$nodeExe`\" `\"$appDir\\agent-bundle.mjs`\"`r`n\"",
    "  [System.IO.File]::WriteAllText($launcherPath, $launcherBody, [System.Text.Encoding]::ASCII)",
    "",
    "  if (-not $NoAutostart) {",
    "    $runKey = 'HKCU:\\Software\\Microsoft\\CurrentVersion\\Run'",
    "    if (-not (Test-Path $runKey)) {",
    "      New-Item -Path $runKey -Force | Out-Null",
    "    }",
    "    $cmdValue = \"`\"$launcherPath`\"\"",
    "    Set-ItemProperty -Path $runKey -Name 'NomsodMiniAgent' -Value $cmdValue",
    "  }",
    "",
    "  Write-Host ''",
    "  Write-Host 'Nomsod Mini Agent installed successfully.'",
    "  Write-Host \"Cluster ID   : $($enrolled.clusterId)\"",
    "  Write-Host \"Device ID    : $($enrolled.innerDeviceId)\"",
    "  Write-Host \"Access mode  : $($enrolled.accessMode)\"",
    "  Write-Host \"Install path : $InstallDir\"",
    "  Write-Host \"Start now    : & '$launcherPath'\"",
    "} finally {",
    "  $enrollToken = ''",
    "  [Environment]::SetEnvironmentVariable('NOMSOD_MINI_ENROLL_TOKEN', $null, 'Process')",
    "  if (Test-Path $stageDir) {",
    "    Remove-Item -Path $stageDir -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    ""
  ].join("\n");
}

/**
 * Renders the POSIX `#!/bin/sh` (`set -eu`, zero bashisms) installer script for macOS/Linux.
 * Reads the enrollment token exclusively from `$NOMSOD_MINI_ENROLL_TOKEN` or stdin/TTY.
 */
export function renderMiniUnixInstallerSh(miniPublicUrl: string): string {
  const origin = normalizeMiniPublicOrigin(miniPublicUrl);
  return [
    "#!/bin/sh",
    "set -eu",
    "",
    `MINI_BASE_URL='${origin}'`,
    "DEFAULT_ACCESS_MODE='managed'",
    "INSTALL_DIR=\"${HOME:-}/.local/share/nomsod-mini\"",
    "DEVICE_NAME=\"\"",
    "AUTO_YES=0",
    "NO_AUTOSTART=0",
    "",
    "while [ $# -gt 0 ]; do",
    "  case \"$1\" in",
    "    nme_*)",
    "      echo 'Error: do not pass the enrollment token as a CLI argument. Use NOMSOD_MINI_ENROLL_TOKEN or enter it when prompted.' >&2",
    "      exit 2",
    "      ;;",
    "    --dir)",
    "      [ $# -ge 2 ] || { echo 'Error: --dir requires a path' >&2; exit 2; }",
    "      INSTALL_DIR=\"$2\"",
    "      shift 2",
    "      ;;",
    "    --name)",
    "      [ $# -ge 2 ] || { echo 'Error: --name requires a value' >&2; exit 2; }",
    "      DEVICE_NAME=\"$2\"",
    "      shift 2",
    "      ;;",
    "    --yes)",
    "      AUTO_YES=1",
    "      shift",
    "      ;;",
    "    --no-autostart)",
    "      NO_AUTOSTART=1",
    "      shift",
    "      ;;",
    "    --token*)",
    "      echo 'Error: --token is disabled so secrets never appear in process arguments. Use NOMSOD_MINI_ENROLL_TOKEN or stdin.' >&2",
    "      exit 2",
    "      ;;",
    "    *)",
    "      echo \"Error: unknown argument: $1\" >&2",
    "      exit 2",
    "      ;;",
    "  esac",
    "done",
    "",
    "if [ -z \"$INSTALL_DIR\" ] || [ \"$INSTALL_DIR\" = '/.local/share/nomsod-mini' ]; then",
    "  echo 'Error: HOME is not set; pass --dir <path> explicitly.' >&2",
    "  exit 1",
    "fi",
    "",
    "if [ -z \"$DEVICE_NAME\" ]; then",
    "  DEVICE_NAME=\"$(hostname 2>/dev/null || echo unix-device)\"",
    "fi",
    "",
    "printf '\\n=== Nomsod Mini Agent Installer (Unix, user-scope) ===\\n'",
    "printf 'Target gateway : %s\\n' \"$MINI_BASE_URL\"",
    "printf 'Default access : accessMode = \"%s\"\\n' \"$DEFAULT_ACCESS_MODE\"",
    "printf 'Notice         : By continuing, this device will enroll into your Nomsod Mini cluster.\\n'",
    "printf '                 Clusters start in \"managed\" accessMode; you can switch to \"on-demand\"\\n'",
    "printf '                 or \"disabled\" anytime in %s/portal.\\n\\n' \"$MINI_BASE_URL\"",
    "",
    "if [ \"$AUTO_YES\" -ne 1 ] && [ \"${NOMSOD_MINI_CONSENT:-}\" != 'YES' ]; then",
    "  printf 'Type YES to confirm enrollment and continue: '",
    "  if ! IFS= read -r CONFIRM; then",
    "    echo 'Installation cancelled.' >&2",
    "    exit 1",
    "  fi",
    "  if [ \"$CONFIRM\" != 'YES' ]; then",
    "    echo 'Installation cancelled.'",
    "    exit 1",
    "  fi",
    "fi",
    "",
    "NODE_BIN=\"$(command -v node || true)\"",
    "if [ -z \"$NODE_BIN\" ]; then",
    "  echo 'Error: Node.js 22 or newer is required on PATH.' >&2",
    "  exit 1",
    "fi",
    "NODE_VER=\"$(\"$NODE_BIN\" -v)\"",
    "NODE_MAJOR=\"$(printf '%s' \"$NODE_VER\" | sed 's/^v//; s/\\..*$//')\"",
    "case \"$NODE_MAJOR\" in",
    "  ''|*[!0-9]*)",
    "    echo \"Error: unable to parse Node.js version: $NODE_VER\" >&2",
    "    exit 1",
    "    ;;",
    "esac",
    "if [ \"$NODE_MAJOR\" -lt 22 ]; then",
    "  echo \"Error: Node.js >= 22 is required (found $NODE_VER).\" >&2",
    "  exit 1",
    "fi",
    "",
    "command -v curl >/dev/null 2>&1 || { echo 'Error: curl is required.' >&2; exit 1; }",
    "command -v tar >/dev/null 2>&1 || { echo 'Error: tar is required.' >&2; exit 1; }",
    "",
    "ENROLL_TOKEN=\"${NOMSOD_MINI_ENROLL_TOKEN:-}\"",
    "if [ -z \"$ENROLL_TOKEN\" ]; then",
    "  if [ -r /dev/tty ]; then",
    "    printf 'Enter one-time enrollment token (nme_...): ' >/dev/tty",
    "    OLD_STTY=\"$(stty -g </dev/tty 2>/dev/null || true)\"",
    "    if [ -n \"$OLD_STTY\" ]; then",
    "      stty -echo </dev/tty 2>/dev/null || true",
    "    fi",
    "    IFS= read -r ENROLL_TOKEN </dev/tty || ENROLL_TOKEN=''",
    "    if [ -n \"$OLD_STTY\" ]; then",
    "      stty \"$OLD_STTY\" </dev/tty 2>/dev/null || true",
    "    fi",
    "    printf '\\n' >/dev/tty",
    "  else",
    "    IFS= read -r ENROLL_TOKEN || ENROLL_TOKEN=''",
    "  fi",
    "fi",
    "case \"$ENROLL_TOKEN\" in",
    "  nme_*)",
    "    ;;",
    "  *)",
    "    echo 'Error: invalid enrollment token; expected prefix nme_.' >&2",
    "    exit 1",
    "    ;;",
    "esac",
    "",
    "umask 077",
    "STAGE_DIR=\"$(mktemp -d \"${TMPDIR:-/tmp}/nomsod-mini-install.XXXXXX\")\"",
    "cleanup() {",
    "  ENROLL_TOKEN=''",
    "  unset NOMSOD_MINI_ENROLL_TOKEN || true",
    "  rm -rf \"$STAGE_DIR\"",
    "}",
    "trap cleanup EXIT INT TERM",
    "",
    "MANIFEST_FILE=\"$STAGE_DIR/manifest.json\"",
    "BUNDLE_FILE=\"$STAGE_DIR/agent-bundle.tgz\"",
    "echo 'Fetching agent bundle manifest...'",
    "curl -fsSL \"${MINI_BASE_URL}/install/manifest.json\" -o \"$MANIFEST_FILE\"",
    "EXPECTED_SHA=\"$(\"$NODE_BIN\" -e 'const fs=require(\"node:fs\");const m=JSON.parse(fs.readFileSync(process.argv[1],\"utf8\"));if(m.filename!==\"agent-bundle.tgz\"||!/^[a-f0-9]{64}$/.test(m.sha256||\"\"))process.exit(1);process.stdout.write(m.sha256);' \"$MANIFEST_FILE\")\"",
    "AGENT_VER=\"$(\"$NODE_BIN\" -e 'const fs=require(\"node:fs\");const m=JSON.parse(fs.readFileSync(process.argv[1],\"utf8\"));process.stdout.write(String(m.agentVersion||\"unknown\"));' \"$MANIFEST_FILE\")\"",
    "",
    "printf 'Downloading agent-bundle.tgz (%s)...\\n' \"$AGENT_VER\"",
    "curl -fsSL \"${MINI_BASE_URL}/install/agent-bundle.tgz\" -o \"$BUNDLE_FILE\"",
    "",
    "if command -v sha256sum >/dev/null 2>&1; then",
    "  ACTUAL_SHA=\"$(sha256sum \"$BUNDLE_FILE\" | awk '{print $1}')\"",
    "elif command -v shasum >/dev/null 2>&1; then",
    "  ACTUAL_SHA=\"$(shasum -a 256 \"$BUNDLE_FILE\" | awk '{print $1}')\"",
    "else",
    "  echo 'Error: neither sha256sum nor shasum is installed; refusing unverified download.' >&2",
    "  exit 1",
    "fi",
    "if [ \"$ACTUAL_SHA\" != \"$EXPECTED_SHA\" ]; then",
    "  echo \"Error: SHA-256 verification failed (expected $EXPECTED_SHA, got $ACTUAL_SHA).\" >&2",
    "  exit 1",
    "fi",
    "echo 'SHA-256 verified.'",
    "",
    "UNPACK_DIR=\"$STAGE_DIR/unpacked\"",
    "mkdir -p \"$UNPACK_DIR\"",
    "tar -xzf \"$BUNDLE_FILE\" -C \"$UNPACK_DIR\"",
    "if [ ! -f \"$UNPACK_DIR/agent-bundle.mjs\" ]; then",
    "  echo 'Error: extracted archive is missing agent-bundle.mjs.' >&2",
    "  exit 1",
    "fi",
    "",
    "REQ_FILE=\"$STAGE_DIR/enroll-req.json\"",
    "RESP_FILE=\"$STAGE_DIR/enroll-resp.json\"",
    "printf '%s' \"$ENROLL_TOKEN\" | \"$NODE_BIN\" -e '",
    "  const fs = require(\"node:fs\");",
    "  const crypto = require(\"node:crypto\");",
    "  const token = fs.readFileSync(0, \"utf8\").trim();",
    "  const rawName = (process.argv[1] || \"unix-device\").trim().slice(0, 80) || \"unix-device\";",
    "  const slug = rawName.toLowerCase().replace(/[^a-z0-9._-]/g, \"-\").replace(/^-+|-+$/g, \"\").slice(0, 40) || \"unix-device\";",
    "  const innerDeviceId = slug + \"-\" + crypto.randomBytes(4).toString(\"hex\");",
    "  fs.writeFileSync(process.argv[2], JSON.stringify({ enrollToken: token, innerDeviceId, displayName: rawName, platform: process.platform }), { mode: 0o600 });",
    "' \"$DEVICE_NAME\" \"$REQ_FILE\"",
    "ENROLL_TOKEN=''",
    "unset NOMSOD_MINI_ENROLL_TOKEN || true",
    "",
    "echo 'Redeeming one-time enrollment token...'",
    "curl -fsSL -X POST -H 'content-type: application/json; charset=utf-8' --data-binary \"@${REQ_FILE}\" \"${MINI_BASE_URL}/enroll/bootstrap\" -o \"$RESP_FILE\"",
    "rm -f \"$REQ_FILE\"",
    "",
    "APP_DIR=\"$INSTALL_DIR/app\"",
    "mkdir -p \"$INSTALL_DIR\"",
    "rm -rf \"$APP_DIR\"",
    "mv \"$UNPACK_DIR\" \"$APP_DIR\"",
    "",
    "IDENTITY_PATH=\"$INSTALL_DIR/device.json\"",
    "ENV_PATH=\"$APP_DIR/.env\"",
    "\"$NODE_BIN\" -e '",
    "  const fs = require(\"node:fs\");",
    "  const resp = JSON.parse(fs.readFileSync(process.argv[1], \"utf8\"));",
    "  const displayName = (process.argv[2] || \"unix-device\").replace(/[\\r\\n]/g, \"\").trim().slice(0, 80) || \"unix-device\";",
    "  const identityPath = process.argv[3];",
    "  const envPath = process.argv[4];",
    "  if (!resp.deviceToken || !resp.gatewayUrl || !resp.innerDeviceId) process.exit(1);",
    "  fs.writeFileSync(identityPath, JSON.stringify({ deviceId: resp.innerDeviceId, deviceToken: resp.deviceToken, displayName }, null, 2) + \"\\n\", { mode: 0o600 });",
    "  const clean = v => String(v).replace(/[\\r\\n]/g, \"\");",
    "  const lines = [",
    "    \"NOMSOD_MINI_MODE=1\",",
    "    \"NOMSOD_GATEWAY_WS=\" + clean(resp.gatewayUrl),",
    "    \"NOMSOD_IDENTITY_PATH=\" + clean(identityPath),",
    "    \"NOMSOD_DEVICE_NAME=\" + clean(displayName),",
    "    \"NOMSOD_AGENT_INSTALL_ROLE=agent\",",
    "    \"NOMSOD_SSH_MESH_ENABLED=0\",",
    "    \"NOMSOD_ALLOW_AUTOLOGON=0\",",
    "    \"NOMSOD_CDP_AUTO_ENABLE=0\"",
    "  ];",
    "  fs.writeFileSync(envPath, lines.join(\"\\n\") + \"\\n\", { mode: 0o600 });",
    "  console.log(\"Cluster ID   : \" + resp.clusterId);",
    "  console.log(\"Device ID    : \" + resp.innerDeviceId);",
    "  console.log(\"Access mode  : \" + resp.accessMode);",
    "' \"$RESP_FILE\" \"$DEVICE_NAME\" \"$IDENTITY_PATH\" \"$ENV_PATH\"",
    "chmod 600 \"$IDENTITY_PATH\" \"$ENV_PATH\"",
    "rm -f \"$RESP_FILE\"",
    "",
    "START_SCRIPT=\"$INSTALL_DIR/start-agent.sh\"",
    "cat > \"$START_SCRIPT\" <<EOF",
    "#!/bin/sh",
    "set -eu",
    "cd \"$APP_DIR\"",
    "exec \"$NODE_BIN\" \"$APP_DIR/agent-bundle.mjs\"",
    "EOF",
    "chmod 700 \"$START_SCRIPT\"",
    "",
    "if [ \"$NO_AUTOSTART\" -ne 1 ]; then",
    "  OS_NAME=\"$(uname -s 2>/dev/null || echo unknown)\"",
    "  if [ \"$OS_NAME\" = 'Darwin' ] && [ -n \"${HOME:-}\" ]; then",
    "    PLIST_DIR=\"$HOME/Library/LaunchAgents\"",
    "    PLIST_PATH=\"$PLIST_DIR/net.nomsod.mini.agent.plist\"",
    "    mkdir -p \"$PLIST_DIR\"",
    "    cat > \"$PLIST_PATH\" <<EOF",
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
    "<plist version=\"1.0\"><dict>",
    "  <key>Label</key><string>net.nomsod.mini.agent</string>",
    "  <key>ProgramArguments</key><array><string>$START_SCRIPT</string></array>",
    "  <key>WorkingDirectory</key><string>$APP_DIR</string>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "</dict></plist>",
    "EOF",
    "    printf 'LaunchAgent  : %s (load via launchctl bootstrap gui/$(id -u) \"%s\")\\n' \"$PLIST_PATH\" \"$PLIST_PATH\"",
    "  elif [ \"$OS_NAME\" = 'Linux' ] && [ -n \"${HOME:-}\" ]; then",
    "    UNIT_DIR=\"$HOME/.config/systemd/user\"",
    "    UNIT_PATH=\"$UNIT_DIR/nomsod-mini-agent.service\"",
    "    mkdir -p \"$UNIT_DIR\"",
    "    cat > \"$UNIT_PATH\" <<EOF",
    "[Unit]",
    "Description=Nomsod Mini Agent",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=$APP_DIR",
    "ExecStart=$START_SCRIPT",
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "EOF",
    "    printf 'systemd unit : %s (enable via systemctl --user enable --now nomsod-mini-agent.service)\\n' \"$UNIT_PATH\"",
    "  fi",
    "fi",
    "",
    "printf 'Install path : %s\\n' \"$INSTALL_DIR\"",
    "printf 'Start now    : \"%s\"\\n' \"$START_SCRIPT\"",
    ""
  ].join("\n");
}

function sendTextScript(
  req: IncomingMessage,
  res: ServerResponse,
  contentType: string,
  filename: string,
  body: string
): void {
  applyMiniSecurityHeaders(res);
  res.setHeader("content-type", contentType);
  res.setHeader("content-disposition", `inline; filename="${filename}"`);
  res.setHeader("content-length", String(Buffer.byteLength(body, "utf8")));
  res.statusCode = 200;
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

/**
 * Returns the HTTP handler mounted at `/install/*` on the `mini.nomsod.net` public origin.
 */
export function createMiniInstallHandler(): (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: MiniInstallHandlerContext
) => Promise<void> {
  return async (req, res, url, ctx) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendMiniJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, HEAD" });
      return;
    }

    if (url.pathname === "/install/windows.ps1") {
      const script = renderMiniWindowsInstallerPs1(ctx.miniPublicUrl);
      sendTextScript(req, res, "text/plain; charset=utf-8", "install-nomsod-mini.ps1", script);
      return;
    }

    if (url.pathname === "/install/unix.sh") {
      const script = renderMiniUnixInstallerSh(ctx.miniPublicUrl);
      sendTextScript(req, res, "text/x-shellscript; charset=utf-8", "install-nomsod-mini.sh", script);
      return;
    }

    if (url.pathname === "/install/manifest.json") {
      const manifest = ctx.getAgentBundleManifest();
      if (!manifest) {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }
      if (req.method === "HEAD") {
        const body = JSON.stringify(manifest);
        applyMiniSecurityHeaders(res);
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("content-length", String(Buffer.byteLength(body, "utf8")));
        res.statusCode = 200;
        res.end();
        return;
      }
      sendMiniJson(res, 200, manifest);
      return;
    }

    if (url.pathname === "/install/agent-bundle.tgz") {
      const manifest = ctx.getAgentBundleManifest();
      if (!manifest || !ctx.agentBundleDir) {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }
      const resolvedDir = path.resolve(ctx.agentBundleDir);
      const bundlePath = path.join(resolvedDir, MINI_AGENT_BUNDLE_FILENAME);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(bundlePath);
      } catch {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== manifest.sizeBytes) {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }

      applyMiniSecurityHeaders(res);
      res.setHeader("content-type", "application/gzip");
      res.setHeader("content-disposition", `attachment; filename="${MINI_AGENT_BUNDLE_FILENAME}"`);
      res.setHeader("content-length", String(stat.size));
      res.setHeader("etag", `"${manifest.sha256}"`);
      res.statusCode = 200;
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await new Promise<void>(resolve => {
        const stream = createReadStream(bundlePath);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendMiniJson(res, 500, { error: "bundle_read_failed" });
          } else {
            res.destroy();
          }
          resolve();
        });
        res.on("close", () => {
          stream.destroy();
          resolve();
        });
        res.on("finish", () => resolve());
        stream.pipe(res);
      });
      return;
    }

    sendMiniJson(res, 404, { error: "not_found" });
  };
}

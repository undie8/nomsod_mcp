import type { DashboardDeviceInventoryItem, DashboardDeviceRoleResult } from "./dashboard-types.js";

export interface RoleProbeOutput {
  installRoot: string | null;
  hasInstaller: boolean;
  hasEnv: boolean;
  hasOAuthClientId: boolean;
  hasClusterSecret: boolean;
  hasCloudflared: boolean;
}

export interface ShellExecResponse {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
}

export interface DeviceRoleSwitcherDeps {
  listInventory: () => Promise<DashboardDeviceInventoryItem[]>;
  execOnDevice: (
    deviceId: string,
    command: string,
    timeoutMs: number,
    shell?: string
  ) => Promise<ShellExecResponse>;
  setRegistryNodeRole: (deviceId: string, role: "cluster" | "agent") => Promise<void>;
  getLocalDeviceId?: () => string | null | undefined;
}

const WIN_PROBE_COMMAND = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$candidates = @(",
  "  (Join-Path $env:LOCALAPPDATA 'Nomsod MCP'),",
  "  'D:\\Projects\\nomsod mcp',",
  "  'C:\\Projects\\nomsod mcp',",
  "  (Join-Path $env:USERPROFILE 'Projects\\nomsod mcp')",
  ")",
  "$found = $null",
  "foreach ($dir in $candidates) {",
  "  if ($dir -and (Test-Path -LiteralPath (Join-Path $dir 'scripts\\windows\\install.ps1'))) {",
  "    if (Test-Path -LiteralPath (Join-Path $dir '.env')) { $found = $dir; break }",
  "    if (-not $found) { $found = $dir }",
  "  }",
  "}",
  "$envPath = if ($found) { Join-Path $found '.env' } else { '' }",
  "$hasEnv = [bool]($envPath -and (Test-Path -LiteralPath $envPath))",
  "$hasOAuth = $false; $hasSecret = $false",
  "if ($hasEnv) {",
  "  $lines = Get-Content -LiteralPath $envPath",
  "  foreach ($line in $lines) {",
  "    if ($line -match '^\\s*NOMSOD_OAUTH_CLIENT_ID\\s*=\\s*(.+)$') {",
  "      $v = $Matches[1].Trim().Trim('\"').Trim(\"'\")",
  "      if ($v.Length -gt 8 -and $v -notmatch 'placeholder|changeme|example') { $hasOAuth = $true }",
  "    }",
  "    if ($line -match '^\\s*NOMSOD_CLUSTER_SECRET\\s*=\\s*(.+)$') {",
  "      $v = $Matches[1].Trim().Trim('\"').Trim(\"'\")",
  "      if ($v.Length -gt 8 -and $v -notmatch 'placeholder|changeme|example') { $hasSecret = $true }",
  "    }",
  "  }",
  "}",
  "$hasCf = [bool]((Get-Command cloudflared -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe') -or (Test-Path -LiteralPath 'C:\\Program Files\\cloudflared\\cloudflared.exe'))",
  "@{ installRoot = $found; hasInstaller = [bool]$found; hasEnv = $hasEnv; hasOAuthClientId = $hasOAuth; hasClusterSecret = $hasSecret; hasCloudflared = $hasCf } | ConvertTo-Json -Compress"
].join("\n");

const DARWIN_PROBE_COMMAND = [
  "found=''",
  "for dir in \"$HOME/Library/Application Support/Nomsod MCP\" \"$HOME/Project/nomsod mcp\" \"$HOME/Projects/nomsod mcp\"; do",
  "  if [ -f \"$dir/scripts/macos/install.sh\" ]; then",
  "    if [ -f \"$dir/.env\" ]; then found=\"$dir\"; break; fi",
  "    if [ -z \"$found\" ]; then found=\"$dir\"; fi",
  "  fi",
  "done",
  "has_env=false; has_oauth=false; has_secret=false; has_cf=false",
  "if [ -n \"$found\" ] && [ -f \"$found/.env\" ]; then",
  "  has_env=true",
  "  grep -Eq '^[[:space:]]*NOMSOD_OAUTH_CLIENT_ID[[:space:]]*=[[:space:]]*[^[:space:]#]{9,}' \"$found/.env\" && has_oauth=true || true",
  "  grep -Eq '^[[:space:]]*NOMSOD_CLUSTER_SECRET[[:space:]]*=[[:space:]]*[^[:space:]#]{9,}' \"$found/.env\" && has_secret=true || true",
  "fi",
  "if command -v cloudflared >/dev/null 2>&1 || [ -x /opt/homebrew/bin/cloudflared ] || [ -x /usr/local/bin/cloudflared ]; then has_cf=true; fi",
  "esc_found=$(printf '%s' \"$found\" | sed 's/\\\\/\\\\\\\\/g; s/\"/\\\\\"/g')",
  "if [ -n \"$found\" ]; then root_json=\"\\\"$esc_found\\\"\"; has_inst=true; else root_json='null'; has_inst=false; fi",
  "printf '{\"installRoot\":%s,\"hasInstaller\":%s,\"hasEnv\":%s,\"hasOAuthClientId\":%s,\"hasClusterSecret\":%s,\"hasCloudflared\":%s}\\n' \"$root_json\" \"$has_inst\" \"$has_env\" \"$has_oauth\" \"$has_secret\" \"$has_cf\""
].join("\n");

function parseProbeJson(stdout: string): RoleProbeOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const start = trimmed.lastIndexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    return {
      installRoot: typeof obj.installRoot === "string" && obj.installRoot.trim() ? obj.installRoot.trim() : null,
      hasInstaller: obj.hasInstaller === true,
      hasEnv: obj.hasEnv === true,
      hasOAuthClientId: obj.hasOAuthClientId === true,
      hasClusterSecret: obj.hasClusterSecret === true,
      hasCloudflared: obj.hasCloudflared === true
    };
  } catch {
    return null;
  }
}

function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function shSingleQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

function buildDetachedSwitchCommand(platform: "win32" | "darwin", installRoot: string, targetRole: "both" | "agent"): string {
  if (platform === "win32") {
    const modeArg = targetRole === "both" ? "Both" : "Agent";
    const escapedRoot = psSingleQuote(installRoot);
    return [
      "$ErrorActionPreference = 'Stop'",
      `$root = '${escapedRoot}'`,
      "$installer = Join-Path $root 'scripts\\windows\\install.ps1'",
      "if (-not (Test-Path -LiteralPath $installer)) { throw 'install.ps1 not found' }",
      "$scriptPath = Join-Path $env:TEMP ('nomsod-role-switch-' + [Guid]::NewGuid().ToString('N') + '.ps1')",
      "$logPath = Join-Path $env:TEMP 'nomsod-role-switch.log'",
      `$body = "Start-Sleep -Seconds 2\`r\`nSet-Location -LiteralPath '$escapedRoot'\`r\`n& '$escapedRoot\\scripts\\windows\\install.ps1' -Mode ${modeArg} -SkipCuaDriver -SkipSshMesh -SkipBootMode *>&1 | Out-File -FilePath '$logPath' -Encoding utf8\`r\`nRemove-Item -LiteralPath '$scriptPath' -Force -ErrorAction SilentlyContinue\`r\`n"`,
      "[IO.File]::WriteAllText($scriptPath, $body, (New-Object System.Text.UTF8Encoding($false)))",
      "Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',$scriptPath) -WindowStyle Hidden",
      "Write-Output 'SCHEDULED'"
    ].join("\n");
  }

  // scripts/macos/install.sh accepts positional first argument: both | agent (never --mode).
  const modeArg = targetRole === "both" ? "both" : "agent";
  const quotedRoot = shSingleQuote(installRoot);
  return [
    `ROOT=${quotedRoot}`,
    "[ -f \"$ROOT/scripts/macos/install.sh\" ] || { echo 'install.sh not found' >&2; exit 1; }",
    "TMP_SW=\"$(mktemp /tmp/nomsod-role-switch.XXXXXX.sh)\"",
    "cat > \"$TMP_SW\" <<EOF",
    "#!/bin/sh",
    "sleep 2",
    "cd \"$ROOT\" || exit 1",
    `sh "$ROOT/scripts/macos/install.sh" ${modeArg} --skip-cua-driver --skip-ssh-mesh >/tmp/nomsod-role-switch.log 2>&1`,
    "rm -f \"$TMP_SW\"",
    "EOF",
    "chmod 700 \"$TMP_SW\"",
    "nohup sh \"$TMP_SW\" >/dev/null 2>&1 </dev/null &",
    "echo SCHEDULED"
  ].join("\n");
}

export function createDeviceRoleSwitcher(
  deps: DeviceRoleSwitcherDeps
): (params: {
  deviceId: string;
  targetRole: "both" | "agent";
  dryRun?: boolean;
  actorEmail: string;
}) => Promise<DashboardDeviceRoleResult> {
  return async ({ deviceId, targetRole, dryRun = false }) => {
    const cleanId = deviceId.trim();
    if (!cleanId) {
      return { ok: false, status: 400, error: "missing_device_id", message: "deviceId is required." };
    }
    if (targetRole !== "both" && targetRole !== "agent") {
      return { ok: false, status: 400, error: "invalid_role", message: "targetRole must be 'both' or 'agent'." };
    }

    const inventory = await deps.listInventory();
    const target = inventory.find(d => d.deviceId === cleanId);
    if (!target) {
      return { ok: false, status: 404, error: "device_not_found", deviceId: cleanId, message: "Device not found in cluster inventory." };
    }
    if (target.deviceId.startsWith("mini_") || (target.category !== "cluster" && target.category !== "agent")) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_device_category",
        deviceId: cleanId,
        displayName: target.displayName,
        message: "Only Main Cluster Hub and Agent computers can switch roles."
      };
    }
    if (!target.online) {
      return {
        ok: false,
        status: 409,
        error: "device_offline",
        deviceId: cleanId,
        displayName: target.displayName,
        message: `${target.displayName} must be online before switching roles.`
      };
    }

    const platform = (target.platform || "").toLowerCase();
    if (platform !== "win32" && platform !== "darwin") {
      return {
        ok: false,
        status: 400,
        error: "unsupported_platform",
        deviceId: cleanId,
        displayName: target.displayName,
        message: `Role switching is supported on Windows and macOS only (found ${target.platform || "unknown"}).`
      };
    }

    const currentRole: "both" | "agent" = target.category === "cluster" ? "both" : "agent";
    if (currentRole === targetRole) {
      return {
        ok: true,
        status: 200,
        dryRun,
        changed: false,
        deviceId: cleanId,
        displayName: target.displayName,
        currentRole,
        targetRole,
        missingPrerequisites: [],
        warnings: [],
        message: `${target.displayName} is already running as ${targetRole === "both" ? "Cluster Hub (Both)" : "Agent only"}.`
      };
    }

    if (targetRole === "agent") {
      const otherOnlineHubs = inventory.filter(
        d => d.category === "cluster" && d.online && d.deviceId !== target.deviceId
      );
      if (otherOnlineHubs.length < 1) {
        return {
          ok: false,
          status: 409,
          error: "last_online_hub",
          dryRun,
          deviceId: cleanId,
          displayName: target.displayName,
          currentRole,
          targetRole,
          missingPrerequisites: [],
          warnings: ["No other online Cluster Hub is available for failover."],
          message: "Cannot switch the last online Cluster Hub to Agent only. Bring another Hub online first."
        };
      }
    }

    let probe: RoleProbeOutput | null = null;
    try {
      const res = await deps.execOnDevice(
        cleanId,
        platform === "win32" ? WIN_PROBE_COMMAND : DARWIN_PROBE_COMMAND,
        15_000,
        platform === "win32" ? "powershell" : "sh"
      );
      probe = parseProbeJson(res.stdout ?? "");
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: "probe_failed",
        deviceId: cleanId,
        displayName: target.displayName,
        currentRole,
        targetRole,
        message: `Unable to inspect ${target.displayName}: ${err instanceof Error ? err.message : "probe_failed"}`
      };
    }

    if (!probe) {
      return {
        ok: false,
        status: 502,
        error: "invalid_probe_output",
        deviceId: cleanId,
        displayName: target.displayName,
        currentRole,
        targetRole,
        message: `Could not parse prerequisite check from ${target.displayName}.`
      };
    }

    const missing: string[] = [];
    const warnings: string[] = [];
    if (!probe.hasInstaller || !probe.installRoot) {
      missing.push(
        platform === "win32"
          ? "Local installation with scripts/windows/install.ps1 not found"
          : "Local installation with scripts/macos/install.sh not found"
      );
    }
    if (targetRole === "both") {
      if (!probe.hasEnv) {
        missing.push("Hub .env configuration file is missing");
      } else {
        if (!probe.hasOAuthClientId) missing.push("Google OAuth client configuration missing in .env");
        if (!probe.hasClusterSecret) missing.push("Shared cluster secret missing in .env");
      }
      if (!probe.hasCloudflared) {
        warnings.push("cloudflared binary was not detected; public tunnel failover will stay inactive until installed.");
      }
      warnings.push("Supervisor service will be installed and started so this computer joins as a Cluster Hub.");
    } else {
      warnings.push("Supervisor and tunnel services on this computer will stop; its Agent will remain connected to another Hub.");
      const localId = deps.getLocalDeviceId?.();
      if (localId && localId === cleanId) {
        warnings.push("This Hub is currently serving your browser session. Reload the dashboard after a few seconds once traffic fails over.");
      }
    }

    if (dryRun) {
      return {
        ok: missing.length === 0,
        status: 200,
        dryRun: true,
        changed: false,
        deviceId: cleanId,
        displayName: target.displayName,
        currentRole,
        targetRole,
        installRoot: probe.installRoot,
        missingPrerequisites: missing,
        warnings,
        message:
          missing.length === 0
            ? `Ready to switch ${target.displayName} to ${targetRole === "both" ? "Cluster Hub (Both)" : "Agent only"}.`
            : `Cannot promote ${target.displayName}: missing ${missing.length} prerequisite(s).`
      };
    }

    if (missing.length > 0 || !probe.installRoot || /[\r\n\u0000]/.test(probe.installRoot)) {
      return {
        ok: false,
        status: 422,
        error: "missing_prerequisites",
        deviceId: cleanId,
        displayName: target.displayName,
        currentRole,
        targetRole,
        installRoot: probe.installRoot,
        missingPrerequisites: missing,
        warnings,
        message: `Missing prerequisites: ${missing.join("; ")}`
      };
    }

    const switchCmd = buildDetachedSwitchCommand(platform, probe.installRoot, targetRole);
    try {
      await deps.execOnDevice(cleanId, switchCmd, 15_000, platform === "win32" ? "powershell" : "sh");
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: "role_switch_launch_failed",
        deviceId: cleanId,
        displayName: target.displayName,
        currentRole,
        targetRole,
        message: `Failed to launch role switch on ${target.displayName}: ${err instanceof Error ? err.message : "exec_failed"}`
      };
    }

    await deps.setRegistryNodeRole(cleanId, targetRole === "both" ? "cluster" : "agent");
    return {
      ok: true,
      status: 202,
      scheduled: true,
      changed: true,
      deviceId: cleanId,
      displayName: target.displayName,
      currentRole,
      targetRole,
      installRoot: probe.installRoot,
      missingPrerequisites: [],
      warnings,
      message: `Scheduled role switch for ${target.displayName} to ${targetRole === "both" ? "Cluster Hub (Both)" : "Agent only"}. Status will refresh once services restart.`
    };
  };
}

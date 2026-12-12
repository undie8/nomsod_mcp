import { createHash } from "node:crypto";
import { normalizeOpenSshPublicKey } from "./ssh-mesh-types.js";
export { normalizeOpenSshPublicKey };

export type SshTargetPlatform = "linux" | "macos" | "windows" | "unknown";

export interface SshTargetRecord {
  id: string;
  deviceId: string;
  label: string;
  host: string;
  port: number;
  username: string;
  platform: SshTargetPlatform;
  viaNode?: string;
  identityFile?: string;
  tags: string[];
  notes?: string;
  online: boolean;
  lastCheckedAtMs?: number;
  lastSeenAtMs?: number;
  lastError?: string | null;
  remoteHostname?: string;
  remoteOs?: string;
  syncedKeysHash?: string;
  syncedKeyCount?: number;
  lastKeySyncAtMs?: number;
  lastKeySyncError?: string | null;
  originNode: string;
  createdAtMs: number;
  updatedAtMs: number;
  deleted?: boolean;
}

export interface SshTargetStateFile {
  version: 1;
  targets: Record<string, SshTargetRecord>;
}

export interface SshTargetSaveParams {
  id?: string;
  label: string;
  host: string;
  port?: number;
  username: string;
  platform?: SshTargetPlatform;
  viaNode?: string;
  identityFile?: string;
  tags?: string[];
  notes?: string;
}

export interface SshTargetSetupCommands {
  publicKeys: string[];
  posix: string;
  windowsAdmin: string;
  windowsUser: string;
}

export interface SshTargetProbeResult {
  ok: boolean;
  deviceId: string;
  id: string;
  viaNode: string;
  latencyMs: number;
  platform?: SshTargetPlatform;
  remoteHostname?: string;
  remoteOs?: string;
  username?: string;
  error?: string;
}

export interface SshTargetKeySyncItemResult {
  id: string;
  deviceId: string;
  label: string;
  ok: boolean;
  skipped?: boolean;
  viaNode?: string;
  added?: number;
  removed?: number;
  totalClusterKeys?: number;
  filePath?: string;
  error?: string;
}

export interface SshTargetKeySyncSummary {
  ok: boolean;
  keysHash: string;
  activeKeyCount: number;
  revokedKeyCount: number;
  synced: number;
  skipped: number;
  failed: number;
  results: SshTargetKeySyncItemResult[];
}

export interface SshTargetSyncStatus {
  enabled: boolean;
  nodeName: string;
  totalTargets: number;
  onlineTargets: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

const TARGET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const SSH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_PLATFORMS = new Set<SshTargetPlatform>(["linux", "macos", "windows", "unknown"]);

export function normalizeSshTargetId(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^ssh_/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  return cleaned;
}

export function isValidSshTargetId(id: string): boolean {
  return typeof id === "string" && TARGET_ID_RE.test(id);
}

export function validateSshHost(raw: string): string {
  const host = String(raw || "").trim();
  if (!host || host.startsWith("-") || !SSH_HOST_RE.test(host)) {
    throw new Error(`Invalid SSH host "${raw}". Use an IPv4/IPv6 address or hostname without spaces or flags.`);
  }
  return host;
}

export function validateSshUsername(raw: string): string {
  const username = String(raw || "").trim();
  if (!username || username.startsWith("-") || !SSH_USER_RE.test(username)) {
    throw new Error(`Invalid SSH username "${raw}".`);
  }
  return username;
}

export function validateSshPort(raw?: number): number {
  if (raw === undefined || raw === null) return 22;
  const port = Math.trunc(Number(raw));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SSH port "${raw}". Must be between 1 and 65535.`);
  }
  return port;
}

export function normalizeSshPlatform(raw?: string): SshTargetPlatform {
  const v = String(raw || "linux").trim().toLowerCase() as SshTargetPlatform;
  return VALID_PLATFORMS.has(v) ? v : "unknown";
}

export function normalizeSshTargetRecord(input: unknown): SshTargetRecord | null {
  if (!input || typeof input !== "object") return null;
  const r = input as Record<string, unknown>;
  const id = normalizeSshTargetId(typeof r.id === "string" ? r.id : "");
  if (!isValidSshTargetId(id)) return null;

  let host: string;
  let username: string;
  let port: number;
  try {
    host = validateSshHost(typeof r.host === "string" ? r.host : "");
    username = validateSshUsername(typeof r.username === "string" ? r.username : "");
    port = validateSshPort(typeof r.port === "number" ? r.port : 22);
  } catch {
    return null;
  }

  const label = typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 120) : id;
  const platform = normalizeSshPlatform(typeof r.platform === "string" ? r.platform : "linux");
  const viaNode =
    typeof r.viaNode === "string" && r.viaNode.trim()
      ? r.viaNode.trim().slice(0, 128)
      : undefined;
  const identityFile =
    typeof r.identityFile === "string" && r.identityFile.trim() && !/[\r\n\0]/.test(r.identityFile)
      ? r.identityFile.trim().slice(0, 300)
      : undefined;
  const tags = Array.isArray(r.tags)
    ? Array.from(
        new Set(
          r.tags
            .filter((t): t is string => typeof t === "string")
            .map(t => t.trim().slice(0, 40))
            .filter(Boolean)
        )
      ).slice(0, 12)
    : [];
  const notes =
    typeof r.notes === "string" && r.notes.trim() ? r.notes.trim().slice(0, 500) : undefined;
  const originNode =
    typeof r.originNode === "string" && r.originNode.trim() ? r.originNode.trim().slice(0, 120) : "unknown";
  const createdAtMs = typeof r.createdAtMs === "number" && Number.isFinite(r.createdAtMs) ? Math.trunc(r.createdAtMs) : Date.now();
  const updatedAtMs = typeof r.updatedAtMs === "number" && Number.isFinite(r.updatedAtMs) ? Math.trunc(r.updatedAtMs) : createdAtMs;

  return {
    id,
    deviceId: `ssh_${id}`,
    label,
    host,
    port,
    username,
    platform,
    ...(viaNode ? { viaNode } : {}),
    ...(identityFile ? { identityFile } : {}),
    tags,
    ...(notes ? { notes } : {}),
    online: Boolean(r.online),
    ...(typeof r.lastCheckedAtMs === "number" && Number.isFinite(r.lastCheckedAtMs)
      ? { lastCheckedAtMs: Math.trunc(r.lastCheckedAtMs) }
      : {}),
    ...(typeof r.lastSeenAtMs === "number" && Number.isFinite(r.lastSeenAtMs)
      ? { lastSeenAtMs: Math.trunc(r.lastSeenAtMs) }
      : {}),
    ...(typeof r.lastError === "string" ? { lastError: r.lastError.slice(0, 400) } : r.lastError === null ? { lastError: null } : {}),
    ...(typeof r.remoteHostname === "string" && r.remoteHostname.trim()
      ? { remoteHostname: r.remoteHostname.trim().slice(0, 128) }
      : {}),
    ...(typeof r.remoteOs === "string" && r.remoteOs.trim()
      ? { remoteOs: r.remoteOs.trim().slice(0, 160) }
      : {}),
    ...(typeof r.syncedKeysHash === "string" && /^[a-f0-9]{8,64}$/i.test(r.syncedKeysHash.trim())
      ? { syncedKeysHash: r.syncedKeysHash.trim().toLowerCase() }
      : {}),
    ...(typeof r.syncedKeyCount === "number" && Number.isFinite(r.syncedKeyCount) && r.syncedKeyCount >= 0
      ? { syncedKeyCount: Math.trunc(r.syncedKeyCount) }
      : {}),
    ...(typeof r.lastKeySyncAtMs === "number" && Number.isFinite(r.lastKeySyncAtMs)
      ? { lastKeySyncAtMs: Math.trunc(r.lastKeySyncAtMs) }
      : {}),
    ...(typeof r.lastKeySyncError === "string"
      ? { lastKeySyncError: r.lastKeySyncError.slice(0, 400) }
      : r.lastKeySyncError === null
        ? { lastKeySyncError: null }
        : {}),
    originNode,
    createdAtMs,
    updatedAtMs,
    ...(r.deleted ? { deleted: true } : {})
  };
}

function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function psSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export function computeClusterKeysHash(activeKeys: string[], revokedKeys: string[] = []): string {
  const activeBodies = new Set(
    activeKeys
      .map(k => normalizeOpenSshPublicKey(k, false))
      .filter((k): k is string => Boolean(k))
  );
  const normActive = Array.from(activeBodies).sort();
  const normRevoked = Array.from(
    new Set(
      revokedKeys
        .map(k => normalizeOpenSshPublicKey(k, false))
        .filter((k): k is string => typeof k === "string" && k.length > 0 && !activeBodies.has(k))
    )
  ).sort();
  return createHash("sha256")
    .update(`active:\n${normActive.join("\n")}\nrevoked:\n${normRevoked.join("\n")}`)
    .digest("hex")
    .slice(0, 16);
}

export function buildSshKeySetupCommands(rawPublicKeys: string[]): SshTargetSetupCommands {
  const byBody = new Map<string, string>();
  for (const raw of rawPublicKeys) {
    const full = normalizeOpenSshPublicKey(raw, true);
    const body = normalizeOpenSshPublicKey(raw, false);
    if (full && body && !byBody.has(body)) {
      byBody.set(body, full);
    }
  }
  const publicKeys = Array.from(byBody.values());

  if (publicKeys.length === 0) {
    const emptyMsg = "# No cluster SSH Mesh public keys found yet. Ensure SSH Mesh is enabled on at least one cluster node.";
    return { publicKeys: [], posix: emptyMsg, windowsAdmin: emptyMsg, windowsUser: emptyMsg };
  }

  const posixAddLines = publicKeys
    .map(k => `grep -qxF ${shSingleQuote(k)} ~/.ssh/authorized_keys 2>/dev/null || echo ${shSingleQuote(k)} >> ~/.ssh/authorized_keys`)
    .join(" && ");
  const posix = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && ${posixAddLines} && chmod 600 ~/.ssh/authorized_keys && echo "Nomsod SSH keys installed (${publicKeys.length})"`;

  const psKeysArray = `@(${publicKeys.map(psSingleQuote).join(", ")})`;
  const windowsAdmin =
    `$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; ` +
    `$keys=${psKeysArray}; ` +
    `if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { ` +
    `try { Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 -ErrorAction Stop | Out-Null } catch {}; ` +
    `if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { ` +
    `$arch=if($env:PROCESSOR_ARCHITECTURE -eq 'ARM64'){'OpenSSH-ARM64-*.msi'}else{'OpenSSH-Win64-*.msi'}; ` +
    `$rel=Invoke-RestMethod 'https://api.github.com/repos/PowerShell/Win32-OpenSSH/releases/latest' -Headers @{'User-Agent'='Nomsod'}; ` +
    `$url=($rel.assets | Where-Object { $_.name -like $arch } | Select-Object -First 1).browser_download_url; ` +
    `if (-not $url) { throw 'No Win32-OpenSSH MSI asset found' }; ` +
    `$msi=Join-Path $env:TEMP 'OpenSSH-Server.msi'; Invoke-WebRequest -Uri $url -OutFile $msi -UseBasicParsing; ` +
    `$p=Start-Process msiexec.exe -ArgumentList "/i \`"$msi\`" /qn /norestart" -Wait -PassThru; Remove-Item $msi -Force -ErrorAction SilentlyContinue; ` +
    `if ($p.ExitCode -notin @(0, 3010)) { throw "msiexec failed ($($p.ExitCode))" } } }; ` +
    `Set-Service -Name sshd -StartupType Automatic; Start-Service sshd; ` +
    `if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) { ` +
    `New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -Profile Any | Out-Null ` +
    `} else { Set-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -Enabled True -Profile Any -Program Any -ErrorAction SilentlyContinue }; ` +
    `$f='C:\\ProgramData\\ssh\\administrators_authorized_keys'; New-Item -ItemType Directory -Force -Path 'C:\\ProgramData\\ssh' | Out-Null; ` +
    `$cur=if(Test-Path $f){Get-Content $f}else{@()}; foreach($k in $keys){if($cur -notcontains $k){Add-Content -Path $f -Value $k -Encoding UTF8}}; ` +
    `icacls $f /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null; ` +
    `Write-Output "Nomsod SSH Server ($((Get-Service sshd).Status)) & keys ready ($($keys.Count) keys)"`;

  const windowsUser =
    `$keys=${psKeysArray}; ` +
    `$d=Join-Path $env:USERPROFILE '.ssh'; New-Item -ItemType Directory -Force -Path $d | Out-Null; ` +
    `$f=Join-Path $d 'authorized_keys'; $cur=if(Test-Path $f){Get-Content $f}else{@()}; ` +
    `foreach($k in $keys){if($cur -notcontains $k){Add-Content -Path $f -Value $k -Encoding ASCII}}; ` +
    `Write-Output "Nomsod user SSH keys ready ($($keys.Count) keys)"`;

  return { publicKeys, posix, windowsAdmin, windowsUser };
}

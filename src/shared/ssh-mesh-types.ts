export type WindowsAdminKeysMode =
  | "user-authorized-keys"
  | "admin-file-only"
  | "non-admin"
  | "unknown";

export interface SshMeshNodeRecord {
  deviceId: string;
  displayName: string;
  alias: string;
  hostname: string;
  platform: string;
  sshUser: string;
  sshPort: number;
  tailscaleIp?: string;
  lanIps: string[];
  /** Single-line OpenSSH public key without options (e.g. "ssh-ed25519 AAAA... comment"). */
  clientPublicKey: string;
  /** Single-line OpenSSH host public keys ("ssh-ed25519 AAAA..."). */
  hostPublicKeys: string[];
  sshdListening: boolean;
  windowsAdminKeysMode?: WindowsAdminKeysMode;
  updatedAtMs: number;
  revoked?: boolean;
}

export interface SshMeshStateFile {
  version: 1;
  nodes: Record<string, SshMeshNodeRecord>;
}

export interface SshMeshSyncStatus {
  enabled: boolean;
  nodeName: string;
  activeNodes: number;
  revokedNodes: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

export interface AgentSshMeshSummary {
  enabled: boolean;
  alias: string | null;
  sshUser: string | null;
  sshPort: number;
  tailscaleIp: string | null;
  sshdListening: boolean;
  windowsAdminKeysMode?: WindowsAdminKeysMode;
  needsElevatedSshdConfig: boolean;
  peerCount: number;
  lastAppliedAt: string | null;
  lastError: string | null;
}

const ALLOWED_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa"
]);

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ALIAS_RE = /^nomsod-[a-z0-9][a-z0-9-]{0,47}$/;
const SSH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BASE64_BLOB_RE = /^[A-Za-z0-9+/]{24,4096}={0,2}$/;
const KEY_COMMENT_RE = /^[A-Za-z0-9._:@/+=-]{1,160}$/;

const VALID_WIN_MODES = new Set<WindowsAdminKeysMode>([
  "user-authorized-keys",
  "admin-file-only",
  "non-admin",
  "unknown"
]);

export function sanitizeSshAlias(rawName: string, fallbackDeviceId = "node"): string {
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (slug) return `nomsod-${slug}`;
  const fallback = fallbackDeviceId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 12) || "node";
  return `nomsod-${fallback}`;
}

/**
 * Validates and normalizes a single-line OpenSSH public key.
 * Rejects newlines, control chars, and authorized_keys option prefixes before key type.
 */
export function normalizeOpenSshPublicKey(raw: string, allowComment = true): string | null {
  if (typeof raw !== "string") return null;
  const line = raw.replace(/(?:\r?\n)+$/, "");
  if (/[\r\n\0\t\v\f]/.test(line)) return null;
  const parts = line.trim().split(/ +/);
  if (parts.length < 2 || parts.length > 3) return null;
  const [keyType, blob, comment] = parts;
  if (!ALLOWED_KEY_TYPES.has(keyType)) return null;
  if (!BASE64_BLOB_RE.test(blob)) return null;
  if (!allowComment || !comment) return `${keyType} ${blob}`;
  if (!KEY_COMMENT_RE.test(comment)) return `${keyType} ${blob}`;
  return `${keyType} ${blob} ${comment}`;
}

export function isValidIpv4(value: string): boolean {
  return typeof value === "string" && IPV4_RE.test(value.trim());
}

export function isTailscaleIpv4(value: string): boolean {
  if (!isValidIpv4(value)) return false;
  const octets = value.trim().split(".").map(Number);
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export function isValidSshMeshRecord(raw: unknown): raw is SshMeshNodeRecord {
  return normalizeSshMeshRecord(raw) !== null;
}

export function normalizeSshMeshRecord(raw: unknown): SshMeshNodeRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const deviceId = typeof obj.deviceId === "string" ? obj.deviceId.trim() : "";
  if (!DEVICE_ID_RE.test(deviceId)) return null;

  const updatedAtMs = obj.updatedAtMs;
  if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs) || updatedAtMs < 0) {
    return null;
  }

  const revoked = obj.revoked === true;
  const displayName = typeof obj.displayName === "string"
    ? obj.displayName.replace(/[\r\n\0]/g, "").trim().slice(0, 80) || deviceId
    : deviceId;

  const rawAlias = typeof obj.alias === "string" ? obj.alias.trim().toLowerCase() : "";
  const alias = ALIAS_RE.test(rawAlias) ? rawAlias : sanitizeSshAlias(displayName, deviceId);

  const rawHostname = typeof obj.hostname === "string" ? obj.hostname.trim() : "";
  const hostname = HOSTNAME_RE.test(rawHostname) ? rawHostname : displayName.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "unknown";

  const platform = typeof obj.platform === "string"
    ? obj.platform.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || "unknown"
    : "unknown";

  const rawUser = typeof obj.sshUser === "string" ? obj.sshUser.trim() : "";
  const sshUser = SSH_USER_RE.test(rawUser) ? rawUser : "";
  if (!revoked && !sshUser) return null;

  const portNum = typeof obj.sshPort === "number" && Number.isInteger(obj.sshPort) ? obj.sshPort : 22;
  if (portNum < 1 || portNum > 65535) return null;

  const rawTs = typeof obj.tailscaleIp === "string" ? obj.tailscaleIp.trim() : "";
  const tailscaleIp = rawTs && isValidIpv4(rawTs) ? rawTs : undefined;

  const lanIps: string[] = [];
  if (Array.isArray(obj.lanIps)) {
    for (const entry of obj.lanIps) {
      if (typeof entry === "string" && isValidIpv4(entry.trim()) && !lanIps.includes(entry.trim())) {
        lanIps.push(entry.trim());
        if (lanIps.length >= 8) break;
      }
    }
  }

  let clientPublicKey = "";
  if (!revoked) {
    const normalized = normalizeOpenSshPublicKey(String(obj.clientPublicKey || ""), true);
    if (!normalized) return null;
    clientPublicKey = normalized;
  } else if (typeof obj.clientPublicKey === "string" && obj.clientPublicKey.trim()) {
    clientPublicKey = normalizeOpenSshPublicKey(obj.clientPublicKey, true) || "";
  }

  const hostPublicKeys: string[] = [];
  if (Array.isArray(obj.hostPublicKeys)) {
    for (const entry of obj.hostPublicKeys) {
      if (typeof entry !== "string") continue;
      const normalized = normalizeOpenSshPublicKey(entry, false);
      if (normalized && !hostPublicKeys.includes(normalized)) {
        hostPublicKeys.push(normalized);
        if (hostPublicKeys.length >= 6) break;
      }
    }
  }

  const sshdListening = obj.sshdListening === true;
  const rawWinMode = typeof obj.windowsAdminKeysMode === "string" ? obj.windowsAdminKeysMode as WindowsAdminKeysMode : undefined;
  const windowsAdminKeysMode = rawWinMode && VALID_WIN_MODES.has(rawWinMode) ? rawWinMode : undefined;

  const record: SshMeshNodeRecord = {
    deviceId,
    displayName,
    alias,
    hostname,
    platform,
    sshUser: sshUser || "unknown",
    sshPort: portNum,
    lanIps,
    clientPublicKey,
    hostPublicKeys,
    sshdListening,
    updatedAtMs: Math.trunc(updatedAtMs)
  };
  if (tailscaleIp) record.tailscaleIp = tailscaleIp;
  if (windowsAdminKeysMode) record.windowsAdminKeysMode = windowsAdminKeysMode;
  if (revoked) record.revoked = true;
  return record;
}

/**
 * Assigns deterministic unique SSH config aliases across a set of active peer records.
 */
export function resolveUniquePeerAliases(records: SshMeshNodeRecord[]): Map<string, string> {
  const sorted = [...records].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  const used = new Set<string>();
  const result = new Map<string, string>();

  for (const record of sorted) {
    const base = ALIAS_RE.test(record.alias)
      ? record.alias
      : sanitizeSshAlias(record.displayName, record.deviceId);
    if (!used.has(base)) {
      used.add(base);
      result.set(record.deviceId, base);
      continue;
    }
    const suffix = record.deviceId
      .toLowerCase()
      .replace(/^device_/, "")
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 6) || "peer";
    let candidate = `${base.slice(0, 40)}-${suffix}`;
    let counter = 2;
    while (used.has(candidate)) {
      candidate = `${base.slice(0, 38)}-${counter++}`;
    }
    used.add(candidate);
    result.set(record.deviceId, candidate);
  }
  return result;
}

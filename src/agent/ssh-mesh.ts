import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { DeviceDescriptor } from "../shared/protocol.js";
import {
  isTailscaleIpv4,
  isValidIpv4,
  normalizeOpenSshPublicKey,
  normalizeSshMeshRecord,
  resolveUniquePeerAliases,
  sanitizeSshAlias,
  type SshMeshNodeRecord,
  type WindowsAdminKeysMode
} from "../shared/ssh-mesh-types.js";
import { tailscaleCliCandidates } from "../shared/tailscale-cli.js";

export const MESH_KEY_NAME = "nomsod_mesh_ed25519";
export const MESH_CONF_NAME = "nomsod_mesh.conf";
export const MESH_KNOWN_HOSTS_NAME = "nomsod_known_hosts";
export const MESH_BEGIN_MARKER = "# BEGIN NOMSOD MCP SSH MESH";
export const MESH_END_MARKER = "# END NOMSOD MCP SSH MESH";

function runExecFile(
  executable: string,
  args: string[],
  timeoutMs = 5_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    try {
      execFile(
        executable,
        args,
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : ""
          });
        }
      );
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error)
      });
    }
  });
}

async function atomicWriteIfChanged(
  filePath: string,
  content: string,
  mode = 0o600
): Promise<boolean> {
  try {
    const current = await fs.readFile(filePath, "utf8");
    if (current === content) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${base}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.rename(tmp, filePath);
        if (process.platform !== "win32") {
          await fs.chmod(filePath, mode).catch(() => undefined);
        }
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 3) {
          await new Promise(r => setTimeout(r, 30 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }
    return true;
  } catch (error) {
    await fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
}

export function stripManagedBlock(existing: string): string {
  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === MESH_BEGIN_MARKER) {
      inside = true;
      continue;
    }
    if (trimmed === MESH_END_MARKER) {
      inside = false;
      continue;
    }
    if (!inside) out.push(line);
  }
  return out.join("\n");
}

export function mergeAuthorizedKeysContent(
  existing: string,
  peerRecords: SshMeshNodeRecord[]
): string {
  const preserved = stripManagedBlock(existing).trimEnd();
  const keyLines: string[] = [];
  const seenKeys = new Set<string>();

  const sorted = [...peerRecords]
    .filter(r => !r.revoked && Boolean(r.clientPublicKey))
    .sort((a, b) => a.deviceId.localeCompare(b.deviceId));

  for (const peer of sorted) {
    const bare = normalizeOpenSshPublicKey(peer.clientPublicKey, false);
    if (!bare || seenKeys.has(bare)) continue;
    seenKeys.add(bare);
    const comment = `nomsod-mesh:${peer.alias}:${peer.deviceId}`.replace(/[^A-Za-z0-9._:@/+=-]/g, "_");
    keyLines.push(`${bare} ${comment}`);
  }

  if (keyLines.length === 0) {
    return preserved ? `${preserved}\n` : "";
  }

  const block = [MESH_BEGIN_MARKER, ...keyLines, MESH_END_MARKER].join("\n");
  return preserved ? `${preserved}\n\n${block}\n` : `${block}\n`;
}

/**
 * Keeps `Include nomsod_mesh.conf` at the very top of `~/.ssh/config` so it is never
 * scoped inside an earlier `Host ...` block.
 */
export function ensureTopIncludeInSshConfig(existing: string, hasPeers: boolean): string {
  const preserved = stripManagedBlock(existing).replace(/^\n+/, "");
  if (!hasPeers) {
    return preserved ? (preserved.endsWith("\n") ? preserved : `${preserved}\n`) : "";
  }
  const block = [MESH_BEGIN_MARKER, `Include ${MESH_CONF_NAME}`, MESH_END_MARKER].join("\n");
  if (!preserved.trim()) return `${block}\n`;
  const normalizedTail = preserved.endsWith("\n") ? preserved : `${preserved}\n`;
  return `${block}\n\n${normalizedTail}`;
}

export function choosePreferredSshHost(peer: SshMeshNodeRecord): string | null {
  if (peer.tailscaleIp && isValidIpv4(peer.tailscaleIp)) return peer.tailscaleIp;
  if (peer.lanIps.length > 0 && isValidIpv4(peer.lanIps[0])) return peer.lanIps[0];
  if (peer.hostname && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(peer.hostname)) return peer.hostname;
  return null;
}

export function renderSshMeshConfig(peerRecords: SshMeshNodeRecord[]): string {
  const active = peerRecords.filter(r => !r.revoked && Boolean(r.clientPublicKey));
  const aliases = resolveUniquePeerAliases(active);
  const lines: string[] = [
    "# Managed automatically by Nomsod MCP SSH Mesh. Manual edits will be overwritten."
  ];

  const sorted = [...active].sort((a, b) =>
    (aliases.get(a.deviceId) || a.alias).localeCompare(aliases.get(b.deviceId) || b.alias)
  );

  for (const peer of sorted) {
    const host = choosePreferredSshHost(peer);
    if (!host) continue;
    const alias = aliases.get(peer.deviceId) || peer.alias;
    lines.push("");
    lines.push(`# ${peer.displayName} (${peer.platform})`);
    lines.push(`Host ${alias}`);
    lines.push(`    HostName ${host}`);
    lines.push(`    User ${peer.sshUser}`);
    lines.push(`    Port ${peer.sshPort}`);
    lines.push(`    IdentityFile ~/.ssh/${MESH_KEY_NAME}`);
    lines.push("    IdentitiesOnly yes");
    lines.push(`    UserKnownHostsFile ~/.ssh/${MESH_KNOWN_HOSTS_NAME}`);
    lines.push("    StrictHostKeyChecking accept-new");
    lines.push("    ServerAliveInterval 15");
    lines.push("    ServerAliveCountMax 3");
    lines.push("    ConnectTimeout 8");
  }

  return lines.join("\n") + "\n";
}

function formatKnownHostEntry(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

export function renderSshMeshKnownHosts(peerRecords: SshMeshNodeRecord[]): string {
  const active = peerRecords
    .filter(r => !r.revoked && r.hostPublicKeys.length > 0)
    .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  const lines: string[] = [
    "# Managed automatically by Nomsod MCP SSH Mesh."
  ];
  const seen = new Set<string>();

  for (const peer of active) {
    const hosts: string[] = [];
    if (peer.tailscaleIp && isValidIpv4(peer.tailscaleIp)) hosts.push(peer.tailscaleIp);
    for (const ip of peer.lanIps) {
      if (isValidIpv4(ip) && !hosts.includes(ip)) hosts.push(ip);
    }
    if (peer.hostname && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(peer.hostname) && !hosts.includes(peer.hostname)) {
      hosts.push(peer.hostname);
    }
    if (hosts.length === 0) continue;

    for (const rawKey of peer.hostPublicKeys) {
      const key = normalizeOpenSshPublicKey(rawKey, false);
      if (!key) continue;
      for (const host of hosts) {
        const entry = `${formatKnownHostEntry(host, peer.sshPort)} ${key}`;
        if (!seen.has(entry)) {
          seen.add(entry);
          lines.push(entry);
        }
      }
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Classifies Windows OpenSSH `sshd_config` behavior for Administrators users.
 */
export function inspectWindowsSshdConfigText(sshdConfigText: string, userIsInAdminGroup: boolean): WindowsAdminKeysMode {
  if (!userIsInAdminGroup) return "non-admin";
  const lines = sshdConfigText.replace(/\r\n/g, "\n").split("\n");
  let inAdminMatch = false;
  let sawAdminMatch = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (/^match\s+/i.test(line)) {
      inAdminMatch = /^match\s+group\s+administrators\b/i.test(line);
      if (inAdminMatch) sawAdminMatch = true;
      continue;
    }

    if (inAdminMatch && /^authorizedkeysfile\s+/i.test(line)) {
      const value = line.replace(/^authorizedkeysfile\s+/i, "");
      if (/(?:^|\s)(?:~\/|%h\/)?\.ssh\/authorized_keys(?:\s|$)/i.test(value)) {
        return "user-authorized-keys";
      }
      return "admin-file-only";
    }
  }

  return sawAdminMatch ? "admin-file-only" : "user-authorized-keys";
}

export function detectLocalNetworkAddresses(): { tailscaleIp?: string; lanIps: string[] } {
  const ifaces = os.networkInterfaces();
  let tailscaleIp: string | undefined;
  const lanIps: string[] = [];

  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      const family = String(info.family);
      if (family !== "IPv4" && family !== "4") continue;
      const addr = info.address.trim();
      if (!isValidIpv4(addr)) continue;
      if (addr.startsWith("169.254.")) continue; // APIPA link-local
      if (isTailscaleIpv4(addr)) {
        if (!tailscaleIp) tailscaleIp = addr;
        continue;
      }
      if (!lanIps.includes(addr)) {
        lanIps.push(addr);
      }
    }
  }

  lanIps.sort();
  return { tailscaleIp, lanIps: lanIps.slice(0, 8) };
}

async function detectTailscaleIpv4ViaCli(): Promise<string | undefined> {
  for (const executable of tailscaleCliCandidates()) {
    const res = await runExecFile(executable, ["ip", "-4"], 2_500);
    if (!res.ok) continue;
    const first = res.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => isTailscaleIpv4(line));
    if (first) return first;
  }
  return undefined;
}

export function checkTcpPortListening(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function readLocalHostPublicKeys(port: number, sshdListening: boolean): Promise<string[]> {
  const keys: string[] = [];
  const addKey = (raw: string) => {
    const normalized = normalizeOpenSshPublicKey(raw, false);
    if (normalized && !keys.includes(normalized)) keys.push(normalized);
  };

  if (process.platform !== "win32") {
    for (const file of ["/etc/ssh/ssh_host_ed25519_key.pub", "/etc/ssh/ssh_host_ecdsa_key.pub"]) {
      try {
        addKey(await fs.readFile(file, "utf8"));
      } catch {
        // Ignore unreadable/missing host key file.
      }
    }
    if (keys.length > 0) return keys;
  }

  if (sshdListening) {
    const res = await runExecFile("ssh-keyscan", ["-t", "ed25519", "-p", String(port), "-T", "2", "127.0.0.1"], 4_000);
    if (res.ok && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const firstSpace = trimmed.indexOf(" ");
        if (firstSpace <= 0) continue;
        addKey(trimmed.slice(firstSpace + 1));
      }
    }
  }
  return keys;
}

export async function ensureLocalMeshKeypair(
  sshDir: string,
  deviceId: string
): Promise<string> {
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(sshDir, MESH_KEY_NAME);
  const pubPath = `${keyPath}.pub`;

  let hasKey = false;
  let hasPub = false;
  try {
    await fs.access(keyPath);
    hasKey = true;
  } catch {
    hasKey = false;
  }
  try {
    await fs.access(pubPath);
    hasPub = true;
  } catch {
    hasPub = false;
  }

  if (hasKey && !hasPub) {
    const derived = await runExecFile("ssh-keygen", ["-y", "-f", keyPath], 10_000);
    const derivedPub = derived.ok ? normalizeOpenSshPublicKey(derived.stdout, true) : undefined;
    if (derivedPub) {
      const comment = `nomsod-mesh:${deviceId}`.replace(/[^A-Za-z0-9._:@/+=-]/g, "_");
      await fs.writeFile(pubPath, `${derivedPub} ${comment}\n`, "utf8");
      if (process.platform !== "win32") {
        await fs.chmod(pubPath, 0o644).catch(() => undefined);
      }
      hasPub = true;
    } else {
      const errText = (derived.stderr || "").trim();
      const isCorruptKey = /invalid format|load key|error in libcrypto|incorrect passphrase|not a public key/i.test(errText);
      if (!isCorruptKey) {
        throw new Error(`Failed to derive SSH public key without destroying existing private key: ${errText || "ssh-keygen unavailable or timed out"}`);
      }
      await fs.unlink(keyPath).catch(() => undefined);
      hasKey = false;
    }
  }

  if (!hasKey || !hasPub) {
    if (hasKey) await fs.unlink(keyPath).catch(() => undefined);
    const comment = `nomsod-mesh:${deviceId}`.replace(/[^A-Za-z0-9._:@/+=-]/g, "_");
    const res = await runExecFile(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-C", comment, "-f", keyPath, "-q"],
      10_000
    );
    if (!res.ok) {
      throw new Error(`ssh-keygen failed: ${res.stderr.trim() || "unknown error"}`);
    }
    if (process.platform !== "win32") {
      await fs.chmod(keyPath, 0o600).catch(() => undefined);
      await fs.chmod(pubPath, 0o644).catch(() => undefined);
    }
  }

  const rawPub = await fs.readFile(pubPath, "utf8");
  const normalized = normalizeOpenSshPublicKey(rawPub, true);
  if (!normalized) {
    throw new Error(`Invalid generated SSH public key at ${pubPath}`);
  }
  return normalized;
}

async function detectWindowsAdminKeysMode(): Promise<WindowsAdminKeysMode | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const groups = await runExecFile("whoami.exe", ["/groups"], 3_000);
    if (!groups.ok) return "unknown";
    const isAdminMember = groups.stdout.includes("S-1-5-32-544");
    if (!isAdminMember) return "non-admin";
    const programData = process.env.ProgramData || "C:\\ProgramData";
    const sshdConfig = path.join(programData, "ssh", "sshd_config");
    const text = await fs.readFile(sshdConfig, "utf8");
    return inspectWindowsSshdConfigText(text, true);
  } catch {
    return "unknown";
  }
}

async function enforceWindowsAuthorizedKeysAcl(filePath: string): Promise<void> {
  if (process.platform !== "win32") return;
  const username = (process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : "") + os.userInfo().username;
  // Windows OpenSSH StrictModes rejects authorized_keys if Users/Everyone have access.
  await runExecFile(
    "icacls.exe",
    [
      filePath,
      "/inheritance:r",
      "/grant:r",
      `${username}:(F)`,
      "*S-1-5-18:(F)",
      "*S-1-5-32-544:(F)"
    ],
    4_000
  );
}

export function getDefaultSshDir(): string {
  return path.join(os.homedir(), ".ssh");
}

export function isSshMeshEnabled(): boolean {
  const raw = (process.env.NOMSOD_SSH_MESH_ENABLED || "").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

export async function collectLocalSshMeshNode(
  descriptor: DeviceDescriptor,
  sshDir = getDefaultSshDir()
): Promise<SshMeshNodeRecord> {
  const configuredPort = Number(process.env.NOMSOD_SSH_PORT || 22);
  const sshPort = Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535
    ? configuredPort
    : 22;

  const clientPublicKey = await ensureLocalMeshKeypair(sshDir, descriptor.deviceId);
  const rawUser = (process.env.NOMSOD_SSH_USER || os.userInfo().username || "").trim();
  const sshUser = rawUser.includes("\\") ? rawUser.split("\\").pop() || rawUser : rawUser;

  const netAddrs = detectLocalNetworkAddresses();
  const tailscaleIp = netAddrs.tailscaleIp || (await detectTailscaleIpv4ViaCli());
  const sshdListening = await checkTcpPortListening("127.0.0.1", sshPort, 800);
  const [hostPublicKeys, windowsAdminKeysMode] = await Promise.all([
    readLocalHostPublicKeys(sshPort, sshdListening),
    detectWindowsAdminKeysMode()
  ]);

  const rawAlias = (process.env.NOMSOD_SSH_ALIAS || "").trim();
  const alias = rawAlias ? sanitizeSshAlias(rawAlias.replace(/^nomsod-/i, ""), descriptor.deviceId) : sanitizeSshAlias(descriptor.displayName, descriptor.deviceId);

  const record = normalizeSshMeshRecord({
    deviceId: descriptor.deviceId,
    displayName: descriptor.displayName,
    alias,
    hostname: descriptor.hostname,
    platform: descriptor.platform,
    sshUser,
    sshPort,
    tailscaleIp,
    lanIps: netAddrs.lanIps,
    clientPublicKey,
    hostPublicKeys,
    sshdListening,
    windowsAdminKeysMode,
    updatedAtMs: Date.now()
  });

  if (!record) {
    throw new Error("Failed to construct valid local SSH mesh record.");
  }
  return record;
}

export interface ApplySshMeshResult {
  peerCount: number;
  aliases: string[];
  changedFiles: string[];
}

export async function applySshMeshPeers(
  localDeviceId: string,
  allNodes: SshMeshNodeRecord[],
  sshDir = getDefaultSshDir()
): Promise<ApplySshMeshResult> {
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });

  const peers = allNodes
    .map(node => normalizeSshMeshRecord(node))
    .filter((node): node is SshMeshNodeRecord =>
      node !== null && node.deviceId !== localDeviceId && !node.revoked && Boolean(node.clientPublicKey)
    );

  const authKeysPath = path.join(sshDir, "authorized_keys");
  const knownHostsPath = path.join(sshDir, MESH_KNOWN_HOSTS_NAME);
  const meshConfPath = path.join(sshDir, MESH_CONF_NAME);
  const configPath = path.join(sshDir, "config");

  const existingAuthKeys = await fs.readFile(authKeysPath, "utf8").catch(() => "");
  const nextAuthKeys = mergeAuthorizedKeysContent(existingAuthKeys, peers);

  const nextKnownHosts = renderSshMeshKnownHosts(peers);
  const nextMeshConf = renderSshMeshConfig(peers);

  const existingConfig = await fs.readFile(configPath, "utf8").catch(() => "");
  const nextConfig = ensureTopIncludeInSshConfig(existingConfig, peers.length > 0);

  const changedFiles: string[] = [];

  if (existingAuthKeys || nextAuthKeys) {
    if (await atomicWriteIfChanged(authKeysPath, nextAuthKeys, 0o600)) {
      changedFiles.push("authorized_keys");
      await enforceWindowsAuthorizedKeysAcl(authKeysPath);
    }
  }
  if (await atomicWriteIfChanged(knownHostsPath, nextKnownHosts, 0o600)) {
    changedFiles.push(MESH_KNOWN_HOSTS_NAME);
  }
  if (await atomicWriteIfChanged(meshConfPath, nextMeshConf, 0o600)) {
    changedFiles.push(MESH_CONF_NAME);
  }
  if (existingConfig || nextConfig) {
    if (await atomicWriteIfChanged(configPath, nextConfig, 0o600)) {
      changedFiles.push("config");
    }
  }

  const aliasMap = resolveUniquePeerAliases(peers);
  return {
    peerCount: peers.length,
    aliases: [...aliasMap.values()].sort(),
    changedFiles
  };
}

import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import type {
  GlobalContextResult,
  GlobalPolicyWriteParams,
  GlobalPolicyWriteResult,
  GlobalSkillDeleteParams,
  GlobalSkillDeleteResult,
  GlobalSkillReadResult,
  GlobalSkillSummary,
  GlobalSkillWriteParams,
  GlobalSkillWriteResult,
  ProfileManifest,
  ProfileManifestEntry,
  ProfileSyncStatus
} from "../shared/profile-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clampInt,
  createPeerAuthHeaders,
  httpRequestBuffer,
  isConfirmedMissing,
  isWindowsReservedSegment,
  nullProtoRecord,
  pruneEmptyDirs,
  safeUnlink,
  sha256Utf8,
  verifyPeerAuthRequest
} from "./cluster-sync-utils.js";

export type ProfilePeerProvider = () => Promise<string[]>;

export interface ClusterProfileStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId?: string;
  clusterKey?: string;
  profileDir?: string;
  resolvePeers?: ProfilePeerProvider;
  syncIntervalMs?: number;
  tombstoneRetentionDays?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".profile-manifest.json";
const MAX_PROFILE_FILE_BYTES = 512 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_POLICY_BYTES = 65_536;
const MIN_POLICY_BYTES = 1024;
const MAX_POLICY_BYTES = MAX_PROFILE_FILE_BYTES;
const DEFAULT_MAX_SKILLS = 100;
const MAX_SKILLS_CAP = 200;
const MAX_DESCRIPTION_CHARS = 300;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) {
    return { text: content, truncated: false };
  }

  let low = 0;
  let high = content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(content.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  if (low > 0) {
    const lastCode = content.charCodeAt(low - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      low -= 1;
    }
  }

  return { text: content.slice(0, low), truncated: true };
}

export function validateSkillName(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!SKILL_NAME_RE.test(normalized) || isWindowsReservedSegment(normalized)) {
    throw new Error(
      `Invalid skill name "${raw}". Use 1-64 lowercase letters, digits, hyphens, or underscores (non-reserved).`
    );
  }
  return normalized;
}

export function validateSkillSubpath(raw?: string): string {
  const cleaned = (raw || "SKILL.md").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned) return "SKILL.md";
  const segments = cleaned.split("/");
  if (segments.length > 4) {
    throw new Error(`Skill file path is nested too deeply: ${cleaned}`);
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || isWindowsReservedSegment(seg)) {
      throw new Error(`Invalid skill file path segment: ${cleaned}`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(seg) || seg.toLowerCase().endsWith(".tmp")) {
      throw new Error(`Unsupported characters or extension in skill file path: ${cleaned}`);
    }
  }
  // Canonicalize top-level skill.md casing to SKILL.md to prevent cross-OS case collisions
  if (segments.length === 1 && segments[0].toLowerCase() === "skill.md") {
    return "SKILL.md";
  }
  return segments.join("/");
}

export function validateProfileRelativePath(raw: string): string | null {
  const normalized = (raw || "").trim().replace(/\\/g, "/");
  if (normalized === "AGENTS.md") return "AGENTS.md";
  if (!normalized.startsWith("skills/")) return null;
  const rest = normalized.slice("skills/".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const skillName = rest.slice(0, slashIdx);
  const subpath = rest.slice(slashIdx + 1);
  if (!SKILL_NAME_RE.test(skillName) || isWindowsReservedSegment(skillName)) return null;
  try {
    const validSub = validateSkillSubpath(subpath);
    return `skills/${skillName}/${validSub}`;
  } catch {
    return null;
  }
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, "\"")
        .replace(/\\\\/g, "\\");
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function extractFrontmatterAndBody(content: string): {
  fields: Record<string, string>;
  body: string;
} {
  const fields = nullProtoRecord<string>();
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { fields, body: content };
  }

  const yamlBlock = match[1];
  const body = content.slice(match[0].length);
  const lines = yamlBlock.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const keyMatch = lines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        if (baseIndent === null) baseIndent = indentMatch[1].length;
        if (indentMatch[1].length < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i++;
      }
      fields[key] = folded
        ? blockLines.map(l => l.trim()).filter(Boolean).join(" ")
        : blockLines.join("\n").trim();
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
  }

  return { fields, body };
}

function fallbackDescriptionFromBody(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
  }
  return "";
}

function isRemoteEntryNewer(
  local: ProfileManifestEntry | undefined,
  remote: ProfileManifestEntry
): boolean {
  if (!local) return true;
  if (local.sha256 === remote.sha256 && Boolean(local.deleted) === Boolean(remote.deleted)) {
    return false;
  }
  if (remote.updatedAtMs !== local.updatedAtMs) {
    return remote.updatedAtMs > local.updatedAtMs;
  }
  if (remote.originNode !== local.originNode) {
    return remote.originNode > local.originNode;
  }
  if (remote.sha256 !== local.sha256) {
    return remote.sha256 > local.sha256;
  }
  return Boolean(remote.deleted) && !local.deleted;
}

export class ClusterProfileStore {
  readonly profileDir: string;
  readonly nodeName: string;
  private readonly clusterId?: string;
  private readonly clusterKey?: string;
  private readonly resolvePeers?: ProfilePeerProvider;
  private readonly syncIntervalMs: number;
  private readonly tombstoneRetentionDays: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private readonly mutex = new AsyncMutex();
  private manifest: ProfileManifest;
  private initialized = false;
  private syncTimer: NodeJS.Timeout | undefined;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | undefined;
  private syncPending = false;
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(options: ClusterProfileStoreOptions) {
    this.nodeName = options.nodeName;
    this.clusterId = options.clusterId;
    this.clusterKey = options.clusterKey;
    this.profileDir = path.resolve(
      options.profileDir || path.join(options.rootDir, "data", "profile")
    );
    this.resolvePeers = options.resolvePeers;
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 30_000);
    this.tombstoneRetentionDays = clampInt(options.tombstoneRetentionDays, 30, 1, 3650);
    this.now = options.now ?? (() => Date.now());
    this.log =
      options.log ??
      ((level, message) => {
        if (level === "warn") console.warn(message);
        else console.log(message);
      });
    this.manifest = {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: 0,
      entries: nullProtoRecord<ProfileManifestEntry>()
    };
  }

  private manifestPath(): string {
    return path.join(this.profileDir, MANIFEST_FILENAME);
  }

  private resolveSafePath(relativePath: string): string {
    const valid = validateProfileRelativePath(relativePath);
    if (!valid) {
      throw new Error(`Invalid profile relative path: ${relativePath}`);
    }
    const full = path.resolve(this.profileDir, ...valid.split("/"));
    const base = path.resolve(this.profileDir);
    if (full !== base && !full.startsWith(base + path.sep)) {
      throw new Error(`Path escapes profile directory: ${relativePath}`);
    }
    return full;
  }

  private findCaseCollision(relPath: string): string | null {
    const lower = relPath.toLowerCase();
    for (const [key, entry] of Object.entries(this.manifest.entries)) {
      if (entry.deleted) continue;
      if (key !== relPath && key.toLowerCase() === lower) {
        return key;
      }
    }
    return null;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await fs.mkdir(this.profileDir, { recursive: true });
      try {
        const raw = await fs.readFile(this.manifestPath(), "utf8");
        const parsed = JSON.parse(raw) as Partial<ProfileManifest>;
        if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
          const cleanEntries = nullProtoRecord<ProfileManifestEntry>();
          for (const [key, entry] of Object.entries(parsed.entries)) {
            const validKey = validateProfileRelativePath(key);
            if (!validKey || !entry || typeof entry !== "object") continue;
            cleanEntries[validKey] = {
              relativePath: validKey,
              sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
              bytes: typeof entry.bytes === "number" ? entry.bytes : 0,
              updatedAtMs: typeof entry.updatedAtMs === "number" ? entry.updatedAtMs : 0,
              originNode: typeof entry.originNode === "string" ? entry.originNode : this.nodeName,
              ...(entry.deleted ? { deleted: true } : {})
            };
          }
          this.manifest = {
            version: 1,
            nodeName: this.nodeName,
            updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
            entries: cleanEntries
          };
        }
      } catch {
        // Fresh profile directory or unreadable manifest
      }
      this.initialized = true;
      await this.reconcileLocalDiskLocked();
    });
  }

  start(): void {
    void this.initialize()
      .then(() => this.syncWithPeers())
      .catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[profile-sync] startup sync failed: ${this.lastSyncError}`);
      });
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      void this.syncWithPeers().catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[profile-sync] periodic sync failed: ${this.lastSyncError}`);
      });
    }, this.syncIntervalMs);
    this.syncTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
    await this.syncInFlight?.catch(() => undefined);
  }

  private async saveManifestLocked(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
    await atomicWriteUtf8(this.manifestPath(), JSON.stringify(this.manifest, null, 2) + "\n");
  }

  private async scanDiskFiles(): Promise<{
    files: Map<string, { sha256: string; bytes: number; mtimeMs: number }>;
    presentPaths: Set<string>;
  }> {
    const files = new Map<string, { sha256: string; bytes: number; mtimeMs: number }>();
    const presentPaths = new Set<string>();

    const inspectFile = async (relPath: string, absPath: string) => {
      try {
        const lstat = await fs.lstat(absPath);
        if (lstat.isSymbolicLink()) {
          presentPaths.add(relPath);
          return;
        }
        if (!lstat.isFile()) return;
        presentPaths.add(relPath);
        if (lstat.size > MAX_PROFILE_FILE_BYTES) {
          this.log("warn", `[profile-sync] skipping oversize file (${lstat.size} bytes): ${relPath}`);
          return;
        }
        const content = await fs.readFile(absPath, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > MAX_PROFILE_FILE_BYTES) return;
        files.set(relPath, {
          sha256: sha256Utf8(content),
          bytes,
          mtimeMs: Math.round(lstat.mtimeMs)
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          // Transient lock/permission error: preserve existing manifest entry, do not tombstone
          presentPaths.add(relPath);
        }
      }
    };

    await inspectFile("AGENTS.md", path.join(this.profileDir, "AGENTS.md"));

    const skillsRoot = path.join(this.profileDir, "skills");
    const walkSkills = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
      if (depth > 5) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name.toLowerCase().endsWith(".tmp")) continue;
        const abs = path.join(dir, entry.name);
        const rel = `${relPrefix}/${entry.name}`;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walkSkills(abs, rel, depth + 1);
        } else if (entry.isFile()) {
          const valid = validateProfileRelativePath(rel);
          if (valid) {
            await inspectFile(valid, abs);
          }
        }
      }
    };

    await walkSkills(skillsRoot, "skills", 1);
    return { files, presentPaths };
  }

  private async reconcileLocalDiskLocked(): Promise<boolean> {
    const { files: onDisk, presentPaths } = await this.scanDiskFiles();
    let changed = false;
    const nowMs = this.now();

    for (const [relPath, file] of onDisk.entries()) {
      const existing = Object.hasOwn(this.manifest.entries, relPath)
        ? this.manifest.entries[relPath]
        : undefined;
      if (!existing || existing.deleted || existing.sha256 !== file.sha256) {
        const updatedAtMs = Math.max(nowMs, file.mtimeMs, (existing?.updatedAtMs ?? 0) + 1);
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: file.sha256,
          bytes: file.bytes,
          updatedAtMs,
          originNode: this.nodeName
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    for (const [relPath, existing] of Object.entries(this.manifest.entries)) {
      if (!existing.deleted && !presentPaths.has(relPath)) {
        // Confirm genuine ENOENT before issuing a cluster-wide tombstone
        const abs = this.resolveSafePath(relPath);
        if (!(await isConfirmedMissing(abs))) continue;
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: "",
          bytes: 0,
          updatedAtMs,
          originNode: this.nodeName,
          deleted: true
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    // Compact old tombstones to prevent unbounded manifest growth
    const tombstoneCutoff = nowMs - this.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
    for (const [relPath, existing] of Object.entries(this.manifest.entries)) {
      if (existing.deleted && existing.updatedAtMs < tombstoneCutoff) {
        delete this.manifest.entries[relPath];
        changed = true;
      }
    }

    if (changed) {
      await this.saveManifestLocked();
    }
    return changed;
  }

  async reconcileLocalDisk(): Promise<boolean> {
    if (!this.initialized) await this.initialize();
    return this.mutex.runExclusive(() => this.reconcileLocalDiskLocked());
  }

  async getManifest(): Promise<ProfileManifest> {
    await this.reconcileLocalDisk();
    return {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: this.manifest.updatedAtMs,
      entries: { ...this.manifest.entries }
    };
  }

  async notifyPeers(): Promise<number> {
    if (!this.resolvePeers) return 0;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return 0;
    }
    if (!peers.length) return 0;

    const headers = createPeerAuthHeaders(this.clusterId, this.clusterKey);
    const results = await Promise.all(
      peers.map(async base => {
        const res = await httpRequestBuffer(
          base.replace(/\/$/, "") + "/internal/profile/notify",
          "POST",
          16 * 1024,
          2_000,
          headers
        );
        return res !== null && res.status >= 200 && res.status < 300;
      })
    );
    return results.filter(Boolean).length;
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }

    this.syncPending = false;
    this.syncInFlight = (async () => {
      let totalPeersReached = 0;
      let totalApplied = 0;

      try {
        do {
          this.syncPending = false;
          const pass = await this.syncWithPeersOnce();
          totalPeersReached = Math.max(totalPeersReached, pass.peersReached);
          totalApplied += pass.applied;
        } while (this.syncPending);
      } catch (error) {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[profile-sync] sync failed: ${this.lastSyncError}`);
      }

      return { peersReached: totalPeersReached, applied: totalApplied };
    })().finally(() => {
      this.syncInFlight = undefined;
    });

    return this.syncInFlight;
  }

  private async syncWithPeersOnce(): Promise<{ peersReached: number; applied: number }> {
    await this.reconcileLocalDisk();
    if (!this.resolvePeers) {
      return { peersReached: 0, applied: 0 };
    }

    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch (error) {
      this.lastSyncError = error instanceof Error ? error.message : String(error);
      return { peersReached: 0, applied: 0 };
    }

    const headers = createPeerAuthHeaders(this.clusterId, this.clusterKey);
    let peersReached = 0;
    let applied = 0;
    let lastErr: string | null = null;

    for (const base of peers) {
      const cleanBase = base.replace(/\/$/, "");
      const res = await httpRequestBuffer(
        `${cleanBase}/internal/profile/manifest`,
        "GET",
        MAX_MANIFEST_BYTES,
        3_000,
        headers
      );
      if (!res || res.status !== 200) {
        lastErr = `peer ${cleanBase} returned ${res ? res.status : "unreachable"}`;
        continue;
      }

      let remote: ProfileManifest;
      try {
        remote = JSON.parse(res.body.toString("utf8")) as ProfileManifest;
      } catch {
        lastErr = `invalid manifest JSON from ${cleanBase}`;
        continue;
      }
      if (!remote || remote.version !== 1 || !remote.entries || typeof remote.entries !== "object") {
        continue;
      }
      peersReached += 1;

      for (const [rawKey, remoteEntry] of Object.entries(remote.entries)) {
        try {
          const relPath = validateProfileRelativePath(rawKey);
          if (!relPath || !remoteEntry || typeof remoteEntry.updatedAtMs !== "number") continue;

          const normalizedRemote: ProfileManifestEntry = {
            relativePath: relPath,
            sha256: typeof remoteEntry.sha256 === "string" ? remoteEntry.sha256 : "",
            bytes: typeof remoteEntry.bytes === "number" ? remoteEntry.bytes : 0,
            updatedAtMs: remoteEntry.updatedAtMs,
            originNode:
              typeof remoteEntry.originNode === "string"
                ? remoteEntry.originNode
                : remote.nodeName || "peer",
            ...(remoteEntry.deleted ? { deleted: true } : {})
          };

          const localSnapshot = Object.hasOwn(this.manifest.entries, relPath)
            ? this.manifest.entries[relPath]
            : undefined;
          if (!isRemoteEntryNewer(localSnapshot, normalizedRemote)) continue;

          if (normalizedRemote.deleted) {
            const didApply = await this.mutex.runExclusive(async () => {
              const current = Object.hasOwn(this.manifest.entries, relPath)
                ? this.manifest.entries[relPath]
                : undefined;
              if (!isRemoteEntryNewer(current, normalizedRemote)) return false;

              const absPath = this.resolveSafePath(relPath);
              // Do not unlink if another active entry shares the same case-insensitive path
              if (!this.findCaseCollision(relPath)) {
                await assertNoSymlinkInside(absPath, this.profileDir);
                await safeUnlink(absPath);
                await pruneEmptyDirs(path.dirname(absPath), this.profileDir);
              }
              this.manifest.entries[relPath] = normalizedRemote;
              this.manifest.updatedAtMs = Math.max(
                this.manifest.updatedAtMs,
                normalizedRemote.updatedAtMs
              );
              await this.saveManifestLocked();
              return true;
            });
            if (didApply) applied += 1;
            continue;
          }

          if (!SHA256_HEX_RE.test(normalizedRemote.sha256)) {
            this.log("warn", `[profile-sync] skipping ${relPath}: missing/invalid sha256`);
            continue;
          }

          const fileRes = await httpRequestBuffer(
            `${cleanBase}/internal/profile/file?path=${encodeURIComponent(relPath)}`,
            "GET",
            MAX_PROFILE_FILE_BYTES,
            3_000,
            headers
          );
          if (!fileRes || fileRes.status !== 200) continue;
          const content = fileRes.body.toString("utf8");
          const actualSha = sha256Utf8(content);
          if (actualSha !== normalizedRemote.sha256) {
            this.log("warn", `[profile-sync] sha256 mismatch for ${relPath} from ${cleanBase}; skipping`);
            continue;
          }

          const didApply = await this.mutex.runExclusive(async () => {
            const current = Object.hasOwn(this.manifest.entries, relPath)
              ? this.manifest.entries[relPath]
              : undefined;
            if (!isRemoteEntryNewer(current, normalizedRemote)) return false;
            if (this.findCaseCollision(relPath)) {
              this.log("warn", `[profile-sync] skipping ${relPath}: case-variant collision`);
              return false;
            }
            const absPath = this.resolveSafePath(relPath);
            await assertNoSymlinkInside(absPath, this.profileDir);
            await atomicWriteUtf8(absPath, content);
            this.manifest.entries[relPath] = {
              ...normalizedRemote,
              sha256: actualSha,
              bytes: Buffer.byteLength(content, "utf8")
            };
            this.manifest.updatedAtMs = Math.max(
              this.manifest.updatedAtMs,
              normalizedRemote.updatedAtMs
            );
            await this.saveManifestLocked();
            return true;
          });
          if (didApply) applied += 1;
        } catch (entryErr) {
          this.log(
            "warn",
            `[profile-sync] failed applying ${rawKey}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`
          );
        }
      }
    }

    if (applied > 0) {
      this.log("info", `[profile-sync] applied ${applied} profile update(s) from ${peersReached} peer(s)`);
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = peers.length > 0 && peersReached === 0 ? lastErr : null;
    return { peersReached, applied };
  }

  status(): ProfileSyncStatus {
    const activeEntries = Object.values(this.manifest.entries).filter(e => !e.deleted);
    const skillNames = new Set<string>();
    let policyExists = false;
    for (const entry of activeEntries) {
      if (entry.relativePath === "AGENTS.md") {
        policyExists = true;
      } else if (entry.relativePath.startsWith("skills/")) {
        const name = entry.relativePath.split("/")[1];
        if (name) skillNames.add(name);
      }
    }
    return {
      nodeName: this.nodeName,
      profileDir: this.profileDir,
      policyExists,
      skillCount: skillNames.size,
      entryCount: activeEntries.length,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  async getGlobalContext(options?: {
    maxPolicyBytes?: number;
    maxSkills?: number;
  }): Promise<GlobalContextResult> {
    await this.reconcileLocalDisk();
    const maxPolicyBytes = clampInt(
      options?.maxPolicyBytes,
      DEFAULT_MAX_POLICY_BYTES,
      MIN_POLICY_BYTES,
      MAX_POLICY_BYTES
    );
    const maxSkills = clampInt(options?.maxSkills, DEFAULT_MAX_SKILLS, 1, MAX_SKILLS_CAP);

    const policyEntry = Object.hasOwn(this.manifest.entries, "AGENTS.md")
      ? this.manifest.entries["AGENTS.md"]
      : undefined;
    let policyContent = "";
    let policyExists = false;
    let policySha = "";
    let policyBytes = 0;
    let policyTruncated = false;
    let policyUpdatedAtMs: number | null = null;

    if (policyEntry && !policyEntry.deleted) {
      try {
        const abs = this.resolveSafePath("AGENTS.md");
        await assertNoSymlinkInside(abs, this.profileDir);
        const raw = await fs.readFile(abs, "utf8");
        const truncated = truncateUtf8(raw, maxPolicyBytes);
        policyExists = true;
        policyContent = truncated.text;
        policyTruncated = truncated.truncated;
        policySha = policyEntry.sha256;
        policyBytes = policyEntry.bytes;
        policyUpdatedAtMs = policyEntry.updatedAtMs;
      } catch {
        policyExists = false;
      }
    }

    const skillFilesMap = new Map<string, string[]>();
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted || !entry.relativePath.startsWith("skills/")) continue;
      const parts = entry.relativePath.split("/");
      const skillName = parts[1];
      const subFile = parts.slice(2).join("/");
      if (!skillName || !subFile) continue;
      const list = skillFilesMap.get(skillName) || [];
      list.push(subFile);
      skillFilesMap.set(skillName, list);
    }

    const sortedSkillNames = [...skillFilesMap.keys()].sort();
    const skills: GlobalSkillSummary[] = [];
    let skillsTruncated = false;

    for (const skillName of sortedSkillNames) {
      if (skills.length >= maxSkills) {
        skillsTruncated = true;
        break;
      }
      const files = (skillFilesMap.get(skillName) || []).sort();
      const skillMdRel = `skills/${skillName}/SKILL.md`;
      const skillMdEntry = Object.hasOwn(this.manifest.entries, skillMdRel)
        ? this.manifest.entries[skillMdRel]
        : undefined;
      let displayName: string | undefined;
      let description = "";
      const sha256 = skillMdEntry?.sha256 || "";
      const updatedAtMs = skillMdEntry?.updatedAtMs || 0;

      if (skillMdEntry && !skillMdEntry.deleted) {
        try {
          const abs = this.resolveSafePath(skillMdRel);
          await assertNoSymlinkInside(abs, this.profileDir);
          const raw = await fs.readFile(abs, "utf8");
          const { fields, body } = extractFrontmatterAndBody(raw);
          if (fields.name && fields.name !== skillName) {
            displayName = fields.name.slice(0, 120);
          }
          const rawDesc = fields.description || fallbackDescriptionFromBody(body);
          description =
            rawDesc.length > MAX_DESCRIPTION_CHARS
              ? `${rawDesc.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`
              : rawDesc;
        } catch {
          description = "";
        }
      }

      skills.push({
        name: skillName,
        ...(displayName ? { displayName } : {}),
        description,
        relativePath: skillMdRel,
        sha256,
        updatedAtMs,
        files
      });
    }

    return {
      scope: "global",
      nodeName: this.nodeName,
      profileDir: this.profileDir,
      policy: {
        exists: policyExists,
        relativePath: "AGENTS.md",
        content: policyContent,
        sha256: policySha,
        bytes: policyBytes,
        truncated: policyTruncated,
        updatedAtMs: policyUpdatedAtMs
      },
      skills,
      skillsTruncated,
      sync: this.status(),
      guidance:
        "Follow global Nomsod AGENTS.md rules across all tasks. When working inside a project, project-level AGENTS.md overrides global rules on conflict. Global skills above are index-only; call read_global_skill using skills[].name before acting."
    };
  }

  async readGlobalSkill(name: string, file?: string): Promise<GlobalSkillReadResult> {
    await this.reconcileLocalDisk();
    const skillName = validateSkillName(name);
    const subFile = validateSkillSubpath(file);
    const relPath = `skills/${skillName}/${subFile}`;
    const entry = Object.hasOwn(this.manifest.entries, relPath)
      ? this.manifest.entries[relPath]
      : undefined;
    if (!entry || entry.deleted) {
      throw new Error(`Global skill file not found: ${relPath}`);
    }

    const abs = this.resolveSafePath(relPath);
    await assertNoSymlinkInside(abs, this.profileDir);
    const content = await fs.readFile(abs, "utf8");
    const files = Object.values(this.manifest.entries)
      .filter(e => !e.deleted && e.relativePath.startsWith(`skills/${skillName}/`))
      .map(e => e.relativePath.slice(`skills/${skillName}/`.length))
      .sort();

    return {
      name: skillName,
      file: subFile,
      relativePath: relPath,
      content,
      sha256: sha256Utf8(content),
      bytes: Buffer.byteLength(content, "utf8"),
      updatedAtMs: entry.updatedAtMs,
      files
    };
  }

  async saveGlobalPolicy(params: GlobalPolicyWriteParams): Promise<GlobalPolicyWriteResult> {
    if (typeof params.content !== "string") {
      throw new Error("Invalid content: expected a UTF-8 string.");
    }
    const content = params.content;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_PROFILE_FILE_BYTES) {
      throw new Error(`Global AGENTS.md exceeds maximum size of ${MAX_PROFILE_FILE_BYTES} bytes.`);
    }

    const result = await this.mutex.runExclusive(async () => {
      if (!this.initialized) await this.initialize();
      await this.reconcileLocalDiskLocked();

      const existing = Object.hasOwn(this.manifest.entries, "AGENTS.md")
        ? this.manifest.entries["AGENTS.md"]
        : undefined;
      const activeExists = Boolean(existing && !existing.deleted);
      if (activeExists && !params.expectedSha256) {
        throw new Error(
          "expectedSha256 is required to overwrite existing global AGENTS.md. Read it with get_global_context first."
        );
      }
      if (params.expectedSha256 !== undefined) {
        const currentSha = activeExists ? existing!.sha256 : "";
        if (params.expectedSha256 !== currentSha) {
          throw new Error(
            `SHA-256 mismatch for global AGENTS.md: expected ${params.expectedSha256}, actual ${currentSha || "(none)"}. Re-read with get_global_context first.`
          );
        }
      }

      const abs = this.resolveSafePath("AGENTS.md");
      await assertNoSymlinkInside(abs, this.profileDir);
      const sha256 = sha256Utf8(content);
      const updatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
      await atomicWriteUtf8(abs, content);
      this.manifest.entries["AGENTS.md"] = {
        relativePath: "AGENTS.md",
        sha256,
        bytes,
        updatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return { sha256, updatedAtMs };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      relativePath: "AGENTS.md",
      sha256: result.sha256,
      bytes,
      updatedAtMs: result.updatedAtMs,
      syncedPeers
    };
  }

  async saveGlobalSkill(params: GlobalSkillWriteParams): Promise<GlobalSkillWriteResult> {
    if (typeof params.content !== "string") {
      throw new Error("Invalid content: expected a UTF-8 string.");
    }
    const skillName = validateSkillName(params.name);
    const subFile = validateSkillSubpath(params.file);
    const relPath = `skills/${skillName}/${subFile}`;
    const content = params.content;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_PROFILE_FILE_BYTES) {
      throw new Error(`Skill file exceeds maximum size of ${MAX_PROFILE_FILE_BYTES} bytes.`);
    }

    const result = await this.mutex.runExclusive(async () => {
      if (!this.initialized) await this.initialize();
      await this.reconcileLocalDiskLocked();

      const collision = this.findCaseCollision(relPath);
      if (collision) {
        throw new Error(
          `Case-variant collision with existing skill file "${collision}". Use the exact existing casing.`
        );
      }

      const existing = Object.hasOwn(this.manifest.entries, relPath)
        ? this.manifest.entries[relPath]
        : undefined;
      const activeExists = Boolean(existing && !existing.deleted);
      if (activeExists && !params.expectedSha256) {
        throw new Error(
          `expectedSha256 is required to overwrite existing skill file ${relPath}. Read it with read_global_skill first.`
        );
      }
      if (params.expectedSha256 !== undefined) {
        const currentSha = activeExists ? existing!.sha256 : "";
        if (params.expectedSha256 !== currentSha) {
          throw new Error(
            `SHA-256 mismatch for ${relPath}: expected ${params.expectedSha256}, actual ${currentSha || "(none)"}. Re-read with read_global_skill first.`
          );
        }
      }

      const abs = this.resolveSafePath(relPath);
      await assertNoSymlinkInside(abs, this.profileDir);
      const sha256 = sha256Utf8(content);
      const updatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
      await atomicWriteUtf8(abs, content);
      this.manifest.entries[relPath] = {
        relativePath: relPath,
        sha256,
        bytes,
        updatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return { sha256, updatedAtMs };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      name: skillName,
      file: subFile,
      relativePath: relPath,
      sha256: result.sha256,
      bytes,
      updatedAtMs: result.updatedAtMs,
      syncedPeers
    };
  }

  async deleteGlobalSkill(params: GlobalSkillDeleteParams): Promise<GlobalSkillDeleteResult> {
    const skillName = validateSkillName(params.name);

    const result = await this.mutex.runExclusive(async () => {
      if (!this.initialized) await this.initialize();
      await this.reconcileLocalDiskLocked();

      const targets: string[] = [];
      if (params.file) {
        const subFile = validateSkillSubpath(params.file);
        const relPath = `skills/${skillName}/${subFile}`;
        if (Object.hasOwn(this.manifest.entries, relPath) && !this.manifest.entries[relPath].deleted) {
          targets.push(relPath);
        }
      } else {
        const prefix = `skills/${skillName}/`;
        for (const entry of Object.values(this.manifest.entries)) {
          if (!entry.deleted && entry.relativePath.startsWith(prefix)) {
            targets.push(entry.relativePath);
          }
        }
      }

      if (targets.length === 0) {
        throw new Error(
          params.file
            ? `Global skill file not found: skills/${skillName}/${params.file}`
            : `Global skill not found: ${skillName}`
        );
      }

      const nowMs = this.now();
      let maxTs = nowMs;
      for (const relPath of targets) {
        const existing = this.manifest.entries[relPath];
        const absPath = this.resolveSafePath(relPath);
        await assertNoSymlinkInside(absPath, this.profileDir);
        await safeUnlink(absPath);
        await pruneEmptyDirs(path.dirname(absPath), this.profileDir);
        const updatedAtMs = Math.max(nowMs, (existing?.updatedAtMs ?? 0) + 1);
        maxTs = Math.max(maxTs, updatedAtMs);
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: "",
          bytes: 0,
          updatedAtMs,
          originNode: this.nodeName,
          deleted: true
        };
      }

      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, maxTs);
      await this.saveManifestLocked();
      return { deletedPaths: targets.sort(), updatedAtMs: maxTs };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      name: skillName,
      deletedPaths: result.deletedPaths,
      updatedAtMs: result.updatedAtMs,
      syncedPeers
    };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/internal/profile/")) return false;

    if (!verifyPeerAuthRequest(req, this.clusterId, this.clusterKey)) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_peer" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/profile/manifest") {
      const manifest = await this.getManifest();
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify(manifest));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/profile/file") {
      const rawPath = url.searchParams.get("path") || "";
      const relPath = validateProfileRelativePath(rawPath);
      if (!relPath) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_profile_path" }));
        return true;
      }
      await this.reconcileLocalDisk();
      const entry = Object.hasOwn(this.manifest.entries, relPath)
        ? this.manifest.entries[relPath]
        : undefined;
      if (!entry || entry.deleted) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return true;
      }
      try {
        const abs = this.resolveSafePath(relPath);
        await assertNoSymlinkInside(abs, this.profileDir);
        const content = await fs.readFile(abs, "utf8");
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-nomsod-sha256": entry.sha256
        });
        res.end(content);
      } catch {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/profile/notify") {
      void this.syncWithPeers().catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({ ok: true }));
      return true;
    }

    return false;
  }
}

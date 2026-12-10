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
  clipTextSafe,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isConfirmedMissing,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  nullProtoRecord,
  pruneEmptyDirs,
  readBoundedUtf8File,
  readUtf8Prefix,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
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
  reconcileIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".profile-manifest.json";
const MAX_PROFILE_FILE_BYTES = 512 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_PROFILE_ENTRIES = 1_000;
const MAX_REMOTE_MANIFEST_ENTRIES = 4_000;
const MAX_SYNC_BATCH_FILES = 200;
const MAX_SYNC_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_TOMBSTONES = 1_500;
const FRONTMATTER_PREFIX_BYTES = 16 * 1024;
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
  if (raw === undefined || raw === "") return "SKILL.md";
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) {
    throw new Error(`Invalid skill file path: ${raw.slice(0, 64)}`);
  }
  if (cleaned.length > 160) {
    throw new Error(`Skill file path is too long: ${cleaned.slice(0, 64)}`);
  }
  const segments = cleaned.split("/");
  if (segments.length > 4) {
    throw new Error(`Skill file path is nested too deeply: ${cleaned}`);
  }
  for (const seg of segments) {
    if (
      !seg ||
      seg.length > 64 ||
      seg === "." ||
      seg === ".." ||
      seg.startsWith(".") ||
      isWindowsReservedSegment(seg)
    ) {
      throw new Error(`Invalid skill file path segment: ${cleaned}`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(seg) || seg.toLowerCase().endsWith(".tmp")) {
      throw new Error(`Unsupported characters or extension in skill file path: ${cleaned}`);
    }
  }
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
  if (!subpath || !SKILL_NAME_RE.test(skillName) || isWindowsReservedSegment(skillName)) return null;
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
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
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
    return clipTextSafe(trimmed, 200);
  }
  return "";
}

function isRemoteEntryNewer(
  local: ProfileManifestEntry | undefined,
  remote: ProfileManifestEntry
): boolean {
  return isRemoteManifestEntryNewer(local, remote);
}

export class ClusterProfileStore {
  readonly profileDir: string;
  readonly nodeName: string;
  private readonly clusterId?: string;
  private readonly clusterKey?: string;
  private readonly resolvePeers?: ProfilePeerProvider;
  private readonly syncIntervalMs: number;
  private readonly tombstoneRetentionDays: number;
  private readonly reconcileIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private readonly mutex = new AsyncMutex();
  private manifest: ProfileManifest;
  private fileHashCache = new Map<
    string,
    { sha256: string; bytes: number; mtimeMs: number; size: number }
  >();
  private initialized = false;
  private lastReconcileMs = 0;
  private stopped = false;
  private syncTimer: NodeJS.Timeout | undefined;
  private notifyTimer: NodeJS.Timeout | undefined;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | undefined;
  private syncPending = false;
  private lastNotifyAtMs = 0;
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
    this.reconcileIntervalMs = clampInt(options.reconcileIntervalMs, 5_000, 0, 300_000);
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

  /** Detect full-path, file-vs-directory prefix, or directory-prefix case collisions across active entries. */
  private findCaseCollision(relPath: string): string | null {
    const lower = relPath.toLowerCase();
    const segs = relPath.split("/");
    for (const [key, entry] of Object.entries(this.manifest.entries)) {
      if (entry.deleted) continue;
      const keyLower = key.toLowerCase();
      if (key !== relPath && keyLower === lower) {
        return key;
      }
      // File-vs-directory prefix collision (e.g., skills/x/refs vs skills/x/refs/a.md)
      if (keyLower.startsWith(lower + "/") || lower.startsWith(keyLower + "/")) {
        return key;
      }
      // Intermediate directory segment case mismatch (e.g., skills/x/Refs/a.md vs skills/x/refs/b.md)
      const keySegs = key.split("/");
      const sharedDirs = Math.min(segs.length - 1, keySegs.length - 1);
      for (let i = 0; i < sharedDirs; i++) {
        if (segs[i].toLowerCase() !== keySegs[i].toLowerCase()) break;
        if (segs[i] !== keySegs[i]) {
          return key;
        }
      }
    }
    return null;
  }

  private activeEntryCount(): number {
    let count = 0;
    for (const entry of Object.values(this.manifest.entries)) {
      if (!entry.deleted) count += 1;
    }
    return count;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await fs.mkdir(this.profileDir, { recursive: true, mode: 0o700 });
      await assertNoSymlinkInside(this.profileDir, this.profileDir);
      try {
        const raw = await readBoundedUtf8File(
          this.manifestPath(),
          this.profileDir,
          MAX_MANIFEST_BYTES
        );
        const parsed = JSON.parse(raw) as Partial<ProfileManifest>;
        if (
          parsed &&
          parsed.version === 1 &&
          parsed.entries &&
          typeof parsed.entries === "object" &&
          !Array.isArray(parsed.entries)
        ) {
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
      await this.reconcileLocalDiskLocked();
      this.initialized = true;
    });
  }

  start(): void {
    this.stopped = false;
    void this.initialize()
      .then(() => this.syncWithPeers())
      .catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[profile-sync] startup sync failed: ${this.lastSyncError}`);
      });
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      if (this.stopped) return;
      void this.syncWithPeers().catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[profile-sync] periodic sync failed: ${this.lastSyncError}`);
      });
    }, this.syncIntervalMs);
    this.syncTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.syncPending = false;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = undefined;
    }
    await this.syncInFlight?.catch(() => undefined);
  }

  private pruneExcessTombstonesLocked(): void {
    const tombstones = Object.values(this.manifest.entries).filter(e => e.deleted);
    if (tombstones.length <= MAX_TOMBSTONES) return;
    tombstones.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    const removeCount = tombstones.length - MAX_TOMBSTONES;
    for (let i = 0; i < removeCount; i++) {
      delete this.manifest.entries[tombstones[i].relativePath];
    }
  }

  private async saveManifestLocked(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
    this.pruneExcessTombstonesLocked();
    await assertNoSymlinkInside(this.manifestPath(), this.profileDir);
    let json = JSON.stringify(this.manifest, null, 2) + "\n";
    if (Buffer.byteLength(json, "utf8") > MAX_MANIFEST_BYTES) {
      const tombstones = Object.values(this.manifest.entries)
        .filter(e => e.deleted)
        .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      for (const tombstone of tombstones) {
        delete this.manifest.entries[tombstone.relativePath];
        json = JSON.stringify(this.manifest, null, 2) + "\n";
        if (Buffer.byteLength(json, "utf8") <= MAX_MANIFEST_BYTES) break;
      }
      if (Buffer.byteLength(json, "utf8") > MAX_MANIFEST_BYTES) {
        json = JSON.stringify(this.manifest);
      }
    }
    await atomicWriteUtf8(this.manifestPath(), json);
  }

  private async scanDiskFiles(): Promise<{
    files: Map<string, { sha256: string; bytes: number; mtimeMs: number }>;
    presentPaths: Set<string>;
  }> {
    const files = new Map<string, { sha256: string; bytes: number; mtimeMs: number }>();
    const presentPaths = new Set<string>();

    const inspectFile = async (relPath: string, absPath: string) => {
      try {
        await assertNoSymlinkInside(absPath, this.profileDir);
        const lstat = await fs.lstat(absPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) return;
        presentPaths.add(relPath);
        if (lstat.size > MAX_PROFILE_FILE_BYTES) {
          this.fileHashCache.delete(relPath);
          this.log("warn", `[profile-sync] skipping oversize file (${lstat.size} bytes): ${relPath}`);
          return;
        }
        const cached = this.fileHashCache.get(relPath);
        if (cached && cached.mtimeMs === lstat.mtimeMs && cached.size === lstat.size) {
          files.set(relPath, {
            sha256: cached.sha256,
            bytes: cached.bytes,
            mtimeMs: Math.round(lstat.mtimeMs)
          });
          return;
        }
        const buf = await fs.readFile(absPath);
        if (buf.length > MAX_PROFILE_FILE_BYTES) {
          this.fileHashCache.delete(relPath);
          return;
        }
        const content = decodeStrictUtf8Buffer(buf);
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > MAX_PROFILE_FILE_BYTES) {
          this.fileHashCache.delete(relPath);
          return;
        }
        const sha256 = sha256Utf8(content);
        this.fileHashCache.set(relPath, {
          sha256,
          bytes,
          mtimeMs: lstat.mtimeMs,
          size: lstat.size
        });
        files.set(relPath, {
          sha256,
          bytes,
          mtimeMs: Math.round(lstat.mtimeMs)
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          presentPaths.add(relPath);
        }
      }
    };

    await inspectFile("AGENTS.md", path.join(this.profileDir, "AGENTS.md"));

    const skillsRoot = path.join(this.profileDir, "skills");
    try {
      await assertNoSymlinkInside(skillsRoot, this.profileDir);
    } catch {
      return { files, presentPaths };
    }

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
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(dir, entry.name);
        const rel = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await walkSkills(abs, rel, depth + 1);
        } else if (entry.isFile()) {
          const valid = validateProfileRelativePath(rel);
          if (valid && valid === rel) {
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
      if (!existing) {
        const clampedMtime = Math.max(0, Math.min(file.mtimeMs, nowMs));
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: file.sha256,
          bytes: file.bytes,
          updatedAtMs: clampedMtime,
          originNode: this.nodeName
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, clampedMtime);
        changed = true;
      } else if (existing.deleted) {
        if (file.mtimeMs <= existing.updatedAtMs) {
          const abs = this.resolveSafePath(relPath);
          try {
            await assertNoSymlinkInside(abs, this.profileDir);
            await safeUnlink(abs);
            await pruneEmptyDirs(path.dirname(abs), this.profileDir);
          } catch {}
          this.fileHashCache.delete(relPath);
          continue;
        }
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
        this.manifest.entries[relPath] = {
          relativePath: relPath,
          sha256: file.sha256,
          bytes: file.bytes,
          updatedAtMs,
          originNode: this.nodeName
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      } else if (existing.sha256 !== file.sha256) {
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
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
        const abs = this.resolveSafePath(relPath);
        if (!(await isConfirmedMissing(abs))) continue;
        this.fileHashCache.delete(relPath);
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

    const tombstoneCutoff = nowMs - this.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
    for (const [relPath, existing] of Object.entries(this.manifest.entries)) {
      if (existing.deleted && existing.updatedAtMs < tombstoneCutoff) {
        delete this.manifest.entries[relPath];
        changed = true;
      }
    }

    this.lastReconcileMs = nowMs;
    if (changed) {
      await this.saveManifestLocked();
    }
    return changed;
  }

  async reconcileLocalDisk(force = true): Promise<boolean> {
    if (!this.initialized) await this.initialize();
    if (
      !force &&
      this.reconcileIntervalMs > 0 &&
      this.now() - this.lastReconcileMs < this.reconcileIntervalMs
    ) {
      return false;
    }
    return this.mutex.runExclusive(async () => {
      if (
        !force &&
        this.reconcileIntervalMs > 0 &&
        this.now() - this.lastReconcileMs < this.reconcileIntervalMs
      ) {
        return false;
      }
      return this.reconcileLocalDiskLocked();
    });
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
    if (this.stopped || !this.resolvePeers || !this.clusterId || !this.clusterKey) return 0;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return 0;
    }
    if (!peers.length) return 0;

    const results = await Promise.all(
      peers.map(async base => {
        try {
          const cleanBase = base.replace(/\/$/, "");
          const target = "/internal/profile/notify";
          const { headers, reqNonce } = createPeerRequestAuth(
            this.clusterId!,
            this.clusterKey!,
            "POST",
            cleanBase,
            target
          );
          const res = await httpRequestBuffer(
            cleanBase + target,
            "POST",
            16 * 1024,
            2_500,
            headers
          );
          if (!res || res.status < 200 || res.status >= 300) return false;
          const sig = String(res.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(this.clusterId!, this.clusterKey!, reqNonce, res.status, res.body, sig)) {
            return false;
          }
          const parsed = JSON.parse(decodeStrictUtf8Buffer(res.body)) as { ok?: boolean; synced?: boolean };
          return parsed?.ok === true && parsed?.synced === true;
        } catch {
          return false;
        }
      })
    );
    return results.filter(Boolean).length;
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.stopped) return { peersReached: 0, applied: 0 };
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }

    this.syncPending = false;
    let run!: Promise<{ peersReached: number; applied: number }>;
    run = (async () => {
      let totalPeersReached = 0;
      let totalApplied = 0;

      try {
        do {
          if (this.stopped) break;
          this.syncPending = false;
          const pass = await this.syncWithPeersOnce();
          totalPeersReached = Math.max(totalPeersReached, pass.peersReached);
          totalApplied += pass.applied;
        } while (this.syncPending && !this.stopped);
      } catch (error) {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[profile-sync] sync failed: ${this.lastSyncError}`);
      } finally {
        if (this.syncInFlight === run) {
          this.syncInFlight = undefined;
        }
      }

      return { peersReached: totalPeersReached, applied: totalApplied };
    })();

    this.syncInFlight = run;
    return run;
  }

  private async syncWithPeersOnce(): Promise<{ peersReached: number; applied: number }> {
    await this.reconcileLocalDisk();
    if (!this.resolvePeers) {
      return { peersReached: 0, applied: 0 };
    }
    if (!this.clusterId || !this.clusterKey) {
      this.lastSyncError = "clusterKey/clusterId not configured; peer sync skipped";
      return { peersReached: 0, applied: 0 };
    }

    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch (error) {
      this.lastSyncError = error instanceof Error ? error.message : String(error);
      return { peersReached: 0, applied: 0 };
    }

    let peersReached = 0;
    let applied = 0;
    let lastErr: string | null = null;
    const nowMs = this.now();

    for (const base of peers) {
      if (this.stopped) break;
      const cleanBase = base.replace(/\/$/, "");
      try {
      const manifestTarget = "/internal/profile/manifest";
      const manifestAuth = createPeerRequestAuth(
        this.clusterId,
        this.clusterKey,
        "GET",
        cleanBase,
        manifestTarget
      );
      const res = await httpRequestBuffer(
        `${cleanBase}${manifestTarget}`,
        "GET",
        MAX_MANIFEST_BYTES,
        3_000,
        manifestAuth.headers
      );
      if (!res || res.status !== 200) {
        lastErr = `peer ${cleanBase} manifest returned ${res ? res.status : "unreachable"}`;
        continue;
      }

      const peerSig = String(res.headers["x-nomsod-peer-sig"] || "");
      if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, manifestAuth.reqNonce, res.status, res.body, peerSig)) {
        lastErr = `peer ${cleanBase} manifest signature verification failed`;
        this.log("warn", `[profile-sync] ${lastErr}`);
        continue;
      }

      let remote: ProfileManifest;
      try {
        remote = JSON.parse(decodeStrictUtf8Buffer(res.body)) as ProfileManifest;
      } catch {
        lastErr = `invalid manifest JSON from ${cleanBase}`;
        continue;
      }
      if (
        !remote ||
        remote.version !== 1 ||
        !remote.entries ||
        typeof remote.entries !== "object" ||
        Array.isArray(remote.entries)
      ) {
        lastErr = `invalid manifest structure from ${cleanBase}`;
        continue;
      }
      peersReached += 1;

      const downloadedFiles = new Map<string, { entry: ProfileManifestEntry; content: string }>();
      const pendingDeletes: ProfileManifestEntry[] = [];
      const rawEntries = Object.entries(remote.entries);
      if (rawEntries.length > MAX_REMOTE_MANIFEST_ENTRIES) {
        lastErr = `remote manifest from ${cleanBase} exceeded ${MAX_REMOTE_MANIFEST_ENTRIES} entries; truncating`;
        this.log("warn", `[profile-sync] ${lastErr}`);
      }
      const boundedEntries = rawEntries.slice(0, MAX_REMOTE_MANIFEST_ENTRIES);
      const tombstoneCutoff = nowMs - this.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
      const baseActiveCount = this.activeEntryCount();
      let deletableLocalCount = 0;
      for (const [rawKey, remoteEntry] of boundedEntries) {
        const relPath = validateProfileRelativePath(rawKey);
        if (!relPath || !remoteEntry?.deleted) continue;
        if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) continue;
        const localSnapshot = Object.hasOwn(this.manifest.entries, relPath)
          ? this.manifest.entries[relPath]
          : undefined;
        if (localSnapshot && !localSnapshot.deleted && remoteEntry.updatedAtMs > localSnapshot.updatedAtMs) {
          deletableLocalCount += 1;
        }
      }
      let projectedAdded = 0;
      let batchBytes = 0;

      for (const [rawKey, remoteEntry] of boundedEntries) {
        if (this.stopped) break;
        try {
          const relPath = validateProfileRelativePath(rawKey);
          if (!relPath || !remoteEntry) continue;
          if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) {
            lastErr = `rejected out-of-range timestamp for ${relPath}`;
            this.log("warn", `[profile-sync] ${lastErr} from ${cleanBase}`);
            continue;
          }

          const normalizedRemote: ProfileManifestEntry = {
            relativePath: relPath,
            sha256: typeof remoteEntry.sha256 === "string" ? remoteEntry.sha256 : "",
            bytes: typeof remoteEntry.bytes === "number" ? remoteEntry.bytes : 0,
            updatedAtMs: remoteEntry.updatedAtMs,
            originNode:
              typeof remoteEntry.originNode === "string"
                ? clipTextSafe(remoteEntry.originNode, 64)
                : typeof remote.nodeName === "string"
                  ? clipTextSafe(remote.nodeName, 64)
                  : "peer",
            ...(remoteEntry.deleted ? { deleted: true } : {})
          };

          const localSnapshot = Object.hasOwn(this.manifest.entries, relPath)
            ? this.manifest.entries[relPath]
            : undefined;
          if (!isRemoteEntryNewer(localSnapshot, normalizedRemote)) continue;

          if (normalizedRemote.deleted) {
            if (!localSnapshot && normalizedRemote.updatedAtMs < tombstoneCutoff) {
              continue;
            }
            if (pendingDeletes.length >= MAX_TOMBSTONES) {
              lastErr = `pending delete batch capped at ${MAX_TOMBSTONES}`;
              continue;
            }
            pendingDeletes.push(normalizedRemote);
            continue;
          }

          if (!SHA256_HEX_RE.test(normalizedRemote.sha256)) {
            lastErr = `skipping ${relPath}: missing/invalid sha256`;
            continue;
          }
          if (normalizedRemote.bytes < 0 || normalizedRemote.bytes > MAX_PROFILE_FILE_BYTES) {
            lastErr = `skipping ${relPath}: advertised bytes (${normalizedRemote.bytes}) exceeds cap`;
            continue;
          }
          if ((!localSnapshot || localSnapshot.deleted) && baseActiveCount - deletableLocalCount + projectedAdded >= MAX_PROFILE_ENTRIES) {
            lastErr = `max profile entries (${MAX_PROFILE_ENTRIES}) reached; skipping download of ${relPath}`;
            continue;
          }
          if (downloadedFiles.size >= MAX_SYNC_BATCH_FILES || batchBytes >= MAX_SYNC_BUFFER_BYTES) {
            lastErr = `profile sync batch cap reached (${downloadedFiles.size} files, ${batchBytes} bytes)`;
            break;
          }

          const fileTarget = `/internal/profile/file?path=${encodeURIComponent(relPath)}`;
          const fileAuth = createPeerRequestAuth(
            this.clusterId,
            this.clusterKey,
            "GET",
            cleanBase,
            fileTarget
          );
          const fileRes = await httpRequestBuffer(
            `${cleanBase}${fileTarget}`,
            "GET",
            MAX_PROFILE_FILE_BYTES,
            3_000,
            fileAuth.headers
          );
          if (!fileRes || fileRes.status !== 200) {
            lastErr = `file fetch failed for ${relPath} (${fileRes ? fileRes.status : "unreachable"})`;
            continue;
          }

          const fileSig = String(fileRes.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, fileAuth.reqNonce, fileRes.status, fileRes.body, fileSig)) {
            lastErr = `file signature verification failed for ${relPath}`;
            this.log("warn", `[profile-sync] ${lastErr}`);
            continue;
          }

          const content = decodeStrictUtf8Buffer(fileRes.body);
          const contentBytes = Buffer.byteLength(content, "utf8");
          if (contentBytes > MAX_PROFILE_FILE_BYTES) {
            lastErr = `file ${relPath} exceeds byte cap`;
            continue;
          }
          if (batchBytes + contentBytes > MAX_SYNC_BUFFER_BYTES) {
            lastErr = `profile sync batch buffer cap (${MAX_SYNC_BUFFER_BYTES} bytes) exceeded`;
            break;
          }
          const actualSha = sha256Utf8(content);
          if (actualSha !== normalizedRemote.sha256) {
            lastErr = `sha256 mismatch for ${relPath} from ${cleanBase}`;
            this.log("warn", `[profile-sync] ${lastErr}`);
            continue;
          }

          if (!localSnapshot || localSnapshot.deleted) {
            projectedAdded += 1;
          }
          batchBytes += contentBytes;
          downloadedFiles.set(relPath, {
            entry: {
              ...normalizedRemote,
              sha256: actualSha,
              bytes: contentBytes
            },
            content
          });
        } catch (entryErr) {
          lastErr = `failed fetching ${rawKey}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`;
        }
      }

      if (downloadedFiles.size > 0 || pendingDeletes.length > 0) {
        const peerApplied = await this.mutex.runExclusive(async () => {
          let dirty = false;
          let count = 0;

          try {
            for (const delEntry of pendingDeletes) {
              try {
                const relPath = delEntry.relativePath;
                const current = Object.hasOwn(this.manifest.entries, relPath)
                  ? this.manifest.entries[relPath]
                  : undefined;
                if (!isRemoteEntryNewer(current, delEntry)) continue;
                const absPath = this.resolveSafePath(relPath);
                if (!this.findCaseCollision(relPath)) {
                  await assertNoSymlinkInside(absPath, this.profileDir);
                  await safeUnlink(absPath);
                  await pruneEmptyDirs(path.dirname(absPath), this.profileDir);
                }
                this.fileHashCache.delete(relPath);
                this.manifest.entries[relPath] = delEntry;
                this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, delEntry.updatedAtMs);
                dirty = true;
                count += 1;
              } catch (err) {
                lastErr = `delete commit failed for ${delEntry.relativePath}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }

            for (const [relPath, { entry, content }] of downloadedFiles.entries()) {
              try {
                const current = Object.hasOwn(this.manifest.entries, relPath)
                  ? this.manifest.entries[relPath]
                  : undefined;
                if (!isRemoteEntryNewer(current, entry)) continue;
                if ((!current || current.deleted) && this.activeEntryCount() >= MAX_PROFILE_ENTRIES) {
                  lastErr = `max profile entries (${MAX_PROFILE_ENTRIES}) reached`;
                  continue;
                }
                if (this.findCaseCollision(relPath)) {
                  lastErr = `case-variant collision for ${relPath}`;
                  continue;
                }
                const absPath = this.resolveSafePath(relPath);
                await assertNoSymlinkInside(absPath, this.profileDir);
                await atomicWriteUtf8(absPath, content);
                this.fileHashCache.delete(relPath);
                this.manifest.entries[relPath] = entry;
                this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, entry.updatedAtMs);
                dirty = true;
                count += 1;
              } catch (err) {
                lastErr = `write commit failed for ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          } finally {
            if (dirty) {
              await this.saveManifestLocked();
            }
          }
          return count;
        });
        applied += peerApplied;
      }
      } catch (peerErr) {
        lastErr = `peer ${cleanBase} sync error: ${peerErr instanceof Error ? peerErr.message : String(peerErr)}`;
        this.log("warn", `[profile-sync] ${lastErr}`);
      }
    }

    if (applied > 0) {
      this.log("info", `[profile-sync] applied ${applied} profile update(s) from ${peersReached} peer(s)`);
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = lastErr;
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
    const maxSkills = clampInt(options?.maxSkills, DEFAULT_MAX_SKILLS, 0, MAX_SKILLS_CAP);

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
        const raw = await readBoundedUtf8File(abs, this.profileDir, MAX_PROFILE_FILE_BYTES);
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
          const raw = await readUtf8Prefix(abs, this.profileDir, FRONTMATTER_PREFIX_BYTES);
          const { fields, body } = extractFrontmatterAndBody(raw);
          if (fields.name && fields.name !== skillName) {
            displayName = clipTextSafe(fields.name, 120);
          }
          const rawDesc = fields.description || fallbackDescriptionFromBody(body);
          description = clipTextSafe(rawDesc, MAX_DESCRIPTION_CHARS);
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
    const content = await readBoundedUtf8File(abs, this.profileDir, MAX_PROFILE_FILE_BYTES);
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

    // Initialize BEFORE acquiring mutex to prevent non-re-entrant deadlock (P0-1)
    if (!this.initialized) await this.initialize();

    const result = await this.mutex.runExclusive(async () => {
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
      this.fileHashCache.delete("AGENTS.md");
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

    if (!this.initialized) await this.initialize();

    const result = await this.mutex.runExclusive(async () => {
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
      if (!activeExists && this.activeEntryCount() >= MAX_PROFILE_ENTRIES) {
        throw new Error(`Profile exceeds maximum active entries (${MAX_PROFILE_ENTRIES}).`);
      }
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
      this.fileHashCache.delete(relPath);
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

    if (!this.initialized) await this.initialize();

    const result = await this.mutex.runExclusive(async () => {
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
      let dirty = false;
      const deletedPaths: string[] = [];
      try {
        for (const relPath of targets) {
          const existing = this.manifest.entries[relPath];
          const absPath = this.resolveSafePath(relPath);
          await assertNoSymlinkInside(absPath, this.profileDir);
          await safeUnlink(absPath);
          await pruneEmptyDirs(path.dirname(absPath), this.profileDir);
          this.fileHashCache.delete(relPath);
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
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
          deletedPaths.push(relPath);
          dirty = true;
        }
      } finally {
        if (dirty) {
          await this.saveManifestLocked();
        }
      }
      return { deletedPaths: deletedPaths.sort(), updatedAtMs: maxTs };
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

    const requestTarget = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(req, requestTarget, this.clusterId, this.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_peer" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/profile/manifest") {
      const manifest = await this.getManifest();
      const body = JSON.stringify(manifest);
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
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
      await this.reconcileLocalDisk(false);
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
        const content = await readBoundedUtf8File(abs, this.profileDir, MAX_PROFILE_FILE_BYTES);
        const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, content);
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-nomsod-sha256": entry.sha256,
          "x-nomsod-peer-sig": sig
        });
        res.end(content);
      } catch {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/profile/notify") {
      if (this.stopped) {
        const body = JSON.stringify({ ok: false, synced: false, error: "stopped" });
        const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 503, body);
        res.writeHead(503, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-nomsod-peer-sig": sig
        });
        res.end(body);
        return true;
      }

      const nowMs = this.now();
      let syncPromise: Promise<{ peersReached: number; applied: number }> | undefined;
      if (this.syncInFlight) {
        this.syncPending = true;
        syncPromise = this.syncInFlight;
      } else if (nowMs - this.lastNotifyAtMs >= 250 || nowMs < this.lastNotifyAtMs) {
        this.lastNotifyAtMs = nowMs;
        syncPromise = this.syncWithPeers().catch(error => {
          this.lastSyncError = error instanceof Error ? error.message : String(error);
          return { peersReached: 0, applied: 0 };
        });
      } else if (!this.notifyTimer) {
        this.notifyTimer = setTimeout(() => {
          this.notifyTimer = undefined;
          if (this.stopped) return;
          this.lastNotifyAtMs = this.now();
          void this.syncWithPeers().catch(error => {
            this.lastSyncError = error instanceof Error ? error.message : String(error);
          });
        }, 250);
        this.notifyTimer.unref();
      }

      let synced = false;
      if (syncPromise) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          synced = await Promise.race([
            syncPromise.then(() => !this.stopped && !this.syncPending),
            new Promise<boolean>(resolve => {
              timer = setTimeout(() => resolve(false), 1_500);
              timer.unref();
            })
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      const body = JSON.stringify({ ok: true, synced });
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    return false;
  }
}

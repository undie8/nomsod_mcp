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
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clampInt,
  clipTextSafe,
  decodeStrictUtf8Buffer,
  isConfirmedMissing,
  nullProtoRecord,
  pruneEmptyDirs,
  readBoundedUtf8File,
  readUtf8Prefix,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import {
  DEFAULT_MAX_POLICY_BYTES,
  DEFAULT_MAX_SKILLS,
  FRONTMATTER_PREFIX_BYTES,
  MANIFEST_FILENAME,
  MAX_DESCRIPTION_CHARS,
  MAX_MANIFEST_BYTES,
  MAX_POLICY_BYTES,
  MAX_PROFILE_ENTRIES,
  MAX_PROFILE_FILE_BYTES,
  MAX_SKILLS_CAP,
  MAX_TOMBSTONES,
  MIN_POLICY_BYTES,
  extractFrontmatterAndBody,
  fallbackDescriptionFromBody,
  findProfileCaseCollision,
  resolveSafeProfilePath,
  truncateUtf8,
  validateProfileRelativePath,
  validateSkillName,
  validateSkillSubpath
} from "./profile-store-helpers.js";
import {
  notifyProfilePeers,
  serveProfilePeerHttp,
  syncProfileWithPeersOnce,
  type ProfilePeerSyncContext
} from "./profile-store-peer-sync.js";

export {
  validateProfileRelativePath,
  validateSkillName,
  validateSkillSubpath
};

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
    return resolveSafeProfilePath(this.profileDir, relativePath);
  }

  private findCaseCollision(relPath: string): string | null {
    return findProfileCaseCollision(this.manifest.entries, relPath);
  }

  private activeEntryCount(): number {
    let count = 0;
    for (const entry of Object.values(this.manifest.entries)) {
      if (!entry.deleted) count += 1;
    }
    return count;
  }

  private peerSyncContext(): ProfilePeerSyncContext {
    return {
      profileDir: this.profileDir,
      clusterId: this.clusterId,
      clusterKey: this.clusterKey,
      tombstoneRetentionDays: this.tombstoneRetentionDays,
      mutex: this.mutex,
      resolvePeers: this.resolvePeers,
      isStopped: () => this.stopped,
      now: this.now,
      log: this.log,
      getManifestRef: () => this.manifest,
      getManifestCopy: () => this.getManifest(),
      reconcileLocalDisk: (force?: boolean) => this.reconcileLocalDisk(force),
      saveManifestLocked: () => this.saveManifestLocked(),
      activeEntryCount: () => this.activeEntryCount(),
      deleteFileHashCache: (relPath: string) => {
        this.fileHashCache.delete(relPath);
      },
      setLastSyncState: state => {
        this.lastSyncAt = state.lastSyncAt;
        this.lastSyncPeersReached = state.lastSyncPeersReached;
        this.lastSyncApplied = state.lastSyncApplied;
        this.lastSyncError = state.lastSyncError;
      },
      setLastSyncError: (err: string) => {
        this.lastSyncError = err;
      },
      handleNotify: () => this.handlePeerNotify()
    };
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
    return notifyProfilePeers(this.peerSyncContext());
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
          const pass = await syncProfileWithPeersOnce(this.peerSyncContext());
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

  private async handlePeerNotify(): Promise<boolean> {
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

    if (!syncPromise) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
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
    return serveProfilePeerHttp(this.peerSyncContext(), req, res, url);
  }
}

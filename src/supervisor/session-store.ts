import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import type {
  SessionCheckpoint,
  SessionCloseParams,
  SessionCloseResult,
  SessionGetParams,
  SessionGetResult,
  SessionListItem,
  SessionListParams,
  SessionListResult,
  SessionManifest,
  SessionManifestEntry,
  SessionRecord,
  SessionSaveParams,
  SessionSaveResult,
  SessionSyncStatus
} from "../shared/session-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clampInt,
  clipTextSafe,
  decodeStrictUtf8Buffer,
  isConfirmedMissing,
  isWindowsReservedSegment,
  normalizeOptionalEmail,
  normalizeOptionalHttpsUrl,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import { searchWeightedDocuments } from "./search-index.js";
import {
  SESSION_ID_RE,
  generateSessionId,
  isValidSessionRecord,
  normalizeStringList,
  parseSessionGetQuery,
  scoreSessionQuery,
  validateSessionId,
  type SessionQueryMatch
} from "./session-store-helpers.js";
import {
  notifySessionPeers,
  serveSessionPeerHttp,
  syncSessionStoreWithPeersOnce,
  type SessionPeerSyncContext
} from "./session-store-peer-sync.js";

export {
  parseSessionGetQuery,
  scoreSessionQuery,
  validateSessionId,
  type SessionQueryMatch
};

export type SessionPeerProvider = () => Promise<string[]>;

export interface ClusterSessionStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId?: string;
  clusterKey?: string;
  sessionsDir?: string;
  resolvePeers?: SessionPeerProvider;
  syncIntervalMs?: number;
  maxFieldChars?: number;
  maxListItems?: number;
  maxItemChars?: number;
  maxCheckpoints?: number;
  maxFileBytes?: number;
  retentionDays?: number;
  maxClosedSessions?: number;
  tombstoneRetentionDays?: number;
  reconcileIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".sessions-manifest.json";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVE_SESSIONS = 500;
const MAX_REMOTE_MANIFEST_ENTRIES = 4_000;
const MAX_SYNC_BATCH_FILES = 200;
const MAX_SYNC_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_TOMBSTONES = 1_500;
const COMPACT_SUMMARY_CHARS = 1_000;
const COMPACT_STATE_CHARS = 1_600;
const COMPACT_DEFAULT_CHECKPOINTS = 5;
const COMPACT_LIST_ITEMS = 10;
const COMPACT_LIST_ITEM_CHARS = 240;
const STALE_ACTIVE_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STALE_IDS_REPORTED = 20;

export class ClusterSessionStore {
  readonly sessionsDir: string;
  readonly nodeName: string;
  private readonly clusterId?: string;
  private readonly clusterKey?: string;
  private readonly resolvePeers?: SessionPeerProvider;
  private readonly syncIntervalMs: number;
  private readonly maxFieldChars: number;
  private readonly maxListItems: number;
  private readonly maxItemChars: number;
  private readonly maxCheckpoints: number;
  private readonly maxFileBytes: number;
  private readonly retentionDays: number;
  private readonly maxClosedSessions: number;
  private readonly tombstoneRetentionDays: number;
  private readonly reconcileIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private readonly mutex = new AsyncMutex();
  private manifest: SessionManifest;
  private statusCache = new Map<string, "active" | "done">();
  private recordCache = new Map<
    string,
    { record: SessionRecord; sha256: string; mtimeMs: number; size: number }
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

  constructor(options: ClusterSessionStoreOptions) {
    this.nodeName = options.nodeName;
    this.clusterId = options.clusterId;
    this.clusterKey = options.clusterKey;
    this.sessionsDir = path.resolve(
      options.sessionsDir || path.join(options.rootDir, "data", "sessions")
    );
    this.resolvePeers = options.resolvePeers;
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 30_000);
    this.maxFieldChars = clampInt(options.maxFieldChars, 8_000, 500, 64_000);
    this.maxListItems = clampInt(options.maxListItems, 50, 5, 200);
    this.maxItemChars = clampInt(options.maxItemChars, 600, 100, 4_000);
    this.maxCheckpoints = clampInt(options.maxCheckpoints, 50, 5, 500);
    this.maxFileBytes = clampInt(options.maxFileBytes, 256 * 1024, 16 * 1024, 2 * 1024 * 1024);
    this.retentionDays = clampInt(options.retentionDays, 30, 0, 3650);
    this.maxClosedSessions = clampInt(options.maxClosedSessions, 100, 5, 1000);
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
      entries: nullProtoRecord<SessionManifestEntry>()
    };
  }

  private manifestPath(): string {
    return path.join(this.sessionsDir, MANIFEST_FILENAME);
  }

  private sessionFilePath(sessionId: string): string {
    const valid = validateSessionId(sessionId);
    const full = path.resolve(this.sessionsDir, `${valid}.json`);
    const base = path.resolve(this.sessionsDir);
    if (!full.startsWith(base + path.sep)) {
      throw new Error(`Session path escapes directory: ${sessionId}`);
    }
    return full;
  }

  private activeSessionCount(): number {
    let count = 0;
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted) continue;
      if ((this.statusCache.get(entry.sessionId) ?? "active") === "active") count += 1;
    }
    return count;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await fs.mkdir(this.sessionsDir, { recursive: true, mode: 0o700 });
      await assertNoSymlinkInside(this.sessionsDir, this.sessionsDir);
      try {
        const raw = await readBoundedUtf8File(
          this.manifestPath(),
          this.sessionsDir,
          MAX_MANIFEST_BYTES
        );
        const parsed = JSON.parse(raw) as Partial<SessionManifest>;
        if (
          parsed &&
          parsed.version === 1 &&
          parsed.entries &&
          typeof parsed.entries === "object" &&
          !Array.isArray(parsed.entries)
        ) {
          const cleanEntries = nullProtoRecord<SessionManifestEntry>();
          for (const [key, entry] of Object.entries(parsed.entries)) {
            if (!SESSION_ID_RE.test(key) || isWindowsReservedSegment(key) || !entry || typeof entry !== "object") {
              continue;
            }
            cleanEntries[key] = {
              sessionId: key,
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
        // Fresh directory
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
        this.log("warn", `[session-sync] startup sync failed: ${this.lastSyncError}`);
      });
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      if (this.stopped) return;
      void this.syncWithPeers().catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[session-sync] periodic sync failed: ${this.lastSyncError}`);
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
      delete this.manifest.entries[tombstones[i].sessionId];
    }
  }

  private async saveManifestLocked(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
    this.pruneExcessTombstonesLocked();
    await assertNoSymlinkInside(this.manifestPath(), this.sessionsDir);
    let json = JSON.stringify(this.manifest, null, 2) + "\n";
    if (Buffer.byteLength(json, "utf8") > MAX_MANIFEST_BYTES) {
      const tombstones = Object.values(this.manifest.entries)
        .filter(e => e.deleted)
        .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      for (const tombstone of tombstones) {
        delete this.manifest.entries[tombstone.sessionId];
        json = JSON.stringify(this.manifest, null, 2) + "\n";
        if (Buffer.byteLength(json, "utf8") <= MAX_MANIFEST_BYTES) break;
      }
      if (Buffer.byteLength(json, "utf8") > MAX_MANIFEST_BYTES) {
        json = JSON.stringify(this.manifest);
      }
    }
    await atomicWriteUtf8(this.manifestPath(), json);
  }

  private putRecordCache(
    sessionId: string,
    entry: { record: SessionRecord; sha256: string; mtimeMs: number; size: number }
  ): void {
    this.recordCache.delete(sessionId);
    this.recordCache.set(sessionId, entry);
    while (this.recordCache.size > 500) {
      const oldestKey = this.recordCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.recordCache.delete(oldestKey);
    }
  }

  private async readSessionRecord(sessionId: string): Promise<SessionRecord | null> {
    const cached = this.recordCache.get(sessionId);
    if (cached) {
      this.recordCache.delete(sessionId);
      this.recordCache.set(sessionId, cached);
      return cached.record;
    }
    try {
      const abs = this.sessionFilePath(sessionId);
      const stat = await fs.lstat(abs);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > this.maxFileBytes) return null;
      const raw = await readBoundedUtf8File(abs, this.sessionsDir, this.maxFileBytes);
      const parsed = JSON.parse(raw);
      if (!isValidSessionRecord(parsed, sessionId)) return null;
      this.putRecordCache(sessionId, {
        record: parsed,
        sha256: sha256Utf8(raw),
        mtimeMs: stat.mtimeMs,
        size: stat.size
      });
      return parsed;
    } catch {
      return null;
    }
  }

  private async reconcileLocalDiskLocked(): Promise<boolean> {
    let entries;
    try {
      await assertNoSymlinkInside(this.sessionsDir, this.sessionsDir);
      entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    } catch {
      return false;
    }

    const onDisk = new Map<
      string,
      {
        sha256: string;
        bytes: number;
        mtimeMs: number;
        status?: "active" | "done";
        parsedUpdatedAtMs?: number;
        parsedOriginNode?: string;
      }
    >();
    const presentIds = new Set<string>();

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const sessionId = entry.name.slice(0, -5);
      if (!SESSION_ID_RE.test(sessionId) || isWindowsReservedSegment(sessionId)) continue;
      try {
        const abs = path.join(this.sessionsDir, entry.name);
        const stat = await fs.lstat(abs);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > this.maxFileBytes) {
          this.recordCache.delete(sessionId);
          continue;
        }
        const existing = Object.hasOwn(this.manifest.entries, sessionId)
          ? this.manifest.entries[sessionId]
          : undefined;
        const cached = this.recordCache.get(sessionId);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          if (existing?.deleted) {
            const recordUpdatedAtMs =
              typeof cached.record.updatedAtMs === "number" && Number.isFinite(cached.record.updatedAtMs)
                ? cached.record.updatedAtMs
                : Math.round(stat.mtimeMs);
            if (recordUpdatedAtMs <= existing.updatedAtMs) {
              await safeUnlink(abs).catch(() => undefined);
              this.recordCache.delete(sessionId);
              this.statusCache.delete(sessionId);
              continue;
            }
          }
          presentIds.add(sessionId);
          onDisk.set(sessionId, {
            sha256: cached.sha256,
            bytes: stat.size,
            mtimeMs: Math.round(stat.mtimeMs),
            status: cached.record.status,
            parsedUpdatedAtMs: cached.record.updatedAtMs,
            parsedOriginNode: cached.record.originNode
          });
          continue;
        }
        const buf = await fs.readFile(abs);
        if (buf.length > this.maxFileBytes) {
          this.recordCache.delete(sessionId);
          continue;
        }
        const content = decodeStrictUtf8Buffer(buf);
        const sha = sha256Utf8(content);
        let parsedRecord: SessionRecord | null = null;
        let parsedStatus: "active" | "done" | undefined;
        let parsedUpdatedAtMs: number | undefined;
        let parsedOriginNode: string | undefined;
        try {
          const parsed = JSON.parse(content);
          if (isValidSessionRecord(parsed, sessionId)) {
            parsedRecord = parsed;
            parsedStatus = parsed.status;
            parsedUpdatedAtMs = parsed.updatedAtMs;
            parsedOriginNode = parsed.originNode;
          }
        } catch {
          // Invalid JSON handled below
        }
        if (existing?.deleted) {
          const recordUpdatedAtMs =
            typeof parsedUpdatedAtMs === "number" && Number.isFinite(parsedUpdatedAtMs)
              ? parsedUpdatedAtMs
              : Math.round(stat.mtimeMs);
          if (recordUpdatedAtMs <= existing.updatedAtMs) {
            await safeUnlink(abs).catch(() => undefined);
            this.recordCache.delete(sessionId);
            this.statusCache.delete(sessionId);
            continue;
          }
        }
        if (parsedRecord) {
          this.putRecordCache(sessionId, {
            record: parsedRecord,
            sha256: sha,
            mtimeMs: stat.mtimeMs,
            size: stat.size
          });
        } else {
          this.recordCache.delete(sessionId);
        }
        presentIds.add(sessionId);
        onDisk.set(sessionId, {
          sha256: sha,
          bytes: Buffer.byteLength(content, "utf8"),
          mtimeMs: Math.round(stat.mtimeMs),
          status: parsedStatus,
          parsedUpdatedAtMs,
          parsedOriginNode
        });
      } catch {
        // Transient read error: isConfirmedMissing prevents false tombstone
      }
    }

    let changed = false;
    const nowMs = this.now();

    for (const [sessionId, file] of onDisk.entries()) {
      if (file.status) this.statusCache.set(sessionId, file.status);
      const existing = Object.hasOwn(this.manifest.entries, sessionId)
        ? this.manifest.entries[sessionId]
        : undefined;
      if (!existing) {
        const clampedMtime = Math.max(0, Math.min(file.mtimeMs, nowMs));
        const seededUpdatedAtMs =
          typeof file.parsedUpdatedAtMs === "number" &&
          Number.isFinite(file.parsedUpdatedAtMs) &&
          file.parsedUpdatedAtMs > 0
            ? Math.min(Math.trunc(file.parsedUpdatedAtMs), nowMs)
            : clampedMtime;
        const seededOriginNode =
          typeof file.parsedOriginNode === "string" && file.parsedOriginNode.trim().length > 0
            ? clipTextSafe(file.parsedOriginNode.trim(), 64)
            : this.nodeName;
        this.manifest.entries[sessionId] = {
          sessionId,
          sha256: file.sha256,
          bytes: file.bytes,
          updatedAtMs: seededUpdatedAtMs,
          originNode: seededOriginNode
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, seededUpdatedAtMs);
        changed = true;
      } else if (existing.deleted || existing.sha256 !== file.sha256) {
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
        this.manifest.entries[sessionId] = {
          sessionId,
          sha256: file.sha256,
          bytes: file.bytes,
          updatedAtMs,
          originNode: this.nodeName
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    for (const [sessionId, existing] of Object.entries(this.manifest.entries)) {
      if (!existing.deleted && !presentIds.has(sessionId)) {
        const abs = this.sessionFilePath(sessionId);
        if (!(await isConfirmedMissing(abs))) continue;
        this.statusCache.delete(sessionId);
        this.recordCache.delete(sessionId);
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
        this.manifest.entries[sessionId] = {
          sessionId,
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
    for (const [sessionId, existing] of Object.entries(this.manifest.entries)) {
      if (existing.deleted && existing.updatedAtMs < tombstoneCutoff) {
        delete this.manifest.entries[sessionId];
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

  private async pruneOldClosedSessionsLocked(): Promise<boolean> {
    const records: SessionRecord[] = [];
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted) continue;
      const rec = await this.readSessionRecord(entry.sessionId);
      if (rec && rec.status === "done") records.push(rec);
    }

    if (records.length === 0) return false;
    records.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const nowMs = this.now();
    const cutoffMs =
      this.retentionDays > 0 ? nowMs - this.retentionDays * 24 * 60 * 60 * 1000 : 0;
    const toDelete: SessionRecord[] = [];

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const closedAt = rec.closedAtMs ?? rec.updatedAtMs;
      const tooOld = cutoffMs > 0 && closedAt < cutoffMs;
      const overCap = i >= this.maxClosedSessions;
      if (tooOld || overCap) {
        toDelete.push(rec);
      }
    }

    if (toDelete.length === 0) return false;
    let dirty = false;
    try {
      for (const rec of toDelete) {
        try {
          const existing = Object.hasOwn(this.manifest.entries, rec.sessionId)
            ? this.manifest.entries[rec.sessionId]
            : undefined;
          const abs = this.sessionFilePath(rec.sessionId);
          await assertNoSymlinkInside(abs, this.sessionsDir);
          await safeUnlink(abs);
          this.statusCache.delete(rec.sessionId);
          this.recordCache.delete(rec.sessionId);
          const updatedAtMs = Math.max(nowMs, (existing?.updatedAtMs ?? 0) + 1);
          this.manifest.entries[rec.sessionId] = {
            sessionId: rec.sessionId,
            sha256: "",
            bytes: 0,
            updatedAtMs,
            originNode: this.nodeName,
            deleted: true
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
          dirty = true;
        } catch (error) {
          this.log(
            "warn",
            `[session-sync] prune failed for ${rec.sessionId}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    } finally {
      if (dirty) {
        await this.saveManifestLocked();
      }
    }
    return dirty;
  }

  async getManifest(): Promise<SessionManifest> {
    await this.reconcileLocalDisk();
    return {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: this.manifest.updatedAtMs,
      entries: { ...this.manifest.entries }
    };
  }

  private getPeerSyncContext(): SessionPeerSyncContext {
    return {
      nodeName: this.nodeName,
      sessionsDir: this.sessionsDir,
      clusterId: this.clusterId,
      clusterKey: this.clusterKey,
      resolvePeers: this.resolvePeers,
      maxFileBytes: this.maxFileBytes,
      maxCheckpoints: this.maxCheckpoints,
      tombstoneRetentionDays: this.tombstoneRetentionDays,
      limits: {
        maxManifestBytes: MAX_MANIFEST_BYTES,
        maxActiveSessions: MAX_ACTIVE_SESSIONS,
        maxRemoteManifestEntries: MAX_REMOTE_MANIFEST_ENTRIES,
        maxSyncBatchFiles: MAX_SYNC_BATCH_FILES,
        maxSyncBufferBytes: MAX_SYNC_BUFFER_BYTES,
        maxTombstones: MAX_TOMBSTONES
      },
      now: this.now,
      log: this.log,
      mutex: this.mutex,
      isStopped: () => this.stopped,
      isInitialized: () => this.initialized,
      initialize: () => this.initialize(),
      getManifestRef: () => this.manifest,
      getManifest: () => this.getManifest(),
      reconcileLocalDisk: force => this.reconcileLocalDisk(force),
      reconcileLocalDiskLocked: () => this.reconcileLocalDiskLocked(),
      pruneOldClosedSessionsLocked: () => this.pruneOldClosedSessionsLocked(),
      saveManifestLocked: () => this.saveManifestLocked(),
      sessionFilePath: id => this.sessionFilePath(id),
      activeSessionCount: () => this.activeSessionCount(),
      readSessionRecord: id => this.readSessionRecord(id),
      getStatusCache: () => this.statusCache,
      deleteRecordCache: id => { this.recordCache.delete(id); },
      putRecordCache: (id, entry) => this.putRecordCache(id, entry),
      getSyncInFlight: () => this.syncInFlight,
      getSyncPending: () => this.syncPending,
      setSyncPending: v => { this.syncPending = v; },
      getLastNotifyAtMs: () => this.lastNotifyAtMs,
      setLastNotifyAtMs: v => { this.lastNotifyAtMs = v; },
      getNotifyTimer: () => this.notifyTimer,
      setNotifyTimer: t => { this.notifyTimer = t; },
      syncWithPeers: () => this.syncWithPeers(),
      setLastSyncStats: stats => {
        if (stats.lastSyncAt !== undefined) this.lastSyncAt = stats.lastSyncAt;
        if (stats.lastSyncPeersReached !== undefined) this.lastSyncPeersReached = stats.lastSyncPeersReached;
        if (stats.lastSyncApplied !== undefined) this.lastSyncApplied = stats.lastSyncApplied;
        if (stats.lastSyncError !== undefined) this.lastSyncError = stats.lastSyncError;
      }
    };
  }

  async notifyPeers(): Promise<number> {
    return notifySessionPeers(this.getPeerSyncContext());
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
        this.log("warn", `[session-sync] sync failed: ${this.lastSyncError}`);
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
    return syncSessionStoreWithPeersOnce(this.getPeerSyncContext());
  }

  status(): SessionSyncStatus {
    let totalSessions = 0;
    let activeSessions = 0;
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted) continue;
      totalSessions += 1;
      if ((this.statusCache.get(entry.sessionId) ?? "active") === "active") {
        activeSessions += 1;
      }
    }
    return {
      nodeName: this.nodeName,
      sessionsDir: this.sessionsDir,
      totalSessions,
      activeSessions,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  async listSessions(params?: SessionListParams): Promise<SessionListResult> {
    await this.reconcileLocalDisk(false);
    const queryText = params?.query?.trim() || "";
    const statusFilter = params?.status || (queryText ? "all" : "active");
    const tagFilter = params?.tag?.trim().toLowerCase() || "";
    const accountEmailFilter = normalizeOptionalEmail(params?.accountEmail) || params?.accountEmail?.trim().toLowerCase() || "";
    const chatPlatformFilter = params?.chatPlatform?.trim().toLowerCase() || "";
    const repoFilter = params?.repo?.trim().toLowerCase() || "";
    const deviceFilter = params?.device?.trim().toLowerCase() || "";
    const limit = clampInt(params?.limit, 10, 1, 50);

    // Pre-sort manifest entries newest-first
    const manifestEntries = Object.values(this.manifest.entries)
      .filter(e => !e.deleted)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const allRecords: SessionRecord[] = [];
    for (const entry of manifestEntries) {
      const rec = await this.readSessionRecord(entry.sessionId);
      if (rec) allRecords.push(rec);
    }

    allRecords.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const nowMs = this.now();
    const activeRecords = allRecords.filter(r => r.status === "active");
    const activeCount = activeRecords.length;
    const staleActiveRecords = activeRecords.filter(
      r => nowMs - r.updatedAtMs >= STALE_ACTIVE_SESSION_MS
    );

    const preFiltered = allRecords.filter(rec => {
      if (statusFilter !== "all" && rec.status !== statusFilter) return false;
      if (tagFilter && !rec.tags.some(t => t.toLowerCase() === tagFilter)) return false;
      if (accountEmailFilter) {
        const recEmails = [
          ...(rec.accountEmails || []),
          ...(rec.accountEmail ? [rec.accountEmail] : [])
        ].map(e => e.toLowerCase());
        if (!recEmails.includes(accountEmailFilter)) return false;
      }
      if (chatPlatformFilter && (rec.chatPlatform || "").toLowerCase() !== chatPlatformFilter) {
        return false;
      }
      if (repoFilter && !rec.relatedRepos.some(r => r.toLowerCase().includes(repoFilter))) {
        return false;
      }
      if (
        deviceFilter &&
        rec.originNode.toLowerCase() !== deviceFilter &&
        !rec.devices.some(d => d.toLowerCase() === deviceFilter)
      ) {
        return false;
      }
      return true;
    });

    let scored: Array<{ rec: SessionRecord; match: SessionQueryMatch | null }>;
    if (queryText) {
      const hits = searchWeightedDocuments(
        preFiltered.map(rec => ({
          item: rec,
          fallbackText: rec.summary || rec.title,
          buckets: [
            { field: "title", weight: 10, values: [rec.title] },
            { field: "tags", weight: 8, values: rec.tags },
            {
              field: "accountEmails",
              weight: 8,
              values: rec.accountEmails?.length
                ? rec.accountEmails
                : rec.accountEmail
                  ? [rec.accountEmail]
                  : []
            },
            { field: "chatTitle", weight: 7, values: rec.chatTitle ? [rec.chatTitle] : [] },
            { field: "summary", weight: 5, values: [rec.summary] },
            { field: "currentState", weight: 4, values: [rec.currentState] },
            { field: "decisions", weight: 4, values: rec.decisions },
            { field: "nextSteps", weight: 3, values: rec.nextSteps },
            { field: "relatedRepos", weight: 3, values: rec.relatedRepos },
            { field: "devices", weight: 2, values: rec.devices },
            { field: "checkpoints", weight: 3, values: [...rec.checkpoints].reverse().map(c => c.note) }
          ]
        })),
        queryText
      );
      scored = hits
        .sort((a, b) => {
          const scoreDiff = b.score - a.score;
          if (scoreDiff !== 0) return scoreDiff;
          return b.item.updatedAtMs - a.item.updatedAtMs;
        })
        .map(h => ({
          rec: h.item,
          match: { score: h.score, matchedFields: h.matchedFields, snippet: h.snippet }
        }));
    } else {
      scored = preFiltered.map(rec => ({ rec, match: null }));
    }

    const sessions: SessionListItem[] = scored.slice(0, limit).map(({ rec, match }) => {
      const item: SessionListItem = {
        sessionId: rec.sessionId,
        title: rec.title,
        status: rec.status,
        tags: rec.tags,
        summaryPreview: clipTextSafe(rec.summary, 160),
        checkpointCount: rec.checkpoints.length,
        updatedAtMs: rec.updatedAtMs,
        originNode: rec.originNode,
        ...(rec.accountEmail ? { accountEmail: rec.accountEmail } : {}),
        ...(rec.accountEmails?.length ? { accountEmails: rec.accountEmails } : {}),
        ...(rec.chatPlatform ? { chatPlatform: rec.chatPlatform } : {}),
        ...(rec.chatTitle ? { chatTitle: rec.chatTitle } : {})
      };
      if (match) {
        item.matchScore = match.score;
        item.matchSnippet = match.snippet;
        item.matchedFields = match.matchedFields;
      }
      if (rec.status === "active" && nowMs - rec.updatedAtMs >= STALE_ACTIVE_SESSION_MS) {
        item.staleDays = Math.floor((nowMs - rec.updatedAtMs) / (24 * 60 * 60 * 1000));
      }
      return item;
    });

    const result: SessionListResult = {
      nodeName: this.nodeName,
      total: scored.length,
      activeCount,
      sessions
    };
    if (queryText) {
      result.query = queryText;
    }
    if (staleActiveRecords.length > 0) {
      result.staleActiveCount = staleActiveRecords.length;
      result.staleActiveSessionIds = staleActiveRecords
        .slice(0, MAX_STALE_IDS_REPORTED)
        .map(r => r.sessionId);
    }
    return result;
  }

  async getSession(params?: SessionGetParams): Promise<SessionGetResult> {
    await this.reconcileLocalDisk(false);
    const mode: "compact" | "full" = params?.mode === "full" ? "full" : "compact";

    let record: SessionRecord | null = null;
    if (params?.sessionId) {
      const validId = validateSessionId(params.sessionId);
      const entry = Object.hasOwn(this.manifest.entries, validId)
        ? this.manifest.entries[validId]
        : undefined;
      if (entry && !entry.deleted) {
        record = await this.readSessionRecord(validId);
      }
    } else {
      const activeList = await this.listSessions({ status: "active", limit: 1 });
      const targetId =
        activeList.sessions[0]?.sessionId ||
        (await this.listSessions({ status: "all", limit: 1 })).sessions[0]?.sessionId;
      if (targetId) {
        record = await this.readSessionRecord(targetId);
      }
    }

    if (!record) {
      return {
        found: false,
        mode,
        session: null,
        checkpointsReturned: 0,
        checkpointsTotal: 0,
        hasMoreCheckpoints: false,
        truncatedFields: []
      };
    }

    const totalCheckpoints = record.checkpoints.length;
    const paginationCap = Math.max(this.maxCheckpoints, totalCheckpoints, 1);
    const checkpointLimit = clampInt(
      params?.checkpointLimit,
      mode === "full" ? paginationCap : COMPACT_DEFAULT_CHECKPOINTS,
      0,
      paginationCap
    );
    const checkpointOffset = clampInt(params?.checkpointOffset, 0, 0, paginationCap);

    const endIdx = Math.max(0, totalCheckpoints - checkpointOffset);
    const startIdx = Math.max(0, endIdx - checkpointLimit);
    const slicedCheckpoints = record.checkpoints.slice(startIdx, endIdx);
    const hasMoreCheckpoints = startIdx > 0;

    const truncatedFields: string[] = [];
    const viewSession: SessionRecord =
      mode === "full"
        ? {
            ...record,
            checkpoints: slicedCheckpoints
          }
        : {
            ...record,
            summary: clipTextSafe(record.summary, COMPACT_SUMMARY_CHARS, "summary", truncatedFields),
            currentState: clipTextSafe(
              record.currentState,
              COMPACT_STATE_CHARS,
              "currentState",
              truncatedFields
            ),
            decisions: normalizeStringList(
              record.decisions,
              COMPACT_LIST_ITEMS,
              COMPACT_LIST_ITEM_CHARS,
              "decisions",
              truncatedFields
            ),
            nextSteps: normalizeStringList(
              record.nextSteps,
              COMPACT_LIST_ITEMS,
              COMPACT_LIST_ITEM_CHARS,
              "nextSteps",
              truncatedFields
            ),
            checkpoints: slicedCheckpoints
          };

    const sha256 =
      this.recordCache.get(record.sessionId)?.sha256 ||
      this.manifest.entries[record.sessionId]?.sha256;

    return {
      found: true,
      mode,
      session: viewSession,
      ...(sha256 ? { sha256 } : {}),
      checkpointsReturned: slicedCheckpoints.length,
      checkpointsTotal: totalCheckpoints,
      hasMoreCheckpoints,
      truncatedFields
    };
  }

  async saveSessionCheckpoint(params: SessionSaveParams): Promise<SessionSaveResult> {
    // Initialize BEFORE acquiring mutex to prevent non-re-entrant deadlock (P0-1)
    if (!this.initialized) await this.initialize();

    const result = await this.mutex.runExclusive(async () => {
      await this.reconcileLocalDiskLocked();

      const nowMs = this.now();
      const truncatedFields: string[] = [];

      let sessionId: string;
      let existing: SessionRecord | null = null;
      if (params.sessionId) {
        sessionId = validateSessionId(params.sessionId);
        const entry = Object.hasOwn(this.manifest.entries, sessionId)
          ? this.manifest.entries[sessionId]
          : undefined;
        if (entry && !entry.deleted) {
          existing = await this.readSessionRecord(sessionId);
        }
      } else {
        if (this.activeSessionCount() >= MAX_ACTIVE_SESSIONS) {
          throw new Error(`Maximum active sessions (${MAX_ACTIVE_SESSIONS}) reached. Close old sessions first.`);
        }
        let candidate = generateSessionId(params.title, nowMs);
        while (Object.hasOwn(this.manifest.entries, candidate)) {
          candidate = generateSessionId(params.title, nowMs);
        }
        sessionId = candidate;
      }

      if (existing && existing.status === "done" && params.reopen !== true) {
        throw new Error(
          `Session "${sessionId}" is already done. Pass reopen: true to reopen it, or omit sessionId to start a new session.`
        );
      }

      const becomingActive = !existing || existing.status === "done";
      if (becomingActive && this.activeSessionCount() >= MAX_ACTIVE_SESSIONS) {
        throw new Error(`Maximum active sessions (${MAX_ACTIVE_SESSIONS}) reached. Close old sessions first.`);
      }

      const created = !existing;
      const prevManifest = Object.hasOwn(this.manifest.entries, sessionId)
        ? this.manifest.entries[sessionId]
        : undefined;
      if (params.expectedSha256) {
        const expected = params.expectedSha256.trim().toLowerCase();
        if (!SHA256_HEX_RE.test(expected)) {
          throw new Error("expectedSha256 must be a 64-character lowercase hex SHA-256 string.");
        }
        const actualSha =
          this.recordCache.get(sessionId)?.sha256 ||
          (prevManifest && !prevManifest.deleted ? prevManifest.sha256 : undefined);
        if (!existing || actualSha !== expected) {
          throw new Error(
            `SHA-256 mismatch for session "${sessionId}": expected ${expected}, actual ${actualSha || "missing"}. Re-read with get_session before overwriting.`
          );
        }
      }
      const updatedAtMs = Math.max(nowMs, (prevManifest?.updatedAtMs ?? 0) + 1);

      const title = clipTextSafe(
        (params.title ?? existing?.title ?? sessionId).trim() || sessionId,
        200,
        "title",
        truncatedFields
      );
      const summary =
        params.summary !== undefined
          ? clipTextSafe(params.summary.trim(), this.maxFieldChars, "summary", truncatedFields)
          : existing?.summary ?? "";
      const currentState =
        params.currentState !== undefined
          ? clipTextSafe(
              params.currentState.trim(),
              this.maxFieldChars,
              "currentState",
              truncatedFields
            )
          : existing?.currentState ?? "";
      const baseTags =
        params.tags !== undefined
          ? normalizeStringList(params.tags, 20, 48, "tags", truncatedFields, true)
          : existing?.tags ?? [];
      const tags =
        params.addTags && params.addTags.length > 0
          ? normalizeStringList([...baseTags, ...params.addTags], 20, 48, "tags", truncatedFields, true)
          : baseTags;
      const relatedRepos =
        params.relatedRepos !== undefined
          ? normalizeStringList(params.relatedRepos, 20, 260, "relatedRepos", truncatedFields, true)
          : existing?.relatedRepos ?? [];
      const devices =
        params.devices !== undefined
          ? normalizeStringList(params.devices, 20, 64, "devices", truncatedFields, true)
          : existing?.devices ?? [];
      const baseDecisions =
        params.decisions !== undefined
          ? normalizeStringList(
              params.decisions,
              this.maxListItems,
              this.maxItemChars,
              "decisions",
              truncatedFields
            )
          : existing?.decisions ?? [];
      const decisions =
        params.appendDecisions && params.appendDecisions.length > 0
          ? normalizeStringList(
              [...baseDecisions, ...params.appendDecisions],
              this.maxListItems,
              this.maxItemChars,
              "decisions",
              truncatedFields
            )
          : baseDecisions;
      const baseNextSteps =
        params.nextSteps !== undefined
          ? normalizeStringList(
              params.nextSteps,
              this.maxListItems,
              this.maxItemChars,
              "nextSteps",
              truncatedFields
            )
          : existing?.nextSteps ?? [];
      const nextSteps =
        params.appendNextSteps && params.appendNextSteps.length > 0
          ? normalizeStringList(
              [...baseNextSteps, ...params.appendNextSteps],
              this.maxListItems,
              this.maxItemChars,
              "nextSteps",
              truncatedFields
            )
          : baseNextSteps;

      const normalizedAccountEmail = normalizeOptionalEmail(params.accountEmail);
      const accountEmail = normalizedAccountEmail ?? existing?.accountEmail;
      const accountEmails = Array.from(
        new Set(
          [
            ...(existing?.accountEmails ?? []),
            ...(existing?.accountEmail ? [existing.accountEmail] : []),
            ...(accountEmail ? [accountEmail] : [])
          ].filter(Boolean)
        )
      ).slice(0, 20);
      const chatPlatform =
        params.chatPlatform !== undefined
          ? clipTextSafe(params.chatPlatform.trim().toLowerCase(), 64, "chatPlatform", truncatedFields) ||
            undefined
          : existing?.chatPlatform;
      const chatTitle =
        params.chatTitle !== undefined
          ? clipTextSafe(params.chatTitle.trim(), 200, "chatTitle", truncatedFields) || undefined
          : existing?.chatTitle;
      const conversationUrl =
        params.conversationUrl !== undefined
          ? normalizeOptionalHttpsUrl(params.conversationUrl)
          : existing?.conversationUrl;
      const relatedMemoryIds =
        params.relatedMemoryIds !== undefined
          ? normalizeStringList(
              params.relatedMemoryIds,
              20,
              96,
              "relatedMemoryIds",
              truncatedFields,
              true
            )
          : existing?.relatedMemoryIds;

      const checkpoints: SessionCheckpoint[] = [...(existing?.checkpoints ?? [])];
      let totalCheckpointsRecorded = existing?.totalCheckpointsRecorded ?? checkpoints.length;

      if (params.checkpointNote && params.checkpointNote.trim()) {
        const note = clipTextSafe(
          params.checkpointNote.trim(),
          this.maxItemChars,
          "checkpointNote",
          truncatedFields
        );
        checkpoints.push({
          id: `cp_${updatedAtMs}_${randomBytes(2).toString("hex")}`,
          atMs: updatedAtMs,
          note,
          nodeName: this.nodeName,
          ...(accountEmail ? { accountEmail } : {}),
          ...(chatPlatform ? { chatPlatform } : {}),
          ...(chatTitle ? { chatTitle } : {})
        });
        totalCheckpointsRecorded += 1;
        if (checkpoints.length > this.maxCheckpoints) {
          checkpoints.splice(0, checkpoints.length - this.maxCheckpoints);
        }
      }

      const record: SessionRecord = {
        version: 1,
        sessionId,
        title,
        status: "active",
        tags,
        relatedRepos,
        devices,
        summary,
        currentState,
        decisions,
        nextSteps,
        checkpoints,
        totalCheckpointsRecorded,
        createdAtMs: existing?.createdAtMs ?? updatedAtMs,
        updatedAtMs,
        closedAtMs: null,
        originNode: this.nodeName,
        ...(accountEmail ? { accountEmail } : {}),
        ...(accountEmails.length > 0 ? { accountEmails } : {}),
        ...(chatPlatform ? { chatPlatform } : {}),
        ...(chatTitle ? { chatTitle } : {}),
        ...(conversationUrl ? { conversationUrl } : {}),
        ...(relatedMemoryIds && relatedMemoryIds.length > 0 ? { relatedMemoryIds } : {})
      };

      const serialized = JSON.stringify(record, null, 2) + "\n";
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > this.maxFileBytes) {
        throw new Error(`Session ${sessionId} exceeds maximum file size of ${this.maxFileBytes} bytes.`);
      }

      const abs = this.sessionFilePath(sessionId);
      await assertNoSymlinkInside(abs, this.sessionsDir);
      await atomicWriteUtf8(abs, serialized);
      const writtenSha = sha256Utf8(serialized);
      const writtenStat = await fs.lstat(abs).catch(() => null);
      this.statusCache.set(sessionId, "active");
      this.putRecordCache(sessionId, {
        record,
        sha256: writtenSha,
        mtimeMs: writtenStat?.mtimeMs ?? updatedAtMs,
        size: writtenStat?.size ?? bytes
      });
      this.manifest.entries[sessionId] = {
        sessionId,
        sha256: writtenSha,
        bytes,
        updatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();

      return {
        created,
        sessionId,
        title,
        updatedAtMs,
        checkpointCount: checkpoints.length,
        truncatedFields,
        sha256: writtenSha
      };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      created: result.created,
      sessionId: result.sessionId,
      title: result.title,
      status: "active",
      updatedAtMs: result.updatedAtMs,
      checkpointCount: result.checkpointCount,
      truncatedFields: result.truncatedFields,
      syncedPeers,
      sha256: result.sha256
    };
  }

  async closeSession(params: SessionCloseParams): Promise<SessionCloseResult> {
    if (!this.initialized) await this.initialize();

    const result = await this.mutex.runExclusive(async () => {
      await this.reconcileLocalDiskLocked();

      const sessionId = validateSessionId(params.sessionId);
      const existing = await this.readSessionRecord(sessionId);
      if (!existing) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      const nowMs = this.now();
      const prevManifest = Object.hasOwn(this.manifest.entries, sessionId)
        ? this.manifest.entries[sessionId]
        : undefined;
      const updatedAtMs = Math.max(nowMs, (prevManifest?.updatedAtMs ?? 0) + 1);
      const truncatedFields: string[] = [];

      const checkpoints = [...existing.checkpoints];
      let totalCheckpointsRecorded = existing.totalCheckpointsRecorded ?? checkpoints.length;
      if (params.finalNote && params.finalNote.trim()) {
        checkpoints.push({
          id: `cp_${updatedAtMs}_${randomBytes(2).toString("hex")}`,
          atMs: updatedAtMs,
          note: clipTextSafe(params.finalNote.trim(), this.maxItemChars, "finalNote", truncatedFields),
          nodeName: this.nodeName
        });
        totalCheckpointsRecorded += 1;
        if (checkpoints.length > this.maxCheckpoints) {
          checkpoints.splice(0, checkpoints.length - this.maxCheckpoints);
        }
      }

      const record: SessionRecord = {
        ...existing,
        status: "done",
        summary:
          params.summary !== undefined
            ? clipTextSafe(params.summary.trim(), this.maxFieldChars, "summary", truncatedFields)
            : existing.summary,
        checkpoints,
        totalCheckpointsRecorded,
        updatedAtMs,
        closedAtMs: updatedAtMs,
        originNode: this.nodeName
      };

      const serialized = JSON.stringify(record, null, 2) + "\n";
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > this.maxFileBytes) {
        throw new Error(`Session ${sessionId} exceeds maximum file size of ${this.maxFileBytes} bytes.`);
      }

      const abs = this.sessionFilePath(sessionId);
      await assertNoSymlinkInside(abs, this.sessionsDir);
      await atomicWriteUtf8(abs, serialized);
      const closedSha = sha256Utf8(serialized);
      const closedStat = await fs.lstat(abs).catch(() => null);
      this.statusCache.set(sessionId, "done");
      this.putRecordCache(sessionId, {
        record,
        sha256: closedSha,
        mtimeMs: closedStat?.mtimeMs ?? updatedAtMs,
        size: closedStat?.size ?? bytes
      });
      this.manifest.entries[sessionId] = {
        sessionId,
        sha256: closedSha,
        bytes,
        updatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return { sessionId, updatedAtMs, truncatedFields };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      sessionId: result.sessionId,
      status: "done",
      closedAtMs: result.updatedAtMs,
      truncatedFields: result.truncatedFields,
      syncedPeers
    };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    return serveSessionPeerHttp(req, res, url, this.getPeerSyncContext());
  }
}

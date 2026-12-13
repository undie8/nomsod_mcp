import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import type {
  SessionCloseParams,
  SessionCloseResult,
  SessionGetParams,
  SessionGetResult,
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
  isWindowsReservedSegment,
  nullProtoRecord,
  readBoundedUtf8File,
  sha256Utf8
} from "./cluster-sync-utils.js";
import {
  SESSION_ID_RE,
  generateSessionId,
  isValidSessionRecord,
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
import {
  buildClosedSessionRecord,
  buildSavedSessionRecord,
  buildSessionGetView,
  filterAndScoreSessions
} from "./session-store-query.js";
import {
  pruneOldClosedSessionsOnDiskLocked,
  reconcileSessionDiskLocked,
  saveSessionManifestLocked,
  type SessionDiskContext,
  type SessionRecordCacheEntry
} from "./session-store-disk.js";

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
  maxCheckpointNoteChars?: number;
  maxCheckpoints?: number;
  maxFileBytes?: number;
  retentionDays?: number;
  maxClosedSessions?: number;
  tombstoneRetentionDays?: number;
  reconcileIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
  onSessionsApplied?: (
    items: Array<{ relatedRepos: string[]; accountEmails: string[]; updatedAtMs: number }>
  ) => void;
}

const MANIFEST_FILENAME = ".sessions-manifest.json";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVE_SESSIONS = 500;
const MAX_REMOTE_MANIFEST_ENTRIES = 4_000;
const MAX_SYNC_BATCH_FILES = 200;
const MAX_SYNC_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_TOMBSTONES = 1_500;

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
  private readonly maxCheckpointNoteChars: number;
  private readonly maxCheckpoints: number;
  private readonly maxFileBytes: number;
  private readonly retentionDays: number;
  private readonly maxClosedSessions: number;
  private readonly tombstoneRetentionDays: number;
  private readonly reconcileIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;
  private readonly onSessionsApplied?: (
    items: Array<{ relatedRepos: string[]; accountEmails: string[]; updatedAtMs: number }>
  ) => void;

  private readonly mutex = new AsyncMutex();
  private manifest: SessionManifest;
  private statusCache = new Map<string, "active" | "done">();
  private recordCache = new Map<string, SessionRecordCacheEntry>();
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
    this.maxCheckpointNoteChars = clampInt(options.maxCheckpointNoteChars, 1_200, 200, 4_000);
    this.maxCheckpoints = clampInt(options.maxCheckpoints, 50, 5, 500);
    this.maxFileBytes = clampInt(options.maxFileBytes, 256 * 1024, 16 * 1024, 2 * 1024 * 1024);
    this.retentionDays = clampInt(options.retentionDays, 30, 0, 3650);
    this.maxClosedSessions = clampInt(options.maxClosedSessions, 100, 5, 1000);
    this.tombstoneRetentionDays = clampInt(options.tombstoneRetentionDays, 30, 1, 3650);
    this.reconcileIntervalMs = clampInt(options.reconcileIntervalMs, 5_000, 0, 300_000);
    this.now = options.now ?? (() => Date.now());
    this.onSessionsApplied = options.onSessionsApplied;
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

  private getDiskContext(): SessionDiskContext {
    return {
      nodeName: this.nodeName,
      sessionsDir: this.sessionsDir,
      manifestPath: () => this.manifestPath(),
      sessionFilePath: id => this.sessionFilePath(id),
      maxFileBytes: this.maxFileBytes,
      maxManifestBytes: MAX_MANIFEST_BYTES,
      maxTombstones: MAX_TOMBSTONES,
      retentionDays: this.retentionDays,
      maxClosedSessions: this.maxClosedSessions,
      tombstoneRetentionDays: this.tombstoneRetentionDays,
      now: this.now,
      log: this.log,
      manifest: this.manifest,
      statusCache: this.statusCache,
      recordCache: this.recordCache,
      putRecordCache: (id, entry) => this.putRecordCache(id, entry),
      readSessionRecord: id => this.readSessionRecord(id),
      setLastReconcileMs: ms => {
        this.lastReconcileMs = ms;
      }
    };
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

  private async saveManifestLocked(): Promise<void> {
    await saveSessionManifestLocked(this.getDiskContext());
  }

  private putRecordCache(sessionId: string, entry: SessionRecordCacheEntry): void {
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
    return reconcileSessionDiskLocked(this.getDiskContext());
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
    return pruneOldClosedSessionsOnDiskLocked(this.getDiskContext());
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
      deleteRecordCache: id => {
        this.recordCache.delete(id);
      },
      putRecordCache: (id, entry) => this.putRecordCache(id, entry),
      getSyncInFlight: () => this.syncInFlight,
      getSyncPending: () => this.syncPending,
      setSyncPending: v => {
        this.syncPending = v;
      },
      getLastNotifyAtMs: () => this.lastNotifyAtMs,
      setLastNotifyAtMs: v => {
        this.lastNotifyAtMs = v;
      },
      getNotifyTimer: () => this.notifyTimer,
      setNotifyTimer: t => {
        this.notifyTimer = t;
      },
      syncWithPeers: () => this.syncWithPeers(),
      onSessionsApplied: this.onSessionsApplied,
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
    const manifestEntries = Object.values(this.manifest.entries)
      .filter(e => !e.deleted)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const allRecords: SessionRecord[] = [];
    for (const entry of manifestEntries) {
      const rec = await this.readSessionRecord(entry.sessionId);
      if (rec) allRecords.push(rec);
    }

    return filterAndScoreSessions(allRecords, params, this.nodeName, this.now());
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

    const sha256 =
      this.recordCache.get(record.sessionId)?.sha256 ||
      this.manifest.entries[record.sessionId]?.sha256;
    return buildSessionGetView(record, params, this.maxCheckpoints, sha256);
  }

  async saveSessionCheckpoint(params: SessionSaveParams): Promise<SessionSaveResult> {
    // Initialize BEFORE acquiring mutex to prevent non-re-entrant deadlock (P0-1)
    if (!this.initialized) await this.initialize();

    const result = await this.mutex.runExclusive(async () => {
      await this.reconcileLocalDiskLocked();

      const nowMs = this.now();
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

      const { record, truncatedFields, truncationDetails, privateBlocksStripped } = buildSavedSessionRecord({
        sessionId,
        existing,
        params,
        updatedAtMs,
        nodeName: this.nodeName,
        maxFieldChars: this.maxFieldChars,
        maxListItems: this.maxListItems,
        maxItemChars: this.maxItemChars,
        maxCheckpointNoteChars: this.maxCheckpointNoteChars,
        maxCheckpoints: this.maxCheckpoints
      });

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
        title: record.title,
        updatedAtMs,
        checkpointCount: record.checkpoints.length,
        truncatedFields,
        truncationDetails,
        privateBlocksStripped,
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
      ...(result.truncationDetails ? { truncationDetails: result.truncationDetails } : {}),
      ...(result.privateBlocksStripped > 0 ? { privateBlocksStripped: result.privateBlocksStripped } : {}),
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

      const { record, truncatedFields, truncationDetails, privateBlocksStripped } = buildClosedSessionRecord({
        existing,
        params,
        updatedAtMs,
        nodeName: this.nodeName,
        maxFieldChars: this.maxFieldChars,
        maxItemChars: this.maxItemChars,
        maxCheckpointNoteChars: this.maxCheckpointNoteChars,
        maxCheckpoints: this.maxCheckpoints
      });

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
      return { sessionId, updatedAtMs, truncatedFields, truncationDetails, privateBlocksStripped };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      sessionId: result.sessionId,
      status: "done",
      closedAtMs: result.updatedAtMs,
      truncatedFields: result.truncatedFields,
      ...(result.truncationDetails ? { truncationDetails: result.truncationDetails } : {}),
      ...(result.privateBlocksStripped > 0 ? { privateBlocksStripped: result.privateBlocksStripped } : {}),
      syncedPeers
    };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    return serveSessionPeerHttp(req, res, url, this.getPeerSyncContext());
  }
}

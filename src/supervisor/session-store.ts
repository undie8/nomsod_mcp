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
  createPeerAuthHeaders,
  httpRequestBuffer,
  isConfirmedMissing,
  isWindowsReservedSegment,
  nullProtoRecord,
  safeUnlink,
  sha256Utf8,
  verifyPeerAuthRequest
} from "./cluster-sync-utils.js";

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
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".sessions-manifest.json";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const SESSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const COMPACT_SUMMARY_CHARS = 1_000;
const COMPACT_STATE_CHARS = 1_600;
const COMPACT_DEFAULT_CHECKPOINTS = 5;
const COMPACT_LIST_ITEMS = 10;
const COMPACT_LIST_ITEM_CHARS = 240;

export function validateSessionId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!SESSION_ID_RE.test(normalized) || isWindowsReservedSegment(normalized)) {
    throw new Error(
      `Invalid sessionId "${raw}". Use 1-96 lowercase letters, digits, hyphens, or underscores (non-reserved).`
    );
  }
  return normalized;
}

function generateSessionId(title: string | undefined, nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const slug = (title || "session")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = randomBytes(4).toString("hex");
  return `${y}${m}${day}-${slug || "session"}-${suffix}`;
}

function normalizeStringList(
  items: string[] | undefined,
  maxItems: number,
  maxItemChars: number,
  fieldName: string,
  truncatedFields: string[],
  dedupe = false
): string[] {
  if (!Array.isArray(items)) return [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed) continue;
    if (dedupe) {
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (cleaned.length >= maxItems) {
      if (!truncatedFields.includes(fieldName)) truncatedFields.push(fieldName);
      break;
    }
    cleaned.push(clipTextSafe(trimmed, maxItemChars, fieldName, truncatedFields));
  }
  return cleaned;
}

function isValidSessionRecord(value: unknown, expectedId: string): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<SessionRecord>;
  return (
    r.version === 1 &&
    r.sessionId === expectedId &&
    typeof r.title === "string" &&
    (r.status === "active" || r.status === "done") &&
    Array.isArray(r.tags) &&
    Array.isArray(r.relatedRepos) &&
    Array.isArray(r.devices) &&
    Array.isArray(r.decisions) &&
    Array.isArray(r.nextSteps) &&
    Array.isArray(r.checkpoints) &&
    typeof r.updatedAtMs === "number"
  );
}

function isRemoteEntryNewer(
  local: SessionManifestEntry | undefined,
  remote: SessionManifestEntry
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
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private readonly mutex = new AsyncMutex();
  private manifest: SessionManifest;
  private statusCache = new Map<string, "active" | "done">();
  private initialized = false;
  private syncTimer: NodeJS.Timeout | undefined;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | undefined;
  private syncPending = false;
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

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await fs.mkdir(this.sessionsDir, { recursive: true });
      try {
        const raw = await fs.readFile(this.manifestPath(), "utf8");
        const parsed = JSON.parse(raw) as Partial<SessionManifest>;
        if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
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
      this.initialized = true;
      await this.reconcileLocalDiskLocked();
    });
  }

  start(): void {
    void this.initialize()
      .then(() => this.syncWithPeers())
      .catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[session-sync] startup sync failed: ${this.lastSyncError}`);
      });
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      void this.syncWithPeers().catch(error => {
        this.lastSyncError = error instanceof Error ? error.message : String(error);
        this.log("warn", `[session-sync] periodic sync failed: ${this.lastSyncError}`);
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

  private async readSessionRecord(sessionId: string): Promise<SessionRecord | null> {
    try {
      const abs = this.sessionFilePath(sessionId);
      await assertNoSymlinkInside(abs, this.sessionsDir);
      const raw = await fs.readFile(abs, "utf8");
      const parsed = JSON.parse(raw);
      return isValidSessionRecord(parsed, sessionId) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async reconcileLocalDiskLocked(): Promise<boolean> {
    let entries;
    try {
      entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    } catch {
      return false;
    }

    const onDisk = new Map<string, { sha256: string; bytes: number; mtimeMs: number; status?: "active" | "done" }>();
    const presentIds = new Set<string>();

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const sessionId = entry.name.slice(0, -5);
      if (!SESSION_ID_RE.test(sessionId) || isWindowsReservedSegment(sessionId)) continue;
      presentIds.add(sessionId);
      try {
        const abs = path.join(this.sessionsDir, entry.name);
        const stat = await fs.lstat(abs);
        if (stat.isSymbolicLink() || stat.size > this.maxFileBytes) continue;
        const content = await fs.readFile(abs, "utf8");
        let parsedStatus: "active" | "done" | undefined;
        try {
          const parsed = JSON.parse(content);
          if (isValidSessionRecord(parsed, sessionId)) parsedStatus = parsed.status;
        } catch {}
        onDisk.set(sessionId, {
          sha256: sha256Utf8(content),
          bytes: Buffer.byteLength(content, "utf8"),
          mtimeMs: Math.round(stat.mtimeMs),
          status: parsedStatus
        });
      } catch {
        // Transient read error: presentIds prevents false tombstone
      }
    }

    let changed = false;
    const nowMs = this.now();

    for (const [sessionId, file] of onDisk.entries()) {
      if (file.status) this.statusCache.set(sessionId, file.status);
      const existing = Object.hasOwn(this.manifest.entries, sessionId)
        ? this.manifest.entries[sessionId]
        : undefined;
      if (!existing || existing.deleted || existing.sha256 !== file.sha256) {
        const updatedAtMs = Math.max(nowMs, file.mtimeMs, (existing?.updatedAtMs ?? 0) + 1);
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

    if (changed) {
      await this.saveManifestLocked();
    }
    return changed;
  }

  async reconcileLocalDisk(): Promise<boolean> {
    if (!this.initialized) await this.initialize();
    return this.mutex.runExclusive(() => this.reconcileLocalDiskLocked());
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
    for (const rec of toDelete) {
      const existing = this.manifest.entries[rec.sessionId];
      await safeUnlink(this.sessionFilePath(rec.sessionId));
      this.statusCache.delete(rec.sessionId);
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
    }

    await this.saveManifestLocked();
    return true;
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
          base.replace(/\/$/, "") + "/internal/sessions/notify",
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
        this.log("warn", `[session-sync] sync failed: ${this.lastSyncError}`);
      }

      return { peersReached: totalPeersReached, applied: totalApplied };
    })().finally(() => {
      this.syncInFlight = undefined;
    });

    return this.syncInFlight;
  }

  private async syncWithPeersOnce(): Promise<{ peersReached: number; applied: number }> {
    await this.mutex.runExclusive(async () => {
      if (!this.initialized) await this.initialize();
      await this.reconcileLocalDiskLocked();
      await this.pruneOldClosedSessionsLocked();
    });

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
        `${cleanBase}/internal/sessions/manifest`,
        "GET",
        MAX_MANIFEST_BYTES,
        3_000,
        headers
      );
      if (!res || res.status !== 200) {
        lastErr = `peer ${cleanBase} returned ${res ? res.status : "unreachable"}`;
        continue;
      }

      let remote: SessionManifest;
      try {
        remote = JSON.parse(res.body.toString("utf8")) as SessionManifest;
      } catch {
        lastErr = `invalid manifest JSON from ${cleanBase}`;
        continue;
      }
      if (!remote || remote.version !== 1 || !remote.entries || typeof remote.entries !== "object") {
        continue;
      }
      peersReached += 1;

      for (const [sessionId, remoteEntry] of Object.entries(remote.entries)) {
        try {
          if (
            !SESSION_ID_RE.test(sessionId) ||
            isWindowsReservedSegment(sessionId) ||
            !remoteEntry ||
            typeof remoteEntry.updatedAtMs !== "number"
          ) {
            continue;
          }

          const normalizedRemote: SessionManifestEntry = {
            sessionId,
            sha256: typeof remoteEntry.sha256 === "string" ? remoteEntry.sha256 : "",
            bytes: typeof remoteEntry.bytes === "number" ? remoteEntry.bytes : 0,
            updatedAtMs: remoteEntry.updatedAtMs,
            originNode:
              typeof remoteEntry.originNode === "string"
                ? remoteEntry.originNode
                : remote.nodeName || "peer",
            ...(remoteEntry.deleted ? { deleted: true } : {})
          };

          const localSnapshot = Object.hasOwn(this.manifest.entries, sessionId)
            ? this.manifest.entries[sessionId]
            : undefined;
          if (!isRemoteEntryNewer(localSnapshot, normalizedRemote)) continue;

          if (normalizedRemote.deleted) {
            const didApply = await this.mutex.runExclusive(async () => {
              const current = Object.hasOwn(this.manifest.entries, sessionId)
                ? this.manifest.entries[sessionId]
                : undefined;
              if (!isRemoteEntryNewer(current, normalizedRemote)) return false;
              const absPath = this.sessionFilePath(sessionId);
              await assertNoSymlinkInside(absPath, this.sessionsDir);
              await safeUnlink(absPath);
              this.statusCache.delete(sessionId);
              this.manifest.entries[sessionId] = normalizedRemote;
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
            this.log("warn", `[session-sync] skipping ${sessionId}: missing/invalid sha256`);
            continue;
          }

          const fileRes = await httpRequestBuffer(
            `${cleanBase}/internal/sessions/file?id=${encodeURIComponent(sessionId)}`,
            "GET",
            this.maxFileBytes,
            3_000,
            headers
          );
          if (!fileRes || fileRes.status !== 200) continue;
          const content = fileRes.body.toString("utf8");
          const actualSha = sha256Utf8(content);
          if (actualSha !== normalizedRemote.sha256) {
            this.log("warn", `[session-sync] sha256 mismatch for ${sessionId} from ${cleanBase}; skipping`);
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(content);
          } catch {
            this.log("warn", `[session-sync] invalid JSON for ${sessionId}; skipping`);
            continue;
          }
          if (!isValidSessionRecord(parsed, sessionId)) {
            this.log("warn", `[session-sync] invalid session schema for ${sessionId}; skipping`);
            continue;
          }

          const didApply = await this.mutex.runExclusive(async () => {
            const current = Object.hasOwn(this.manifest.entries, sessionId)
              ? this.manifest.entries[sessionId]
              : undefined;
            if (!isRemoteEntryNewer(current, normalizedRemote)) return false;
            const absPath = this.sessionFilePath(sessionId);
            await assertNoSymlinkInside(absPath, this.sessionsDir);
            await atomicWriteUtf8(absPath, content);
            this.statusCache.set(sessionId, parsed.status);
            this.manifest.entries[sessionId] = {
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
            `[session-sync] failed applying ${sessionId}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`
          );
        }
      }
    }

    if (applied > 0) {
      this.log("info", `[session-sync] applied ${applied} session update(s) from ${peersReached} peer(s)`);
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = peers.length > 0 && peersReached === 0 ? lastErr : null;
    return { peersReached, applied };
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
    await this.reconcileLocalDisk();
    const statusFilter = params?.status || "active";
    const tagFilter = params?.tag?.trim().toLowerCase() || "";
    const limit = clampInt(params?.limit, 10, 1, 50);

    const allRecords: SessionRecord[] = [];
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted) continue;
      const rec = await this.readSessionRecord(entry.sessionId);
      if (rec) allRecords.push(rec);
    }

    allRecords.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const activeCount = allRecords.filter(r => r.status === "active").length;

    const filtered = allRecords.filter(rec => {
      if (statusFilter !== "all" && rec.status !== statusFilter) return false;
      if (tagFilter && !rec.tags.some(t => t.toLowerCase() === tagFilter)) return false;
      return true;
    });

    const sessions: SessionListItem[] = filtered.slice(0, limit).map(rec => ({
      sessionId: rec.sessionId,
      title: rec.title,
      status: rec.status,
      tags: rec.tags,
      summaryPreview:
        rec.summary.length > 160 ? `${rec.summary.slice(0, 157)}...` : rec.summary,
      checkpointCount: rec.checkpoints.length,
      updatedAtMs: rec.updatedAtMs,
      originNode: rec.originNode
    }));

    return {
      nodeName: this.nodeName,
      total: filtered.length,
      activeCount,
      sessions
    };
  }

  async getSession(params?: SessionGetParams): Promise<SessionGetResult> {
    await this.reconcileLocalDisk();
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

    // Clamp against actual record length so large sessions are always fully paginatable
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

    return {
      found: true,
      mode,
      session: viewSession,
      checkpointsReturned: slicedCheckpoints.length,
      checkpointsTotal: totalCheckpoints,
      hasMoreCheckpoints,
      truncatedFields
    };
  }

  async saveSessionCheckpoint(params: SessionSaveParams): Promise<SessionSaveResult> {
    const result = await this.mutex.runExclusive(async () => {
      if (!this.initialized) await this.initialize();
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

      const created = !existing;
      const prevManifest = Object.hasOwn(this.manifest.entries, sessionId)
        ? this.manifest.entries[sessionId]
        : undefined;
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
      const tags =
        params.tags !== undefined
          ? normalizeStringList(params.tags, 20, 48, "tags", truncatedFields, true)
          : existing?.tags ?? [];
      const relatedRepos =
        params.relatedRepos !== undefined
          ? normalizeStringList(params.relatedRepos, 20, 260, "relatedRepos", truncatedFields, true)
          : existing?.relatedRepos ?? [];
      const devices =
        params.devices !== undefined
          ? normalizeStringList(params.devices, 20, 64, "devices", truncatedFields, true)
          : existing?.devices ?? [];
      const decisions =
        params.decisions !== undefined
          ? normalizeStringList(
              params.decisions,
              this.maxListItems,
              this.maxItemChars,
              "decisions",
              truncatedFields
            )
          : existing?.decisions ?? [];
      const nextSteps =
        params.nextSteps !== undefined
          ? normalizeStringList(
              params.nextSteps,
              this.maxListItems,
              this.maxItemChars,
              "nextSteps",
              truncatedFields
            )
          : existing?.nextSteps ?? [];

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
          nodeName: this.nodeName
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
      this.statusCache.set(sessionId, "active");
      this.manifest.entries[sessionId] = {
        sessionId,
        sha256: sha256Utf8(serialized),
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
        truncatedFields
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
      syncedPeers
    };
  }

  async closeSession(params: SessionCloseParams): Promise<SessionCloseResult> {
    const result = await this.mutex.runExclusive(async () => {
      if (!this.initialized) await this.initialize();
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
      let totalCheckpointsRecorded = existing.totalCheckpointsRecorded;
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
      this.statusCache.set(sessionId, "done");
      this.manifest.entries[sessionId] = {
        sessionId,
        sha256: sha256Utf8(serialized),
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
    if (!url.pathname.startsWith("/internal/sessions/")) return false;

    if (!verifyPeerAuthRequest(req, this.clusterId, this.clusterKey)) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_peer" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/sessions/manifest") {
      const manifest = await this.getManifest();
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify(manifest));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/sessions/file") {
      const rawId = url.searchParams.get("id") || "";
      if (!SESSION_ID_RE.test(rawId) || isWindowsReservedSegment(rawId)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_session_id" }));
        return true;
      }
      await this.reconcileLocalDisk();
      const entry = Object.hasOwn(this.manifest.entries, rawId)
        ? this.manifest.entries[rawId]
        : undefined;
      if (!entry || entry.deleted) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return true;
      }
      try {
        const abs = this.sessionFilePath(rawId);
        await assertNoSymlinkInside(abs, this.sessionsDir);
        const content = await fs.readFile(abs, "utf8");
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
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

    if (req.method === "POST" && url.pathname === "/internal/sessions/notify") {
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

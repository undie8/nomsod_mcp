import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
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

export type SessionPeerProvider = () => Promise<string[]>;

export interface ClusterSessionStoreOptions {
  rootDir: string;
  nodeName: string;
  sessionsDir?: string;
  resolvePeers?: SessionPeerProvider;
  syncIntervalMs?: number;
  /** Storage ceiling for long text fields (summary, currentState). Configurable for large tasks. */
  maxFieldChars?: number;
  /** Storage ceiling for list fields (decisions, nextSteps). Configurable for large tasks. */
  maxListItems?: number;
  /** Storage ceiling for each list item or checkpoint note. */
  maxItemChars?: number;
  /** Ring-buffer ceiling for stored checkpoints per session. */
  maxCheckpoints?: number;
  /** Hard safety ceiling per session JSON file in bytes. */
  maxFileBytes?: number;
  /** Auto-prune closed sessions older than this many days (0 disables age pruning). */
  retentionDays?: number;
  /** Maximum number of closed sessions retained before oldest are pruned. */
  maxClosedSessions?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".sessions-manifest.json";
const SESSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const COMPACT_SUMMARY_CHARS = 1_000;
const COMPACT_STATE_CHARS = 1_600;
const COMPACT_DEFAULT_CHECKPOINTS = 5;

function sha256Utf8(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function validateSessionId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!SESSION_ID_RE.test(normalized)) {
    throw new Error(
      `Invalid sessionId "${raw}". Use 1-96 lowercase letters, digits, hyphens, or underscores.`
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
  const suffix = randomBytes(2).toString("hex");
  return `${y}${m}${day}-${slug || "session"}-${suffix}`;
}

function clipText(
  raw: string,
  maxChars: number,
  fieldName: string,
  truncatedFields: string[]
): string {
  if (raw.length <= maxChars) return raw;
  if (!truncatedFields.includes(fieldName)) truncatedFields.push(fieldName);
  return raw.slice(0, Math.max(0, maxChars - 3)) + "...";
}

function normalizeStringList(
  items: string[] | undefined,
  maxItems: number,
  maxItemChars: number,
  fieldName: string,
  truncatedFields: string[]
): string[] {
  if (!Array.isArray(items)) return [];
  const cleaned: string[] = [];
  for (const item of items) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed) continue;
    if (cleaned.length >= maxItems) {
      if (!truncatedFields.includes(fieldName)) truncatedFields.push(fieldName);
      break;
    }
    cleaned.push(clipText(trimmed, maxItemChars, fieldName, truncatedFields));
  }
  return cleaned;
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

function httpRequestBuffer(
  url: string,
  method: "GET" | "POST",
  maxBytes: number,
  timeoutMs = 2_500
): Promise<{ status: number; body: Buffer } | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: { status: number; body: Buffer } | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = http.request(url, { method, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size <= maxBytes + 64 * 1024) {
          chunks.push(buf);
        }
      });
      res.on("end", () => {
        if (size > maxBytes + 64 * 1024) {
          finish(null);
          return;
        }
        finish({ status: res.statusCode || 0, body: Buffer.concat(chunks) });
      });
    });

    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tempPath, content, "utf8");
  await fs.rename(tempPath, targetPath);
}

async function safeUnlink(targetPath: string): Promise<void> {
  try {
    await fs.unlink(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export class ClusterSessionStore {
  readonly sessionsDir: string;
  readonly nodeName: string;
  private readonly resolvePeers?: SessionPeerProvider;
  private readonly syncIntervalMs: number;
  private readonly maxFieldChars: number;
  private readonly maxListItems: number;
  private readonly maxItemChars: number;
  private readonly maxCheckpoints: number;
  private readonly maxFileBytes: number;
  private readonly retentionDays: number;
  private readonly maxClosedSessions: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private manifest: SessionManifest;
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
      entries: {}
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
    await fs.mkdir(this.sessionsDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.manifestPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionManifest>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        const cleanEntries: Record<string, SessionManifestEntry> = {};
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (!SESSION_ID_RE.test(key) || !entry || typeof entry !== "object") continue;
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
    await this.reconcileLocalDisk();
  }

  start(): void {
    void this.initialize().then(() => this.syncWithPeers());
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      void this.syncWithPeers();
    }, this.syncIntervalMs);
    this.syncTimer.unref();
  }

  stop(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
  }

  private async saveManifest(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
    await atomicWriteUtf8(this.manifestPath(), JSON.stringify(this.manifest, null, 2) + "\n");
  }

  private async readSessionRecord(sessionId: string): Promise<SessionRecord | null> {
    try {
      const raw = await fs.readFile(this.sessionFilePath(sessionId), "utf8");
      const parsed = JSON.parse(raw) as SessionRecord;
      if (!parsed || parsed.version !== 1 || typeof parsed.sessionId !== "string") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async reconcileLocalDisk(): Promise<boolean> {
    if (!this.initialized) await this.initialize();
    let entries;
    try {
      entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
    } catch {
      return false;
    }

    const onDisk = new Map<string, { sha256: string; bytes: number; mtimeMs: number }>();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
      const sessionId = entry.name.slice(0, -5);
      if (!SESSION_ID_RE.test(sessionId)) continue;
      try {
        const abs = path.join(this.sessionsDir, entry.name);
        const stat = await fs.stat(abs);
        if (stat.size > this.maxFileBytes) continue;
        const content = await fs.readFile(abs, "utf8");
        onDisk.set(sessionId, {
          sha256: sha256Utf8(content),
          bytes: Buffer.byteLength(content, "utf8"),
          mtimeMs: Math.round(stat.mtimeMs)
        });
      } catch {
        // Ignore transient file read errors
      }
    }

    let changed = false;
    const nowMs = this.now();

    for (const [sessionId, file] of onDisk.entries()) {
      const existing = this.manifest.entries[sessionId];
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
      if (!existing.deleted && !onDisk.has(sessionId)) {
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

    if (changed) {
      await this.saveManifest();
    }
    return changed;
  }

  private async pruneOldClosedSessions(): Promise<boolean> {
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

    await this.saveManifest();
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

    const results = await Promise.all(
      peers.map(async base => {
        const res = await httpRequestBuffer(
          base.replace(/\/$/, "") + "/internal/sessions/notify",
          "POST",
          16 * 1024,
          2_000
        );
        return res !== null && res.status >= 200 && res.status < 300;
      })
    );
    return results.filter(Boolean).length;
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.syncInFlight) {
      this.syncPending = true;
      await this.syncInFlight;
      if (this.syncInFlight) return this.syncInFlight;
    }

    this.syncPending = false;
    this.syncInFlight = (async () => {
      let totalPeersReached = 0;
      let totalApplied = 0;

      do {
        this.syncPending = false;
        const pass = await this.syncWithPeersOnce();
        totalPeersReached = Math.max(totalPeersReached, pass.peersReached);
        totalApplied += pass.applied;
      } while (this.syncPending);

      return { peersReached: totalPeersReached, applied: totalApplied };
    })().finally(() => {
      this.syncInFlight = undefined;
    });

    return this.syncInFlight;
  }

  private async syncWithPeersOnce(): Promise<{ peersReached: number; applied: number }> {
    await this.reconcileLocalDisk();
    await this.pruneOldClosedSessions();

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

    let peersReached = 0;
    let applied = 0;
    let manifestDirty = false;

    for (const base of peers) {
      const cleanBase = base.replace(/\/$/, "");
      const res = await httpRequestBuffer(
        `${cleanBase}/internal/sessions/manifest`,
        "GET",
        this.maxFileBytes,
        2_500
      );
      if (!res || res.status !== 200) continue;

      let remote: SessionManifest;
      try {
        remote = JSON.parse(res.body.toString("utf8")) as SessionManifest;
      } catch {
        continue;
      }
      if (!remote || remote.version !== 1 || !remote.entries) continue;
      peersReached += 1;

      for (const [sessionId, remoteEntry] of Object.entries(remote.entries)) {
        if (!SESSION_ID_RE.test(sessionId) || !remoteEntry || typeof remoteEntry.updatedAtMs !== "number") {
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

        const localEntry = this.manifest.entries[sessionId];
        if (!isRemoteEntryNewer(localEntry, normalizedRemote)) continue;

        const absPath = this.sessionFilePath(sessionId);
        if (normalizedRemote.deleted) {
          await safeUnlink(absPath);
          this.manifest.entries[sessionId] = normalizedRemote;
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
          manifestDirty = true;
          applied += 1;
          continue;
        }

        const fileRes = await httpRequestBuffer(
          `${cleanBase}/internal/sessions/file?id=${encodeURIComponent(sessionId)}`,
          "GET",
          this.maxFileBytes,
          3_000
        );
        if (!fileRes || fileRes.status !== 200) continue;
        const content = fileRes.body.toString("utf8");
        const actualSha = sha256Utf8(content);
        if (normalizedRemote.sha256 && actualSha !== normalizedRemote.sha256) {
          this.log("warn", `[session-sync] sha256 mismatch for ${sessionId} from ${cleanBase}; skipping`);
          continue;
        }

        await atomicWriteUtf8(absPath, content);
        this.manifest.entries[sessionId] = {
          ...normalizedRemote,
          sha256: actualSha,
          bytes: Buffer.byteLength(content, "utf8")
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
        manifestDirty = true;
        applied += 1;
      }
    }

    if (manifestDirty) {
      await this.saveManifest();
      this.log("info", `[session-sync] applied ${applied} session update(s) from ${peersReached} peer(s)`);
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = null;
    return { peersReached, applied };
  }

  async status(): Promise<SessionSyncStatus> {
    await this.reconcileLocalDisk();
    let totalSessions = 0;
    let activeSessions = 0;
    for (const entry of Object.values(this.manifest.entries)) {
      if (entry.deleted) continue;
      const rec = await this.readSessionRecord(entry.sessionId);
      if (!rec) continue;
      totalSessions += 1;
      if (rec.status === "active") activeSessions += 1;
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
    const checkpointLimit = clampInt(
      params?.checkpointLimit,
      mode === "full" ? this.maxCheckpoints : COMPACT_DEFAULT_CHECKPOINTS,
      0,
      this.maxCheckpoints
    );
    const checkpointOffset = clampInt(params?.checkpointOffset, 0, 0, this.maxCheckpoints);

    let record: SessionRecord | null = null;
    if (params?.sessionId) {
      const validId = validateSessionId(params.sessionId);
      const entry = this.manifest.entries[validId];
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

    // Slice checkpoints from newest backwards using offset & limit, then return in chronological order
    const totalCheckpoints = record.checkpoints.length;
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
            summary: clipText(record.summary, COMPACT_SUMMARY_CHARS, "summary", truncatedFields),
            currentState: clipText(
              record.currentState,
              COMPACT_STATE_CHARS,
              "currentState",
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
    await this.reconcileLocalDisk();
    const nowMs = this.now();
    const truncatedFields: string[] = [];

    let sessionId: string;
    let existing: SessionRecord | null = null;
    if (params.sessionId) {
      sessionId = validateSessionId(params.sessionId);
      const entry = this.manifest.entries[sessionId];
      if (entry && !entry.deleted) {
        existing = await this.readSessionRecord(sessionId);
      }
    } else {
      sessionId = generateSessionId(params.title, nowMs);
    }

    const created = !existing;
    const prevManifest = this.manifest.entries[sessionId];
    const updatedAtMs = Math.max(nowMs, (prevManifest?.updatedAtMs ?? 0) + 1);

    const title = clipText(
      (params.title ?? existing?.title ?? sessionId).trim() || sessionId,
      200,
      "title",
      truncatedFields
    );
    const summary =
      params.summary !== undefined
        ? clipText(params.summary.trim(), this.maxFieldChars, "summary", truncatedFields)
        : existing?.summary ?? "";
    const currentState =
      params.currentState !== undefined
        ? clipText(params.currentState.trim(), this.maxFieldChars, "currentState", truncatedFields)
        : existing?.currentState ?? "";
    const tags =
      params.tags !== undefined
        ? normalizeStringList(params.tags, 20, 48, "tags", truncatedFields)
        : existing?.tags ?? [];
    const relatedRepos =
      params.relatedRepos !== undefined
        ? normalizeStringList(params.relatedRepos, 20, 260, "relatedRepos", truncatedFields)
        : existing?.relatedRepos ?? [];
    const devices =
      params.devices !== undefined
        ? normalizeStringList(params.devices, 20, 64, "devices", truncatedFields)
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
      const note = clipText(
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

    await atomicWriteUtf8(this.sessionFilePath(sessionId), serialized);
    this.manifest.entries[sessionId] = {
      sessionId,
      sha256: sha256Utf8(serialized),
      bytes,
      updatedAtMs,
      originNode: this.nodeName
    };
    this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
    await this.saveManifest();

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      created,
      sessionId,
      title,
      status: "active",
      updatedAtMs,
      checkpointCount: checkpoints.length,
      truncatedFields,
      syncedPeers
    };
  }

  async closeSession(params: SessionCloseParams): Promise<SessionCloseResult> {
    await this.reconcileLocalDisk();
    const sessionId = validateSessionId(params.sessionId);
    const existing = await this.readSessionRecord(sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const nowMs = this.now();
    const prevManifest = this.manifest.entries[sessionId];
    const updatedAtMs = Math.max(nowMs, (prevManifest?.updatedAtMs ?? 0) + 1);
    const truncatedFields: string[] = [];

    const checkpoints = [...existing.checkpoints];
    let totalCheckpointsRecorded = existing.totalCheckpointsRecorded;
    if (params.finalNote && params.finalNote.trim()) {
      checkpoints.push({
        id: `cp_${updatedAtMs}_${randomBytes(2).toString("hex")}`,
        atMs: updatedAtMs,
        note: clipText(params.finalNote.trim(), this.maxItemChars, "finalNote", truncatedFields),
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
          ? clipText(params.summary.trim(), this.maxFieldChars, "summary", truncatedFields)
          : existing.summary,
      checkpoints,
      totalCheckpointsRecorded,
      updatedAtMs,
      closedAtMs: updatedAtMs,
      originNode: this.nodeName
    };

    const serialized = JSON.stringify(record, null, 2) + "\n";
    await atomicWriteUtf8(this.sessionFilePath(sessionId), serialized);
    this.manifest.entries[sessionId] = {
      sessionId,
      sha256: sha256Utf8(serialized),
      bytes: Buffer.byteLength(serialized, "utf8"),
      updatedAtMs,
      originNode: this.nodeName
    };
    this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
    await this.saveManifest();

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      sessionId,
      status: "done",
      closedAtMs: updatedAtMs,
      syncedPeers
    };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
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
      if (!SESSION_ID_RE.test(rawId)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_session_id" }));
        return true;
      }
      await this.reconcileLocalDisk();
      const entry = this.manifest.entries[rawId];
      if (!entry || entry.deleted) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
        return true;
      }
      try {
        const content = await fs.readFile(this.sessionFilePath(rawId), "utf8");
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
      void this.syncWithPeers();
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

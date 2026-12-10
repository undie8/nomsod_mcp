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
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isConfirmedMissing,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  normalizeOptionalEmail,
  normalizeOptionalHttpsUrl,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import { searchWeightedDocuments } from "./search-index.js";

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
const SESSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const COMPACT_SUMMARY_CHARS = 1_000;
const COMPACT_STATE_CHARS = 1_600;
const COMPACT_DEFAULT_CHECKPOINTS = 5;
const COMPACT_LIST_ITEMS = 10;
const COMPACT_LIST_ITEM_CHARS = 240;
const STALE_ACTIVE_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STALE_IDS_REPORTED = 20;

export interface SessionQueryMatch {
  score: number;
  matchedFields: string[];
  snippet: string;
}

function extractMatchSnippet(text: string, tokenLower: string, maxChars = 160): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  const idx = clean.toLowerCase().indexOf(tokenLower);
  if (idx < 0) return clipTextSafe(clean, maxChars);
  const start = Math.max(0, idx - 48);
  const end = Math.min(clean.length, start + maxChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export function scoreSessionQuery(rec: SessionRecord, rawQuery: string): SessionQueryMatch | null {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return null;
  const tokens = Array.from(
    new Set(
      normalized
        .split(/\s+/)
        .map(t => t.trim())
        .filter(Boolean)
    )
  ).slice(0, 12);
  if (tokens.length === 0) return null;

  const checkpointsNewestFirst = [...rec.checkpoints].reverse().map(c => c.note);
  const accountEmails = rec.accountEmails?.length
    ? rec.accountEmails
    : rec.accountEmail
      ? [rec.accountEmail]
      : [];
  const fieldBuckets: Array<{ field: string; weight: number; values: string[] }> = [
    { field: "title", weight: 10, values: [rec.title] },
    { field: "tags", weight: 8, values: rec.tags },
    { field: "accountEmails", weight: 8, values: accountEmails },
    { field: "chatTitle", weight: 7, values: rec.chatTitle ? [rec.chatTitle] : [] },
    { field: "summary", weight: 5, values: [rec.summary] },
    { field: "currentState", weight: 4, values: [rec.currentState] },
    { field: "decisions", weight: 4, values: rec.decisions },
    { field: "nextSteps", weight: 3, values: rec.nextSteps },
    { field: "relatedRepos", weight: 3, values: rec.relatedRepos },
    { field: "devices", weight: 2, values: rec.devices },
    { field: "checkpoints", weight: 3, values: checkpointsNewestFirst }
  ];

  const matchedTokens = new Set<string>();
  const matchedFields: string[] = [];
  let score = 0;
  let bestSnippet = "";
  let bestSnippetWeight = -1;

  for (const bucket of fieldBuckets) {
    let bucketMatched = false;
    for (const val of bucket.values) {
      if (!val) continue;
      const lower = val.toLowerCase();
      let valueHitToken = "";
      for (const tok of tokens) {
        if (lower.includes(tok)) {
          matchedTokens.add(tok);
          score += bucket.weight;
          bucketMatched = true;
          if (!valueHitToken) valueHitToken = tok;
        }
      }
      if (tokens.length > 1 && lower.includes(normalized)) {
        score += Math.ceil(bucket.weight * 0.6);
        bucketMatched = true;
        valueHitToken = normalized;
      }
      if (valueHitToken && bucket.weight > bestSnippetWeight) {
        bestSnippetWeight = bucket.weight;
        bestSnippet = extractMatchSnippet(val, valueHitToken, 160);
      }
    }
    if (bucketMatched) {
      matchedFields.push(bucket.field);
    }
  }

  if (matchedTokens.size < tokens.length) {
    return null;
  }

  return {
    score,
    matchedFields,
    snippet: bestSnippet || clipTextSafe(rec.summary || rec.title, 160)
  };
}

/** Shared production query parser for GET /sessions/get (exported for direct testing). */
export function parseSessionGetQuery(url: URL): SessionGetParams {
  const sessionId = url.searchParams.get("sessionId") || undefined;
  const modeRaw = url.searchParams.get("mode") || undefined;
  const mode = modeRaw === "full" || modeRaw === "compact" ? modeRaw : undefined;
  const limitParam = url.searchParams.get("checkpointLimit");
  const offsetParam = url.searchParams.get("checkpointOffset");
  const limitRaw = limitParam !== null && limitParam.trim() !== "" ? Number(limitParam) : NaN;
  const offsetRaw = offsetParam !== null && offsetParam.trim() !== "" ? Number(offsetParam) : NaN;
  return {
    sessionId,
    mode,
    checkpointLimit: Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined,
    checkpointOffset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.trunc(offsetRaw) : undefined
  };
}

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

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(item => typeof item === "string");
}

function isValidCheckpoint(v: unknown): v is SessionCheckpoint {
  if (!v || typeof v !== "object") return false;
  const c = v as Partial<SessionCheckpoint>;
  return (
    typeof c.id === "string" &&
    typeof c.atMs === "number" &&
    Number.isFinite(c.atMs) &&
    typeof c.note === "string" &&
    typeof c.nodeName === "string"
  );
}

function isValidSessionRecord(value: unknown, expectedId: string): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<SessionRecord>;
  return (
    r.version === 1 &&
    r.sessionId === expectedId &&
    typeof r.title === "string" &&
    (r.status === "active" || r.status === "done") &&
    typeof r.summary === "string" &&
    typeof r.currentState === "string" &&
    typeof r.originNode === "string" &&
    isStringArray(r.tags) &&
    isStringArray(r.relatedRepos) &&
    isStringArray(r.devices) &&
    isStringArray(r.decisions) &&
    isStringArray(r.nextSteps) &&
    Array.isArray(r.checkpoints) &&
    r.checkpoints.every(isValidCheckpoint) &&
    typeof r.totalCheckpointsRecorded === "number" &&
    Number.isFinite(r.totalCheckpointsRecorded) &&
    typeof r.createdAtMs === "number" &&
    Number.isFinite(r.createdAtMs) &&
    typeof r.updatedAtMs === "number" &&
    Number.isFinite(r.updatedAtMs) &&
    (r.closedAtMs === null || (typeof r.closedAtMs === "number" && Number.isFinite(r.closedAtMs)))
  );
}

function mergeConcurrentSessionRecord(
  local: SessionRecord,
  remote: SessionRecord,
  maxCheckpoints: number,
  nowMs: number,
  nodeName: string
): SessionRecord | null {
  const remoteCpIds = new Set(remote.checkpoints.map(c => c.id));
  const missingCps = local.checkpoints.filter(c => !remoteCpIds.has(c.id));

  const remoteEmails = new Set(
    [...(remote.accountEmails || []), ...(remote.accountEmail ? [remote.accountEmail] : [])].map(
      e => e.toLowerCase()
    )
  );
  const localEmails = [
    ...(local.accountEmails || []),
    ...(local.accountEmail ? [local.accountEmail] : [])
  ].filter(Boolean);
  const missingEmails = localEmails.filter(e => !remoteEmails.has(e.toLowerCase()));

  const diverged = missingCps.length > 0;
  const remoteTags = new Set(remote.tags.map(t => t.toLowerCase()));
  const missingTags = diverged
    ? local.tags.filter(t => !remoteTags.has(t.toLowerCase()))
    : [];

  if (missingCps.length === 0 && missingEmails.length === 0) {
    return null;
  }

  const mergedCheckpoints = [...remote.checkpoints, ...missingCps].sort((a, b) =>
    a.atMs !== b.atMs ? a.atMs - b.atMs : a.id.localeCompare(b.id)
  );
  if (mergedCheckpoints.length > maxCheckpoints) {
    mergedCheckpoints.splice(0, mergedCheckpoints.length - maxCheckpoints);
  }

  const remoteEmailList = Array.from(
    new Set(
      [...(remote.accountEmails || []), ...(remote.accountEmail ? [remote.accountEmail] : [])].filter(
        Boolean
      )
    )
  );
  const mergedEmails = Array.from(new Set([...remoteEmailList, ...missingEmails])).slice(0, 20);

  const mergedTags = [...remote.tags, ...missingTags].slice(0, 20);

  const checkpointsChanged =
    mergedCheckpoints.length !== remote.checkpoints.length ||
    mergedCheckpoints.some((cp, i) => cp.id !== remote.checkpoints[i]?.id);
  const emailsChanged =
    mergedEmails.length !== remoteEmailList.length ||
    mergedEmails.some((e, i) => e.toLowerCase() !== remoteEmailList[i]?.toLowerCase());
  const tagsChanged =
    mergedTags.length !== remote.tags.length ||
    mergedTags.some((t, i) => t.toLowerCase() !== remote.tags[i]?.toLowerCase());

  if (!checkpointsChanged && !emailsChanged && !tagsChanged) {
    return null;
  }

  const mergedUpdatedAtMs = Math.max(nowMs, remote.updatedAtMs + 1, local.updatedAtMs + 1);

  return {
    ...remote,
    tags: mergedTags,
    ...(mergedEmails.length > 0 ? { accountEmails: mergedEmails } : {}),
    ...(!remote.accountEmail && local.accountEmail ? { accountEmail: local.accountEmail } : {}),
    ...(!remote.chatPlatform && local.chatPlatform ? { chatPlatform: local.chatPlatform } : {}),
    ...(!remote.chatTitle && local.chatTitle ? { chatTitle: local.chatTitle } : {}),
    ...(!remote.conversationUrl && local.conversationUrl
      ? { conversationUrl: local.conversationUrl }
      : {}),
    checkpoints: mergedCheckpoints,
    totalCheckpointsRecorded: Math.max(
      remote.totalCheckpointsRecorded,
      local.totalCheckpointsRecorded,
      mergedCheckpoints.length
    ),
    updatedAtMs: mergedUpdatedAtMs,
    originNode: nodeName
  };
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
          const target = "/internal/sessions/notify";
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
    // Initialize BEFORE acquiring mutex to prevent non-re-entrant deadlock (P0-1)
    if (!this.initialized) await this.initialize();

    await this.mutex.runExclusive(async () => {
      await this.reconcileLocalDiskLocked();
      await this.pruneOldClosedSessionsLocked();
    });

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
      const manifestTarget = "/internal/sessions/manifest";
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
        this.log("warn", `[session-sync] ${lastErr}`);
        continue;
      }

      let remote: SessionManifest;
      try {
        remote = JSON.parse(decodeStrictUtf8Buffer(res.body)) as SessionManifest;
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

      const downloaded = new Map<string, { entry: SessionManifestEntry; content: string; status: "active" | "done" }>();
      const pendingDeletes: SessionManifestEntry[] = [];
      const rawEntries = Object.entries(remote.entries);
      if (rawEntries.length > MAX_REMOTE_MANIFEST_ENTRIES) {
        lastErr = `remote manifest from ${cleanBase} exceeded ${MAX_REMOTE_MANIFEST_ENTRIES} entries; truncating`;
        this.log("warn", `[session-sync] ${lastErr}`);
      }
      const boundedEntries = rawEntries.slice(0, MAX_REMOTE_MANIFEST_ENTRIES);
      const tombstoneCutoff = nowMs - this.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
      let batchBytes = 0;
      const pendingFetches: SessionManifestEntry[] = [];

      for (const [sessionId, remoteEntry] of boundedEntries) {
        if (this.stopped) break;
        try {
          if (
            !SESSION_ID_RE.test(sessionId) ||
            isWindowsReservedSegment(sessionId) ||
            !remoteEntry
          ) {
            continue;
          }
          if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) {
            lastErr = `rejected out-of-range timestamp for ${sessionId}`;
            this.log("warn", `[session-sync] ${lastErr} from ${cleanBase}`);
            continue;
          }

          const normalizedRemote: SessionManifestEntry = {
            sessionId,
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

          const localSnapshot = Object.hasOwn(this.manifest.entries, sessionId)
            ? this.manifest.entries[sessionId]
            : undefined;
          if (!isRemoteManifestEntryNewer(localSnapshot, normalizedRemote)) continue;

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
            lastErr = `skipping ${sessionId}: missing/invalid sha256`;
            continue;
          }
          if (normalizedRemote.bytes < 0 || normalizedRemote.bytes > this.maxFileBytes) {
            lastErr = `skipping ${sessionId}: advertised bytes (${normalizedRemote.bytes}) exceeds cap`;
            continue;
          }
          if (pendingFetches.length >= MAX_SYNC_BATCH_FILES) {
            lastErr = `session sync batch cap reached (${pendingFetches.length} files)`;
            break;
          }
          pendingFetches.push(normalizedRemote);
        } catch (entryErr) {
          lastErr = `failed preparing ${sessionId}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`;
        }
      }

      const acceptSessionPayload = (normalizedRemote: SessionManifestEntry, content: string): boolean => {
        const sessionId = normalizedRemote.sessionId;
        const contentBytes = Buffer.byteLength(content, "utf8");
        if (contentBytes > this.maxFileBytes) {
          lastErr = `session ${sessionId} exceeds byte cap`;
          return true;
        }
        if (batchBytes + contentBytes > MAX_SYNC_BUFFER_BYTES) {
          lastErr = `session sync batch buffer cap (${MAX_SYNC_BUFFER_BYTES} bytes) exceeded`;
          return false;
        }
        const actualSha = sha256Utf8(content);
        if (actualSha !== normalizedRemote.sha256) {
          lastErr = `sha256 mismatch for ${sessionId} from ${cleanBase}`;
          this.log("warn", `[session-sync] ${lastErr}`);
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch {
          lastErr = `invalid JSON for ${sessionId}`;
          return true;
        }
        if (!isValidSessionRecord(parsed, sessionId)) {
          lastErr = `invalid session schema for ${sessionId}`;
          return true;
        }
        batchBytes += contentBytes;
        downloaded.set(sessionId, {
          entry: {
            ...normalizedRemote,
            sha256: actualSha,
            bytes: contentBytes
          },
          content,
          status: parsed.status
        });
        return true;
      };

      const SESSION_BATCH_SIZE = 25;
      const singleFallback: SessionManifestEntry[] = [];
      if (pendingFetches.length > 1) {
        let batchEnabled = true;
        for (let i = 0; i < pendingFetches.length && batchBytes < MAX_SYNC_BUFFER_BYTES; i += SESSION_BATCH_SIZE) {
          if (this.stopped) break;
          if (!batchEnabled) {
            singleFallback.push(...pendingFetches.slice(i));
            break;
          }
          const chunk = pendingFetches.slice(i, i + SESSION_BATCH_SIZE);
          const batchTarget = `/internal/sessions/batch?ids=${encodeURIComponent(chunk.map(c => c.sessionId).join(","))}`;
          const batchAuth = createPeerRequestAuth(
            this.clusterId,
            this.clusterKey,
            "GET",
            cleanBase,
            batchTarget
          );
          const batchRes = await httpRequestBuffer(
            `${cleanBase}${batchTarget}`,
            "GET",
            MAX_SYNC_BUFFER_BYTES,
            10_000,
            batchAuth.headers
          );
          if (!batchRes || batchRes.status === 404) {
            batchEnabled = false;
            singleFallback.push(...pendingFetches.slice(i));
            break;
          }
          if (batchRes.status !== 200) {
            singleFallback.push(...chunk);
            continue;
          }
          const batchSig = String(batchRes.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, batchAuth.reqNonce, batchRes.status, batchRes.body, batchSig)) {
            singleFallback.push(...chunk);
            continue;
          }
          try {
            const parsedBatch = JSON.parse(decodeStrictUtf8Buffer(batchRes.body)) as {
              items?: Record<string, string>;
            };
            const itemsMap = parsedBatch?.items && typeof parsedBatch.items === "object" ? parsedBatch.items : {};
            for (const normalizedRemote of chunk) {
              const content = Object.hasOwn(itemsMap, normalizedRemote.sessionId)
                ? itemsMap[normalizedRemote.sessionId]
                : undefined;
              if (typeof content !== "string") continue;
              if (!acceptSessionPayload(normalizedRemote, content)) break;
            }
          } catch {
            singleFallback.push(...chunk);
          }
        }
      } else {
        singleFallback.push(...pendingFetches);
      }

      for (const normalizedRemote of singleFallback) {
        if (this.stopped) break;
        const sessionId = normalizedRemote.sessionId;
        try {
          if (downloaded.size >= MAX_SYNC_BATCH_FILES || batchBytes >= MAX_SYNC_BUFFER_BYTES) {
            lastErr = `session sync batch cap reached (${downloaded.size} files, ${batchBytes} bytes)`;
            break;
          }
          const fileTarget = `/internal/sessions/file?id=${encodeURIComponent(sessionId)}`;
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
            this.maxFileBytes,
            3_000,
            fileAuth.headers
          );
          if (!fileRes || fileRes.status !== 200) {
            lastErr = `file fetch failed for ${sessionId} (${fileRes ? fileRes.status : "unreachable"})`;
            continue;
          }
          const fileSig = String(fileRes.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, fileAuth.reqNonce, fileRes.status, fileRes.body, fileSig)) {
            lastErr = `file signature verification failed for ${sessionId}`;
            this.log("warn", `[session-sync] ${lastErr}`);
            continue;
          }
          const content = decodeStrictUtf8Buffer(fileRes.body);
          if (!acceptSessionPayload(normalizedRemote, content)) break;
        } catch (entryErr) {
          lastErr = `failed fetching ${sessionId}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`;
        }
      }

      if (downloaded.size > 0 || pendingDeletes.length > 0) {
        const peerApplied = await this.mutex.runExclusive(async () => {
          let dirty = false;
          let count = 0;
          let hasDoneWrite = false;

          try {
            for (const delEntry of pendingDeletes) {
              try {
                const sessionId = delEntry.sessionId;
                const current = Object.hasOwn(this.manifest.entries, sessionId)
                  ? this.manifest.entries[sessionId]
                  : undefined;
                if (!isRemoteManifestEntryNewer(current, delEntry)) continue;
                const absPath = this.sessionFilePath(sessionId);
                await assertNoSymlinkInside(absPath, this.sessionsDir);
                await safeUnlink(absPath);
                this.statusCache.delete(sessionId);
                this.recordCache.delete(sessionId);
                this.manifest.entries[sessionId] = delEntry;
                this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, delEntry.updatedAtMs);
                dirty = true;
                count += 1;
              } catch (err) {
                lastErr = `delete commit failed for ${delEntry.sessionId}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }

            for (const [sessionId, { entry, content, status }] of downloaded.entries()) {
              try {
                const current = Object.hasOwn(this.manifest.entries, sessionId)
                  ? this.manifest.entries[sessionId]
                  : undefined;
                if (!isRemoteManifestEntryNewer(current, entry)) continue;
                const wasActive =
                  Boolean(current && !current.deleted) &&
                  (this.statusCache.get(sessionId) ?? "active") === "active";
                if (
                  status === "active" &&
                  !wasActive &&
                  this.activeSessionCount() >= MAX_ACTIVE_SESSIONS
                ) {
                  lastErr = `max active sessions (${MAX_ACTIVE_SESSIONS}) reached`;
                  continue;
                }
                let finalContent = content;
                let finalEntry = entry;
                let finalParsed: SessionRecord | null = null;
                try {
                  const remoteParsed = JSON.parse(content);
                  if (isValidSessionRecord(remoteParsed, sessionId)) {
                    finalParsed = remoteParsed;
                    if (current && !current.deleted && current.sha256 !== entry.sha256) {
                      const localRec = await this.readSessionRecord(sessionId);
                      if (localRec) {
                        const merged = mergeConcurrentSessionRecord(
                          localRec,
                          remoteParsed,
                          this.maxCheckpoints,
                          this.now(),
                          this.nodeName
                        );
                        if (merged) {
                          const mergedSerialized = JSON.stringify(merged, null, 2) + "\n";
                          const mergedBytes = Buffer.byteLength(mergedSerialized, "utf8");
                          if (mergedBytes <= this.maxFileBytes) {
                            finalContent = mergedSerialized;
                            finalParsed = merged;
                            finalEntry = {
                              sessionId,
                              sha256: sha256Utf8(mergedSerialized),
                              bytes: mergedBytes,
                              updatedAtMs: merged.updatedAtMs,
                              originNode: this.nodeName
                            };
                          }
                        }
                      }
                    }
                  }
                } catch {
                  finalParsed = null;
                }
                const absPath = this.sessionFilePath(sessionId);
                await assertNoSymlinkInside(absPath, this.sessionsDir);
                await atomicWriteUtf8(absPath, finalContent);
                this.statusCache.set(sessionId, status);
                if (finalParsed) {
                  const st = await fs.lstat(absPath).catch(() => null);
                  this.putRecordCache(sessionId, {
                    record: finalParsed,
                    sha256: finalEntry.sha256,
                    mtimeMs: st?.mtimeMs ?? finalEntry.updatedAtMs,
                    size: st?.size ?? finalEntry.bytes
                  });
                } else {
                  this.recordCache.delete(sessionId);
                }
                this.manifest.entries[sessionId] = finalEntry;
                this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, finalEntry.updatedAtMs);
                dirty = true;
                count += 1;
                if (status === "done") hasDoneWrite = true;
              } catch (err) {
                lastErr = `write commit failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          } finally {
            if (dirty) {
              await this.saveManifestLocked();
            }
          }
          if (hasDoneWrite) {
            await this.pruneOldClosedSessionsLocked();
          }
          return count;
        });
        applied += peerApplied;
      }
      } catch (peerErr) {
        lastErr = `peer ${cleanBase} sync error: ${peerErr instanceof Error ? peerErr.message : String(peerErr)}`;
        this.log("warn", `[session-sync] ${lastErr}`);
      }
    }

    if (applied > 0) {
      this.log("info", `[session-sync] applied ${applied} session update(s) from ${peersReached} peer(s)`);
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = lastErr;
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
    if (!url.pathname.startsWith("/internal/sessions/")) return false;

    const requestTarget = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(req, requestTarget, this.clusterId, this.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_peer" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/sessions/manifest") {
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
        const content = await readBoundedUtf8File(abs, this.sessionsDir, this.maxFileBytes);
        const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, content);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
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

    if (req.method === "GET" && url.pathname === "/internal/sessions/batch") {
      const rawIds = (url.searchParams.get("ids") || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 25);
      await this.reconcileLocalDisk(false);
      const items = nullProtoRecord<string>();
      let totalBytes = 0;
      for (const rawId of rawIds) {
        if (!SESSION_ID_RE.test(rawId) || isWindowsReservedSegment(rawId)) continue;
        const entry = Object.hasOwn(this.manifest.entries, rawId)
          ? this.manifest.entries[rawId]
          : undefined;
        if (!entry || entry.deleted) continue;
        try {
          const abs = this.sessionFilePath(rawId);
          const content = await readBoundedUtf8File(abs, this.sessionsDir, this.maxFileBytes);
          const bytes = Buffer.byteLength(content, "utf8");
          if (totalBytes + bytes > MAX_SYNC_BUFFER_BYTES) break;
          items[rawId] = content;
          totalBytes += bytes;
        } catch {
          continue;
        }
      }
      const body = JSON.stringify({ items });
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/sessions/notify") {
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

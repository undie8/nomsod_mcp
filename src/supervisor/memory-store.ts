import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { URL } from "node:url";
import type {
  MemoryDeleteParams,
  MemoryDeleteResult,
  MemoryGetParams,
  MemoryGetResult,
  MemoryListItem,
  MemoryManifest,
  MemoryManifestEntry,
  MemoryRecord,
  MemoryRevisionEntry,
  MemorySaveParams,
  MemorySaveResult,
  MemorySearchParams,
  MemorySearchResult,
  MemorySyncStatus,
  MemoryVersionBump
} from "../shared/memory-types.js";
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
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  normalizeOptionalEmail,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import {
  prepareSearchDocument,
  searchWeightedDocuments,
  type PreparedSearchDocument,
  type WeightedFieldBucket
} from "./search-index.js";

export type MemoryPeerProvider = () => Promise<string[]>;

export interface ClusterMemoryStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId?: string;
  clusterKey?: string;
  memoriesDir?: string;
  resolvePeers?: MemoryPeerProvider;
  syncIntervalMs?: number;
  maxContentChars?: number;
  maxTitleChars?: number;
  maxTags?: number;
  maxFileBytes?: number;
  maxMemories?: number;
  maxRevisions?: number;
  tombstoneRetentionDays?: number;
  reconcileIntervalMs?: number;
  notifyWaitMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".memories-manifest.json";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_REMOTE_MANIFEST_ENTRIES = 2_000;
const MAX_SYNC_BATCH_FILES = 200;
const MAX_SYNC_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_TOMBSTONES = 1_500;
const MAX_SEARCH_CONTENT_TOTAL_CHARS = 32_000;
const RECONCILE_CONCURRENCY = 16;
const MEMORY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const REVISION_RE = /^(\d{1,6})\.(\d{1,6})$/;
const MAX_CHANGE_NOTE_CHARS = 240;
const THAI_OR_CJK_RE = /[\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;
const THAI_DIFF_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("th", { granularity: "word" })
    : null;

export function parseRevision(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const m = REVISION_RE.exec(raw.trim());
  if (!m) return null;
  return `${Number(m[1])}.${Number(m[2])}`;
}

export function normalizeRevision(raw?: string): string {
  return parseRevision(raw) ?? "1.0";
}

export function bumpRevision(current: string, bump: MemoryVersionBump): string {
  const m = REVISION_RE.exec(normalizeRevision(current));
  const major = m ? Number(m[1]) : 1;
  const minor = m ? Number(m[2]) : 0;
  return bump === "major" ? `${major + 1}.0` : `${major}.${minor + 1}`;
}

function addDiffToken(counts: Map<string, number>, tok: string): void {
  if (!tok) return;
  counts.set(tok, (counts.get(tok) ?? 0) + 1);
}

function tokenizeForDiff(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const parts = text
    .toLowerCase()
    .split(/[\s.,;:!?()[\]{}<>"'`/\\|+=*-]+/)
    .filter(Boolean);
  for (const part of parts) {
    if (THAI_OR_CJK_RE.test(part)) {
      let segmented = 0;
      if (THAI_DIFF_SEGMENTER) {
        for (const seg of THAI_DIFF_SEGMENTER.segment(part)) {
          if (seg.isWordLike && seg.segment.trim()) {
            addDiffToken(counts, seg.segment.trim());
            segmented += 1;
          }
        }
      }
      if (segmented <= 1 && part.length >= 4) {
        const chars = Array.from(part);
        for (let i = 0; i <= chars.length - 3; i++) {
          addDiffToken(counts, chars.slice(i, i + 3).join(""));
        }
      } else if (segmented === 0) {
        addDiffToken(counts, part);
      }
    } else {
      addDiffToken(counts, part);
    }
  }
  return counts;
}

export function detectMemoryBump(
  prev: { title: string; category: string; content: string },
  next: { title: string; category: string; content: string }
): MemoryVersionBump {
  if (prev.category !== next.category) return "major";
  const prevText = `${prev.title}\n${prev.content}`;
  const nextText = `${next.title}\n${next.content}`;
  const a = tokenizeForDiff(prevText);
  const b = tokenizeForDiff(nextText);
  let totalA = 0;
  let totalB = 0;
  let overlap = 0;
  for (const [tok, cnt] of a) {
    totalA += cnt;
    const bCnt = b.get(tok);
    if (bCnt) overlap += Math.min(cnt, bCnt);
  }
  for (const cnt of b.values()) totalB += cnt;
  if (totalA + totalB === 0) return "minor";
  const diceDistance = 1 - (2 * overlap) / (totalA + totalB);
  return diceDistance >= 0.35 ? "major" : "minor";
}

function sameTagSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  for (const item of b) {
    if (!setA.has(item)) return false;
  }
  return true;
}

export interface MemoryQueryMatch {
  score: number;
  matchedFields: string[];
  snippet: string;
}

export function validateMemoryId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!MEMORY_ID_RE.test(normalized) || isWindowsReservedSegment(normalized)) {
    throw new Error(
      `Invalid memoryId "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,95}$/ and not be a reserved name.`
    );
  }
  return normalized;
}

function normalizeCategory(raw?: string): string {
  const cleaned = (raw || "general")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!cleaned || !CATEGORY_RE.test(cleaned)) return "general";
  return cleaned;
}

function generateMemoryId(title: string, category: string): string {
  const slugBase = `${category}-${title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const rand = randomBytes(4).toString("hex");
  const candidate = slugBase ? `${slugBase}-${rand}` : `mem-${rand}`;
  return validateMemoryId(candidate);
}

function buildMemorySearchBuckets(rec: MemoryRecord): WeightedFieldBucket[] {
  return [
    { field: "title", weight: 10, values: [rec.title] },
    { field: "memoryId", weight: 8, values: [rec.memoryId] },
    { field: "tags", weight: 8, values: rec.tags },
    { field: "category", weight: 6, values: [rec.category] },
    { field: "accountEmail", weight: 6, values: rec.accountEmail ? [rec.accountEmail] : [] },
    { field: "sourceSessionId", weight: 4, values: rec.sourceSessionId ? [rec.sourceSessionId] : [] },
    { field: "content", weight: 4, values: [rec.content] }
  ];
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function revisionHistoryKey(entry: {
  revision?: string;
  updatedAtMs: number;
  originNode: string;
  title: string;
  category: string;
  content: string;
}): string {
  return [
    normalizeRevision(entry.revision),
    String(entry.updatedAtMs),
    entry.originNode,
    sha256Utf8(`${entry.title}\0${entry.category}\0${entry.content}`)
  ].join("\0");
}

export function mergeMemoryRevisionHistory(
  winner: MemoryRecord,
  loser: MemoryRecord | null,
  maxRevisions: number
): { history: MemoryRevisionEntry[]; changed: boolean } {
  const cap = Math.max(0, Math.trunc(maxRevisions));
  const winnerHistory = winner.history ?? [];
  if (!loser || cap === 0) {
    return { history: winnerHistory.slice(0, cap), changed: false };
  }

  const winnerCurrentKey = revisionHistoryKey({
    revision: winner.revision,
    updatedAtMs: winner.updatedAtMs,
    originNode: winner.originNode,
    title: winner.title,
    category: winner.category,
    content: winner.content
  });

  const byKey = new Map<string, MemoryRevisionEntry>();
  const addEntry = (entry: MemoryRevisionEntry): void => {
    const key = revisionHistoryKey(entry);
    if (key === winnerCurrentKey || byKey.has(key)) return;
    byKey.set(key, {
      ...entry,
      revision: normalizeRevision(entry.revision),
      tags: [...entry.tags]
    });
  };

  for (const item of winnerHistory) {
    addEntry(item);
  }

  const differsFromWinner =
    loser.title !== winner.title ||
    loser.category !== winner.category ||
    loser.content !== winner.content ||
    !sameTagSet(loser.tags, winner.tags);
  if (differsFromWinner) {
    addEntry({
      revision: normalizeRevision(loser.revision),
      title: loser.title,
      category: loser.category,
      tags: [...loser.tags],
      content: loser.content,
      updatedAtMs: loser.updatedAtMs,
      originNode: loser.originNode,
      changeNote: loser.changeNote || `Merged concurrent edit from ${loser.originNode}`
    });
  }

  for (const item of loser.history ?? []) {
    addEntry(item);
  }

  const merged = Array.from(byKey.values())
    .sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      const nodeCmp = compareCodeUnits(b.originNode, a.originNode);
      if (nodeCmp !== 0) return nodeCmp;
      const revCmp = compareCodeUnits(b.revision, a.revision);
      if (revCmp !== 0) return revCmp;
      return compareCodeUnits(revisionHistoryKey(b), revisionHistoryKey(a));
    })
    .slice(0, cap);

  const prevKeys = winnerHistory.slice(0, cap).map(revisionHistoryKey);
  const nextKeys = merged.map(revisionHistoryKey);
  const changed =
    prevKeys.length !== nextKeys.length || prevKeys.some((key, idx) => key !== nextKeys[idx]);
  return { history: merged, changed };
}

export class ClusterMemoryStore {
  readonly memoriesDir: string;
  private readonly nodeName: string;
  private readonly clusterId: string;
  private readonly clusterKey: string;
  private readonly resolvePeers: MemoryPeerProvider;
  private readonly syncIntervalMs: number;
  private readonly maxContentChars: number;
  private readonly maxTitleChars: number;
  private readonly maxTags: number;
  private readonly maxFileBytes: number;
  private readonly maxMemories: number;
  private readonly maxRevisions: number;
  private readonly tombstoneRetentionMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly notifyWaitMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;
  private readonly mutex = new AsyncMutex();
  private readonly inFlightNotifyPeers = new Set<string>();
  private readonly recordCache = new Map<
    string,
    {
      record: MemoryRecord;
      sha256: string;
      mtimeMs: number;
      size: number;
      preparedSearch: PreparedSearchDocument;
    }
  >();

  private manifest: MemoryManifest;
  private initialized = false;
  private lastReconcileMs = 0;
  private initPromise: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private initialSyncTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | null = null;
  private stopped = false;

  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(options: ClusterMemoryStoreOptions) {
    this.memoriesDir = path.resolve(
      options.memoriesDir || path.join(options.rootDir, "data", "memories")
    );
    this.nodeName = (options.nodeName || "node").trim() || "node";
    this.clusterId = (options.clusterId || "nomsod-main-v1").trim();
    this.clusterKey = (options.clusterKey || "").trim();
    this.resolvePeers = options.resolvePeers || (async () => []);
    this.syncIntervalMs = clampInt(options.syncIntervalMs, 30_000, 1_000, 3_600_000);
    this.maxContentChars = clampInt(options.maxContentChars, 16_000, 256, 65_536);
    this.maxTitleChars = clampInt(options.maxTitleChars, 160, 16, 512);
    this.maxTags = clampInt(options.maxTags, 20, 1, 50);
    this.maxFileBytes = clampInt(options.maxFileBytes, 256 * 1024, 4 * 1024, 1024 * 1024);
    this.maxMemories = clampInt(options.maxMemories, 500, 10, 2_000);
    this.maxRevisions = clampInt(options.maxRevisions, 10, 0, 50);
    this.tombstoneRetentionMs =
      clampInt(options.tombstoneRetentionDays, 90, 1, 3650) * 24 * 60 * 60 * 1000;
    this.reconcileIntervalMs = clampInt(options.reconcileIntervalMs, 5_000, 0, 300_000);
    this.notifyWaitMs = clampInt(options.notifyWaitMs, 400, 0, 8_000);
    this.now = options.now || (() => Date.now());
    this.log =
      options.log ||
      ((level, msg) => {
        if (level === "warn") console.warn(`[memory-store] ${msg}`);
        else console.log(`[memory-store] ${msg}`);
      });

    this.manifest = {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: 0,
      entries: nullProtoRecord<MemoryManifestEntry>()
    };
  }

  private get manifestPath(): string {
    return path.join(this.memoriesDir, MANIFEST_FILENAME);
  }

  private memoryFilePath(memoryId: string): string {
    const valid = validateMemoryId(memoryId);
    return path.join(this.memoriesDir, `${valid}.json`);
  }

  private async tryReadBounded(absPath: string, maxBytes: number): Promise<string | null> {
    try {
      return await readBoundedUtf8File(absPath, this.memoriesDir, maxBytes);
    } catch {
      return null;
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await this.initializeLocked();
    });
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async initializeLocked(): Promise<void> {
    if (this.initialized) return;
    await fs.mkdir(this.memoriesDir, { recursive: true });
    await this.loadManifestLocked();
    await this.reconcileLocalDiskLocked();
    this.initialized = true;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.initialSyncTimer = setTimeout(() => {
      if (!this.stopped) {
        void this.syncWithPeers().catch(err =>
          this.log("warn", `initial sync failed: ${err instanceof Error ? err.message : String(err)}`)
        );
      }
    }, 5_000);
    this.initialSyncTimer.unref();

    this.timer = setInterval(() => {
      if (!this.stopped) {
        void this.syncWithPeers().catch(err =>
          this.log("warn", `periodic sync failed: ${err instanceof Error ? err.message : String(err)}`)
        );
      }
    }, this.syncIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.initialSyncTimer) {
      clearTimeout(this.initialSyncTimer);
      this.initialSyncTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => undefined);
    }
    await this.mutex.runExclusive(async () => {});
  }

  private async loadManifestLocked(): Promise<void> {
    const raw = await this.tryReadBounded(this.manifestPath, MAX_MANIFEST_BYTES);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<MemoryManifest>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        const clean = nullProtoRecord<MemoryManifestEntry>();
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (!entry || typeof entry !== "object") continue;
          let validId: string;
          try {
            validId = validateMemoryId(key);
          } catch {
            continue;
          }
          if (
            typeof entry.updatedAtMs === "number" &&
            Number.isFinite(entry.updatedAtMs) &&
            typeof entry.originNode === "string"
          ) {
            clean[validId] = {
              memoryId: validId,
              sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
              bytes: typeof entry.bytes === "number" ? entry.bytes : 0,
              updatedAtMs: entry.updatedAtMs,
              originNode: entry.originNode,
              ...(entry.deleted ? { deleted: true } : {})
            };
          }
        }
        this.manifest = {
          version: 1,
          nodeName: this.nodeName,
          updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
          entries: clean
        };
      }
    } catch {
      // Corrupt manifest will be rebuilt from disk on reconcile
    }
  }

  private async saveManifestLocked(): Promise<void> {
    this.pruneTombstonesLocked();
    this.manifest.nodeName = this.nodeName;
    this.manifest.updatedAtMs = this.now();
    await assertNoSymlinkInside(this.manifestPath, this.memoriesDir);
    await atomicWriteUtf8(this.manifestPath, JSON.stringify(this.manifest, null, 2));
  }

  private pruneTombstonesLocked(): void {
    const cutoff = this.now() - this.tombstoneRetentionMs;
    const tombstones: Array<[string, MemoryManifestEntry]> = [];
    for (const [id, entry] of Object.entries(this.manifest.entries)) {
      if (!entry.deleted) continue;
      if (entry.updatedAtMs < cutoff) {
        delete this.manifest.entries[id];
      } else {
        tombstones.push([id, entry]);
      }
    }
    if (tombstones.length > MAX_TOMBSTONES) {
      tombstones.sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
      const excess = tombstones.length - MAX_TOMBSTONES;
      for (let i = 0; i < excess; i++) {
        delete this.manifest.entries[tombstones[i][0]];
      }
    }
  }

  private async reconcileLocalDisk(force = false): Promise<void> {
    if (
      !force &&
      this.initialized &&
      this.reconcileIntervalMs > 0 &&
      this.now() - this.lastReconcileMs < this.reconcileIntervalMs
    ) {
      return;
    }
    await this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      if (
        !force &&
        this.reconcileIntervalMs > 0 &&
        this.now() - this.lastReconcileMs < this.reconcileIntervalMs
      ) {
        return;
      }
      await this.reconcileLocalDiskLocked();
    });
  }

  private setCachedRecord(
    record: MemoryRecord,
    sha256: string,
    mtimeMs: number,
    size: number
  ): {
    record: MemoryRecord;
    sha256: string;
    mtimeMs: number;
    size: number;
    preparedSearch: PreparedSearchDocument;
  } {
    const entry = {
      record,
      sha256,
      mtimeMs,
      size,
      preparedSearch: prepareSearchDocument(buildMemorySearchBuckets(record))
    };
    this.recordCache.set(record.memoryId, entry);
    return entry;
  }

  private async reconcileLocalDiskLocked(): Promise<void> {
    await fs.mkdir(this.memoriesDir, { recursive: true });
    let dirents: import("node:fs").Dirent[] = [];
    try {
      dirents = await fs.readdir(this.memoriesDir, { withFileTypes: true });
    } catch {
      return;
    }

    const candidates: Array<{ validId: string; fullPath: string }> = [];
    for (const d of dirents) {
      if (d.isSymbolicLink() || d.isDirectory()) continue;
      const file = d.name;
      if (!file.endsWith(".json") || file === MANIFEST_FILENAME) continue;
      const base = file.slice(0, -5);
      try {
        const validId = validateMemoryId(base);
        candidates.push({ validId, fullPath: path.join(this.memoriesDir, file) });
      } catch {
        continue;
      }
    }

    const foundOnDisk = new Set<string>();
    let changed = false;

    for (let i = 0; i < candidates.length; i += RECONCILE_CONCURRENCY) {
      const batch = candidates.slice(i, i + RECONCILE_CONCURRENCY);
      const inspected = await Promise.all(
        batch.map(async ({ validId, fullPath }) => {
          let stat: import("node:fs").Stats;
          try {
            stat = await fs.lstat(fullPath);
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size > this.maxFileBytes) {
              return null;
            }
          } catch {
            return null;
          }
          const cached = this.recordCache.get(validId);
          if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return { validId, fullPath, stat, cached, raw: null as string | null, rec: null as MemoryRecord | null };
          }
          const raw = await this.tryReadBounded(fullPath, this.maxFileBytes);
          if (!raw) return null;
          const rec = this.parseMemoryJson(raw, validId);
          if (!rec) return null;
          return { validId, fullPath, stat, cached: null, raw, rec };
        })
      );

      for (const item of inspected) {
        if (!item) continue;
        const { validId, fullPath, stat } = item;
        const existing = Object.hasOwn(this.manifest.entries, validId)
          ? this.manifest.entries[validId]
          : undefined;

        if (item.cached) {
          if (existing?.deleted) {
            const recordUpdatedAtMs =
              typeof item.cached.record.updatedAtMs === "number" &&
              Number.isFinite(item.cached.record.updatedAtMs) &&
              item.cached.record.updatedAtMs > 0
                ? item.cached.record.updatedAtMs
                : Math.round(stat.mtimeMs);
            if (recordUpdatedAtMs <= existing.updatedAtMs) {
              await safeUnlink(fullPath).catch(() => undefined);
              this.recordCache.delete(validId);
              continue;
            }
          }
          foundOnDisk.add(validId);
          if (!existing || existing.deleted || existing.sha256 !== item.cached.sha256) {
            this.manifest.entries[validId] = {
              memoryId: validId,
              sha256: item.cached.sha256,
              bytes: stat.size,
              updatedAtMs: item.cached.record.updatedAtMs,
              originNode: item.cached.record.originNode
            };
            changed = true;
          }
          continue;
        }

        const raw = item.raw!;
        const rec = item.rec!;
        if (existing?.deleted) {
          const recordUpdatedAtMs =
            typeof rec.updatedAtMs === "number" &&
            Number.isFinite(rec.updatedAtMs) &&
            rec.updatedAtMs > 0
              ? rec.updatedAtMs
              : Math.round(stat.mtimeMs);
          if (recordUpdatedAtMs <= existing.updatedAtMs) {
            await safeUnlink(fullPath).catch(() => undefined);
            this.recordCache.delete(validId);
            continue;
          }
        }
        foundOnDisk.add(validId);
        const sha = sha256Utf8(raw);
        const bytes = Buffer.byteLength(raw, "utf8");
        this.setCachedRecord(rec, sha, stat.mtimeMs, stat.size);
        if (!existing || existing.deleted || existing.sha256 !== sha) {
          this.manifest.entries[validId] = {
            memoryId: validId,
            sha256: sha,
            bytes,
            updatedAtMs: rec.updatedAtMs,
            originNode: rec.originNode
          };
          changed = true;
        }
      }
    }

    for (const [id, entry] of Object.entries(this.manifest.entries)) {
      if (!entry.deleted && !foundOnDisk.has(id)) {
        const missing = await fs.lstat(this.memoryFilePath(id)).then(
          () => false,
          (err: NodeJS.ErrnoException) => err?.code === "ENOENT"
        );
        if (!missing) {
          continue;
        }
        this.recordCache.delete(id);
        this.manifest.entries[id] = {
          memoryId: id,
          sha256: "",
          bytes: 0,
          updatedAtMs: Math.max(this.now(), (entry.updatedAtMs ?? 0) + 1),
          originNode: this.nodeName,
          deleted: true
        };
        changed = true;
      }
    }
    for (const cachedId of Array.from(this.recordCache.keys())) {
      if (!foundOnDisk.has(cachedId)) {
        this.recordCache.delete(cachedId);
      }
    }

    this.lastReconcileMs = this.now();
    if (changed) {
      await this.saveManifestLocked();
    }
  }

  private parseMemoryJson(raw: string, expectedId?: string): MemoryRecord | null {
    try {
      const parsed = JSON.parse(raw) as Partial<MemoryRecord>;
      if (!parsed || parsed.version !== 1) return null;
      if (typeof parsed.memoryId !== "string") return null;
      const validId = validateMemoryId(parsed.memoryId);
      if (expectedId && validId !== expectedId) return null;
      if (typeof parsed.title !== "string" || typeof parsed.content !== "string") return null;
      const accountEmail = normalizeOptionalEmail(
        typeof parsed.accountEmail === "string" ? parsed.accountEmail : undefined
      );
      const chatPlatform =
        typeof parsed.chatPlatform === "string" && parsed.chatPlatform.trim()
          ? parsed.chatPlatform.trim().toLowerCase().slice(0, 64)
          : undefined;
      const sourceSessionId =
        typeof parsed.sourceSessionId === "string" && parsed.sourceSessionId.trim()
          ? parsed.sourceSessionId.trim().slice(0, 96)
          : undefined;
      const lastVerifiedAtMs =
        typeof parsed.lastVerifiedAtMs === "number" &&
        Number.isFinite(parsed.lastVerifiedAtMs) &&
        parsed.lastVerifiedAtMs > 0
          ? Math.trunc(parsed.lastVerifiedAtMs)
          : undefined;
      const expiresAtMs =
        typeof parsed.expiresAtMs === "number" &&
        Number.isFinite(parsed.expiresAtMs) &&
        parsed.expiresAtMs > 0
          ? Math.trunc(parsed.expiresAtMs)
          : undefined;
      const revision = normalizeRevision(typeof parsed.revision === "string" ? parsed.revision : undefined);
      const changeNote =
        typeof parsed.changeNote === "string" && parsed.changeNote.trim()
          ? clipTextSafe(parsed.changeNote.trim(), MAX_CHANGE_NOTE_CHARS)
          : undefined;
      const history: MemoryRevisionEntry[] | undefined = Array.isArray(parsed.history)
        ? (parsed.history as unknown[])
            .filter((h): h is Partial<MemoryRevisionEntry> => Boolean(h && typeof h === "object"))
            .map(h => {
              if (typeof h.title !== "string" || typeof h.content !== "string") return null;
              const entryNote =
                typeof h.changeNote === "string" && h.changeNote.trim()
                  ? clipTextSafe(h.changeNote.trim(), MAX_CHANGE_NOTE_CHARS)
                  : undefined;
              return {
                revision: normalizeRevision(typeof h.revision === "string" ? h.revision : undefined),
                title: h.title,
                category: normalizeCategory(typeof h.category === "string" ? h.category : "general"),
                tags: Array.isArray(h.tags)
                  ? h.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
                  : [],
                content: h.content,
                updatedAtMs: typeof h.updatedAtMs === "number" && Number.isFinite(h.updatedAtMs) ? h.updatedAtMs : 0,
                originNode: typeof h.originNode === "string" ? h.originNode : this.nodeName,
                ...(entryNote ? { changeNote: entryNote } : {})
              } satisfies MemoryRevisionEntry;
            })
            .filter((h): h is MemoryRevisionEntry => h !== null)
            .slice(0, this.maxRevisions)
        : undefined;
      return {
        version: 1,
        memoryId: validId,
        title: parsed.title,
        category: normalizeCategory(typeof parsed.category === "string" ? parsed.category : "general"),
        tags: Array.isArray(parsed.tags)
          ? parsed.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          : [],
        content: parsed.content,
        createdAtMs: typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : 0,
        updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
        originNode: typeof parsed.originNode === "string" ? parsed.originNode : this.nodeName,
        revision,
        ...(changeNote ? { changeNote } : {}),
        ...(history && history.length > 0 ? { history } : {}),
        ...(accountEmail ? { accountEmail } : {}),
        ...(chatPlatform ? { chatPlatform } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(lastVerifiedAtMs !== undefined ? { lastVerifiedAtMs } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {})
      };
    } catch {
      return null;
    }
  }

  private async readMemoryRecord(
    memoryId: string
  ): Promise<{
    record: MemoryRecord;
    sha256: string;
    preparedSearch: PreparedSearchDocument;
  } | null> {
    const cached = this.recordCache.get(memoryId);
    if (cached) {
      return {
        record: cached.record,
        sha256: cached.sha256,
        preparedSearch: cached.preparedSearch
      };
    }
    const filePath = this.memoryFilePath(memoryId);
    let stat: import("node:fs").Stats;
    try {
      stat = await fs.lstat(filePath);
    } catch {
      return null;
    }
    const raw = await this.tryReadBounded(filePath, this.maxFileBytes);
    if (!raw) return null;
    const record = this.parseMemoryJson(raw, memoryId);
    if (!record) return null;
    const sha = sha256Utf8(raw);
    const entry = this.setCachedRecord(record, sha, stat.mtimeMs, stat.size);
    return {
      record: entry.record,
      sha256: entry.sha256,
      preparedSearch: entry.preparedSearch
    };
  }

  status(): MemorySyncStatus {
    const activeCount = Object.values(this.manifest.entries).filter(e => !e.deleted).length;
    return {
      nodeName: this.nodeName,
      memoriesDir: this.memoriesDir,
      totalMemories: activeCount,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  async searchMemories(params?: MemorySearchParams): Promise<MemorySearchResult> {
    await this.reconcileLocalDisk();
    const queryText = params?.query?.trim() || "";
    const categoryFilter = params?.category ? normalizeCategory(params.category) : "";
    const tagFilter = params?.tag?.trim().toLowerCase() || "";
    const accountEmailFilter =
      normalizeOptionalEmail(params?.accountEmail) || params?.accountEmail?.trim().toLowerCase() || "";
    const limit = clampInt(params?.limit, 20, 1, 50);
    const includeContent = Boolean(params?.includeContent);

    const manifestEntries = Object.values(this.manifest.entries)
      .filter(e => !e.deleted)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    type LoadedEntry = {
      record: MemoryRecord;
      sha256: string;
      preparedSearch: PreparedSearchDocument;
    };
    const allRecords: LoadedEntry[] = [];
    for (const entry of manifestEntries) {
      const loaded = await this.readMemoryRecord(entry.memoryId);
      if (loaded) allRecords.push(loaded);
    }
    allRecords.sort((a, b) => b.record.updatedAtMs - a.record.updatedAtMs);

    const preFiltered: LoadedEntry[] = [];
    for (const loaded of allRecords) {
      if (categoryFilter && loaded.record.category !== categoryFilter) continue;
      if (tagFilter && !loaded.record.tags.some(t => t.toLowerCase() === tagFilter)) continue;
      if (
        accountEmailFilter &&
        (loaded.record.accountEmail || "").toLowerCase() !== accountEmailFilter
      ) {
        continue;
      }
      preFiltered.push(loaded);
    }

    let scored: Array<{ loaded: LoadedEntry; match: MemoryQueryMatch | null }>;
    if (queryText) {
      const searchHits = searchWeightedDocuments(
        preFiltered.map(loaded => ({
          item: loaded,
          fallbackText: loaded.record.content || loaded.record.title,
          prepared: loaded.preparedSearch
        })),
        queryText
      );
      scored = searchHits
        .sort((a, b) => {
          const diff = b.score - a.score;
          if (diff !== 0) return diff;
          return b.item.record.updatedAtMs - a.item.record.updatedAtMs;
        })
        .map(h => ({
          loaded: h.item,
          match: { score: h.score, matchedFields: h.matchedFields, snippet: h.snippet }
        }));
    } else {
      scored = preFiltered.map(loaded => ({ loaded, match: null }));
    }

    const nowMs = this.now();
    let remainingContentChars = MAX_SEARCH_CONTENT_TOTAL_CHARS;
    const memories: MemoryListItem[] = scored.slice(0, limit).map(({ loaded, match }) => {
      const rec = loaded.record;
      const item: MemoryListItem = {
        memoryId: rec.memoryId,
        title: rec.title,
        category: rec.category,
        tags: [...rec.tags],
        revision: normalizeRevision(rec.revision),
        historyCount: rec.history?.length ?? 0,
        preview: clipTextSafe(rec.content.replace(/\s+/g, " ").trim(), 160),
        updatedAtMs: rec.updatedAtMs,
        originNode: rec.originNode,
        ...(rec.accountEmail ? { accountEmail: rec.accountEmail } : {}),
        ...(rec.chatPlatform ? { chatPlatform: rec.chatPlatform } : {}),
        ...(rec.sourceSessionId ? { sourceSessionId: rec.sourceSessionId } : {}),
        ...(rec.lastVerifiedAtMs !== undefined ? { lastVerifiedAtMs: rec.lastVerifiedAtMs } : {}),
        ...(rec.expiresAtMs !== undefined ? { expiresAtMs: rec.expiresAtMs } : {}),
        ...(rec.expiresAtMs !== undefined && rec.expiresAtMs <= nowMs ? { expired: true } : {})
      };
      if (includeContent) {
        item.sha256 = loaded.sha256;
        if (rec.content.length <= remainingContentChars) {
          item.content = rec.content;
          remainingContentChars -= rec.content.length;
        } else if (remainingContentChars >= 4) {
          item.content = clipTextSafe(rec.content, remainingContentChars);
          item.contentTruncated = true;
          remainingContentChars = 0;
        } else {
          item.contentTruncated = true;
        }
      }
      if (match) {
        item.matchScore = match.score;
        item.matchSnippet = match.snippet;
        item.matchedFields = match.matchedFields;
      }
      return item;
    });

    const result: MemorySearchResult = {
      nodeName: this.nodeName,
      total: scored.length,
      memories
    };
    if (queryText) result.query = queryText;
    return result;
  }

  private formatGetResult(
    record: MemoryRecord,
    sha256: string,
    params: MemoryGetParams
  ): MemoryGetResult {
    const rev = normalizeRevision(record.revision);
    const history = record.history ?? [];
    const historyCount = history.length;
    const includeHistory = Boolean(params.includeHistory);
    let memoryView: MemoryRecord;
    if (includeHistory) {
      memoryView = {
        ...record,
        tags: [...record.tags],
        revision: rev,
        ...(historyCount > 0
          ? { history: history.map(h => ({ ...h, tags: [...h.tags] })) }
          : {})
      };
    } else {
      const { history: _omitted, ...rest } = record;
      memoryView = { ...rest, tags: [...record.tags], revision: rev };
    }
    const result: MemoryGetResult = {
      found: true,
      memory: memoryView,
      sha256,
      historyCount
    };
    if (params.revision !== undefined) {
      const targetRev = parseRevision(params.revision);
      if (!targetRev) {
        result.requestedRevision = null;
      } else if (targetRev === rev) {
        result.requestedRevision = {
          revision: rev,
          title: record.title,
          category: record.category,
          tags: [...record.tags],
          content: record.content,
          updatedAtMs: record.updatedAtMs,
          originNode: record.originNode,
          ...(record.changeNote ? { changeNote: record.changeNote } : {})
        };
      } else {
        const matched = history.find(h => normalizeRevision(h.revision) === targetRev);
        result.requestedRevision = matched ? { ...matched, tags: [...matched.tags] } : null;
      }
    }
    return result;
  }

  async getMemory(params: MemoryGetParams): Promise<MemoryGetResult> {
    const validId = validateMemoryId(params.memoryId);
    return this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const existingManifest = Object.hasOwn(this.manifest.entries, validId)
        ? this.manifest.entries[validId]
        : undefined;
      if (existingManifest?.deleted) {
        this.recordCache.delete(validId);
        return { found: false, memory: null };
      }

      const filePath = this.memoryFilePath(validId);
      let stat: import("node:fs").Stats;
      try {
        stat = await fs.lstat(filePath);
      } catch {
        this.recordCache.delete(validId);
        return { found: false, memory: null };
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > this.maxFileBytes) {
        this.recordCache.delete(validId);
        return { found: false, memory: null };
      }

      const cached = this.recordCache.get(validId);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return this.formatGetResult(cached.record, cached.sha256, params);
      }

      const raw = await this.tryReadBounded(filePath, this.maxFileBytes);
      if (!raw) {
        this.recordCache.delete(validId);
        return { found: false, memory: null };
      }
      const record = this.parseMemoryJson(raw, validId);
      if (!record) {
        this.recordCache.delete(validId);
        return { found: false, memory: null };
      }
      const sha = sha256Utf8(raw);
      const entry = this.setCachedRecord(record, sha, stat.mtimeMs, stat.size);
      if (!existingManifest || existingManifest.sha256 !== sha) {
        this.manifest.entries[validId] = {
          memoryId: validId,
          sha256: sha,
          bytes: Buffer.byteLength(raw, "utf8"),
          updatedAtMs: record.updatedAtMs,
          originNode: record.originNode
        };
        await this.saveManifestLocked();
      }
      return this.formatGetResult(entry.record, entry.sha256, params);
    });
  }

  async saveMemory(params: MemorySaveParams): Promise<MemorySaveResult> {
    const truncatedFields: string[] = [];
    const rawTitle = (params.title || "").trim();
    if (!rawTitle) {
      throw new Error("title is required to save a memory.");
    }
    const rawContent = (params.content || "").trim();
    if (!rawContent) {
      throw new Error("content is required to save a memory.");
    }

    const title =
      rawTitle.length > this.maxTitleChars
        ? (truncatedFields.push("title"), clipTextSafe(rawTitle, this.maxTitleChars))
        : rawTitle;
    const content =
      rawContent.length > this.maxContentChars
        ? (truncatedFields.push("content"), clipTextSafe(rawContent, this.maxContentChars))
        : rawContent;
    const category = normalizeCategory(params.category);
    const cleanTags = Array.from(
      new Set(
        (params.tags || [])
          .map(t => t.trim().toLowerCase())
          .filter(Boolean)
          .map(t => t.slice(0, 48))
      )
    );
    if (cleanTags.length > this.maxTags) {
      truncatedFields.push("tags");
      cleanTags.length = this.maxTags;
    }

    const saved = await this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const memoryId = params.memoryId
        ? validateMemoryId(params.memoryId)
        : generateMemoryId(title, category);

      const existingEntry = Object.hasOwn(this.manifest.entries, memoryId)
        ? this.manifest.entries[memoryId]
        : undefined;
      const existing =
        existingEntry && !existingEntry.deleted ? await this.readMemoryRecord(memoryId) : null;

      if (params.expectedSha256) {
        const expected = params.expectedSha256.trim().toLowerCase();
        if (!SHA256_HEX_RE.test(expected)) {
          throw new Error("expectedSha256 must be a 64-character lowercase hex SHA-256 string.");
        }
        if (!existing || existing.sha256 !== expected) {
          throw new Error(
            `SHA-256 mismatch for memory "${memoryId}": expected ${expected}, actual ${existing?.sha256 || "missing"}. Re-read with get_memory before overwriting.`
          );
        }
      }

      if (!existing) {
        const activeCount = Object.values(this.manifest.entries).filter(e => !e.deleted).length;
        if (activeCount >= this.maxMemories) {
          throw new Error(
            `Memory limit reached (${this.maxMemories}). Delete obsolete memories before adding new ones.`
          );
        }
      }

      let similarMemories: Array<{ memoryId: string; title: string; score: number }> | undefined;
      if (!existing && !params.memoryId) {
        const candidates: Array<{
          item: MemoryRecord;
          fallbackText: string;
          prepared: PreparedSearchDocument;
        }> = [];
        for (const entry of Object.values(this.manifest.entries)) {
          if (entry.deleted || entry.memoryId === memoryId) continue;
          const loaded = await this.readMemoryRecord(entry.memoryId);
          if (loaded) {
            candidates.push({
              item: loaded.record,
              fallbackText: loaded.record.title,
              prepared: loaded.preparedSearch
            });
          }
        }
        if (candidates.length > 0) {
          const hits = searchWeightedDocuments(candidates, title)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3);
          if (hits.length > 0) {
            similarMemories = hits.map(h => ({
              memoryId: h.item.memoryId,
              title: h.item.title,
              score: h.score
            }));
          }
        }
      }

      const nowMs = Math.max(this.now(), (existingEntry?.updatedAtMs ?? 0) + 1);
      const accountEmail =
        normalizeOptionalEmail(params.accountEmail) ?? existing?.record.accountEmail;
      const chatPlatform =
        params.chatPlatform !== undefined
          ? clipTextSafe(params.chatPlatform.trim().toLowerCase(), 64, "chatPlatform", truncatedFields) ||
            undefined
          : existing?.record.chatPlatform;
      const sourceSessionId =
        params.sourceSessionId !== undefined
          ? clipTextSafe(params.sourceSessionId.trim(), 96, "sourceSessionId", truncatedFields) ||
            undefined
          : existing?.record.sourceSessionId;
      const lastVerifiedAtMs =
        typeof params.lastVerifiedAtMs === "number" &&
        Number.isFinite(params.lastVerifiedAtMs) &&
        params.lastVerifiedAtMs > 0
          ? Math.trunc(params.lastVerifiedAtMs)
          : existing?.record.lastVerifiedAtMs;
      const expiresAtMs =
        typeof params.expiresAtMs === "number" &&
        Number.isFinite(params.expiresAtMs) &&
        params.expiresAtMs > 0
          ? Math.trunc(params.expiresAtMs)
          : existing?.record.expiresAtMs;

      const nextTags = params.tags !== undefined ? cleanTags : existing?.record.tags || [];
      const rawChangeNote =
        typeof params.changeNote === "string" && params.changeNote.trim()
          ? clipTextSafe(params.changeNote.trim(), MAX_CHANGE_NOTE_CHARS, "changeNote", truncatedFields)
          : undefined;

      let revision = "1.0";
      let previousRevision: string | undefined;
      let history: MemoryRevisionEntry[] = [];
      let contentChanged = !existing;

      if (existing) {
        const prev = existing.record;
        const prevRev = normalizeRevision(prev.revision);
        contentChanged =
          prev.title !== title ||
          prev.category !== category ||
          prev.content !== content ||
          !sameTagSet(prev.tags, nextTags);
        if (contentChanged) {
          previousRevision = prevRev;
          const bumpMode: MemoryVersionBump =
            params.bump === "major" || params.bump === "minor"
              ? params.bump
              : detectMemoryBump(
                  { title: prev.title, category: prev.category, content: prev.content },
                  { title, category, content }
                );
          revision = bumpRevision(prevRev, bumpMode);
          if (this.maxRevisions > 0) {
            const snapshot: MemoryRevisionEntry = {
              revision: prevRev,
              title: prev.title,
              category: prev.category,
              tags: [...prev.tags],
              content: prev.content,
              updatedAtMs: prev.updatedAtMs,
              originNode: prev.originNode,
              ...(prev.changeNote ? { changeNote: prev.changeNote } : {})
            };
            history = [snapshot, ...(prev.history ?? [])].slice(0, this.maxRevisions);
          }
        } else {
          revision = prevRev;
          history = [...(prev.history ?? [])].slice(0, this.maxRevisions);
        }
      }

      const nextChangeNote = contentChanged
        ? rawChangeNote
        : (rawChangeNote ?? existing?.record.changeNote);

      const buildRecord = (hist: MemoryRevisionEntry[]): MemoryRecord => ({
        version: 1,
        memoryId,
        title,
        category,
        tags: nextTags,
        content,
        createdAtMs: existing?.record.createdAtMs || nowMs,
        updatedAtMs: nowMs,
        originNode: this.nodeName,
        revision,
        ...(nextChangeNote ? { changeNote: nextChangeNote } : {}),
        ...(hist.length > 0 ? { history: hist } : {}),
        ...(accountEmail ? { accountEmail } : {}),
        ...(chatPlatform ? { chatPlatform } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(lastVerifiedAtMs !== undefined ? { lastVerifiedAtMs } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {})
      });

      let record = buildRecord(history);
      let serialized = JSON.stringify(record, null, 2);
      let bytes = Buffer.byteLength(serialized, "utf8");
      let historyTrimmed = false;
      while (bytes > this.maxFileBytes && history.length > 0) {
        history = history.slice(0, -1);
        historyTrimmed = true;
        record = buildRecord(history);
        serialized = JSON.stringify(record, null, 2);
        bytes = Buffer.byteLength(serialized, "utf8");
      }
      if (historyTrimmed) {
        truncatedFields.push("history");
      }
      if (bytes > this.maxFileBytes) {
        throw new Error(`Memory record exceeds maxFileBytes (${this.maxFileBytes}).`);
      }

      const filePath = this.memoryFilePath(memoryId);
      await assertNoSymlinkInside(filePath, this.memoriesDir);
      await atomicWriteUtf8(filePath, serialized);
      const sha = sha256Utf8(serialized);
      const writtenStat = await fs.lstat(filePath).catch(() => null);
      this.setCachedRecord(
        record,
        sha,
        writtenStat?.mtimeMs ?? nowMs,
        writtenStat?.size ?? bytes
      );

      this.manifest.entries[memoryId] = {
        memoryId,
        sha256: sha,
        bytes,
        updatedAtMs: nowMs,
        originNode: this.nodeName
      };
      await this.saveManifestLocked();

      return {
        created: !existing,
        memoryId,
        title,
        category,
        revision,
        ...(previousRevision ? { previousRevision } : {}),
        historyCount: history.length,
        updatedAtMs: nowMs,
        sha256: sha,
        ...(similarMemories ? { similarMemories } : {})
      };
    });

    const syncedPeers = await this.notifyPeers();
    return {
      ok: true,
      ...saved,
      truncatedFields,
      syncedPeers
    };
  }

  async deleteMemory(params: MemoryDeleteParams): Promise<MemoryDeleteResult> {
    const validId = validateMemoryId(params.memoryId);
    const deleted = await this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      const existing = Object.hasOwn(this.manifest.entries, validId)
        ? this.manifest.entries[validId]
        : undefined;
      if (!existing || existing.deleted) {
        return false;
      }

      const filePath = this.memoryFilePath(validId);
      await assertNoSymlinkInside(filePath, this.memoriesDir);
      await safeUnlink(filePath);
      this.recordCache.delete(validId);
      this.manifest.entries[validId] = {
        memoryId: validId,
        sha256: "",
        bytes: 0,
        updatedAtMs: Math.max(this.now(), (existing.updatedAtMs ?? 0) + 1),
        originNode: this.nodeName,
        deleted: true
      };
      await this.saveManifestLocked();
      return true;
    });

    const syncedPeers = deleted ? await this.notifyPeers() : 0;
    return {
      ok: true,
      deleted,
      memoryId: validId,
      syncedPeers
    };
  }

  private syncPending = false;

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }
    const run = (async () => {
      let last = { peersReached: 0, applied: 0 };
      do {
        this.syncPending = false;
        last = await this.syncWithPeersInternal();
      } while (this.syncPending && !this.stopped);
      return last;
    })();
    this.syncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.syncInFlight === run) {
        this.syncInFlight = null;
      }
    }
  }

  private async syncWithPeersInternal(): Promise<{ peersReached: number; applied: number }> {
    const peers = await this.resolvePeers();
    if (!this.clusterKey || peers.length === 0) {
      this.lastSyncAt = new Date(this.now()).toISOString();
      this.lastSyncPeersReached = 0;
      this.lastSyncApplied = 0;
      this.lastSyncError = null;
      return { peersReached: 0, applied: 0 };
    }

    let peersReached = 0;
    let applied = 0;
    let lastErr: string | null = null;

    for (const peerBase of peers) {
      try {
        const res = await this.pullFromPeer(peerBase);
        if (res.reached) {
          peersReached += 1;
          applied += res.applied;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = lastErr;
    return { peersReached, applied };
  }

  async notifyPeers(): Promise<number> {
    if (!this.clusterKey) return 0;

    let reached = 0;
    const notifyWork = (async () => {
      let peers: string[];
      try {
        peers = await this.resolvePeers();
      } catch {
        return;
      }
      if (peers.length === 0) return;

      await Promise.all(
        peers.map(async peerBase => {
          if (this.inFlightNotifyPeers.has(peerBase)) return;
          this.inFlightNotifyPeers.add(peerBase);
          try {
            const targetPath = "/peer/memories/notify";
            const url = new URL(targetPath, peerBase);
            const { headers, reqNonce } = createPeerRequestAuth(
              this.clusterId,
              this.clusterKey,
              "POST",
              peerBase,
              targetPath
            );
            const res = await httpRequestBuffer(url.toString(), "POST", 64 * 1024, 2_500, headers);
            if (res && res.status >= 200 && res.status < 300) {
              const providedSig = String(res.headers["x-nomsod-res-sig"] || "");
              const sigOk = verifyPeerResponseSig(
                this.clusterId,
                this.clusterKey,
                reqNonce,
                res.status,
                res.body,
                providedSig
              );
              if (sigOk) {
                reached += 1;
              }
            }
          } catch {
            // Best-effort push; periodic sync will reconcile
          } finally {
            this.inFlightNotifyPeers.delete(peerBase);
          }
        })
      );
    })();

    if (this.notifyWaitMs <= 0) {
      void notifyWork;
      return 0;
    }

    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        notifyWork,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, this.notifyWaitMs);
          timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return reached;
  }

  private async pullFromPeer(peerBase: string): Promise<{ reached: boolean; applied: number }> {
    const manifestPath = "/peer/memories/manifest";
    const manifestUrl = new URL(manifestPath, peerBase);
    const { headers: reqHeaders, reqNonce } = createPeerRequestAuth(
      this.clusterId,
      this.clusterKey,
      "GET",
      peerBase,
      manifestPath
    );
    const manifestRes = await httpRequestBuffer(
      manifestUrl.toString(),
      "GET",
      MAX_MANIFEST_BYTES,
      10_000,
      reqHeaders
    );

    if (!manifestRes || manifestRes.status !== 200) {
      return { reached: false, applied: 0 };
    }
    const providedSig = String(manifestRes.headers["x-nomsod-res-sig"] || "");
    const sigOk = verifyPeerResponseSig(
      this.clusterId,
      this.clusterKey,
      reqNonce,
      manifestRes.status,
      manifestRes.body,
      providedSig
    );
    if (!sigOk) {
      throw new Error(`Invalid peer manifest signature from ${peerBase}`);
    }

    const remoteText = decodeStrictUtf8Buffer(manifestRes.body);
    const remoteManifest = JSON.parse(remoteText) as Partial<MemoryManifest>;
    if (!remoteManifest || remoteManifest.version !== 1 || !remoteManifest.entries) {
      return { reached: true, applied: 0 };
    }

    const remoteEntries = Object.entries(remoteManifest.entries).slice(
      0,
      MAX_REMOTE_MANIFEST_ENTRIES
    );

    const toFetch: Array<{ id: string; entry: MemoryManifestEntry }> = [];
    const toDelete: Array<{ id: string; entry: MemoryManifestEntry }> = [];

    await this.mutex.runExclusive(async () => {
      await this.initializeLocked();
      for (const [rawId, entry] of remoteEntries) {
        if (!entry || typeof entry !== "object") continue;
        let validId: string;
        try {
          validId = validateMemoryId(rawId);
        } catch {
          continue;
        }
        if (!isValidRemoteTimestamp(entry.updatedAtMs, this.now())) continue;
        const local = Object.hasOwn(this.manifest.entries, validId)
          ? this.manifest.entries[validId]
          : undefined;
        if (!isRemoteManifestEntryNewer(local, entry)) continue;
        if (entry.deleted) {
          if ((!local || local.deleted) && entry.updatedAtMs < this.now() - this.tombstoneRetentionMs) {
            continue;
          }
          toDelete.push({ id: validId, entry });
        } else if (toFetch.length < MAX_SYNC_BATCH_FILES) {
          toFetch.push({ id: validId, entry });
        }
      }
    });

    let applied = 0;
    let totalFetchedBytes = 0;
    const fetchedPayloads: Array<{ id: string; entry: MemoryManifestEntry; raw: string; sha: string }> = [];

    const BATCH_SIZE = 25;
    let batchSupported = toFetch.length > 1;
    const remainingForSingle: Array<{ id: string; entry: MemoryManifestEntry }> = [];

    if (batchSupported) {
      for (let i = 0; i < toFetch.length && totalFetchedBytes < MAX_SYNC_BUFFER_BYTES; i += BATCH_SIZE) {
        if (this.stopped) break;
        const chunk = toFetch.slice(i, i + BATCH_SIZE);
        const idsParam = chunk.map(c => c.id).join(",");
        const batchTarget = `/peer/memories/batch?ids=${encodeURIComponent(idsParam)}`;
        const batchUrl = new URL(batchTarget, peerBase);
        const { headers: batchHeaders, reqNonce: batchNonce } = createPeerRequestAuth(
          this.clusterId,
          this.clusterKey,
          "GET",
          peerBase,
          batchTarget
        );
        const batchRes = await httpRequestBuffer(
          batchUrl.toString(),
          "GET",
          MAX_SYNC_BUFFER_BYTES,
          12_000,
          batchHeaders
        );
        if (!batchRes || batchRes.status === 404) {
          batchSupported = false;
          remainingForSingle.push(...toFetch.slice(i));
          break;
        }
        if (batchRes.status !== 200) {
          remainingForSingle.push(...chunk);
          continue;
        }
        const batchSig = verifyPeerResponseSig(
          this.clusterId,
          this.clusterKey,
          batchNonce,
          batchRes.status,
          batchRes.body,
          String(batchRes.headers["x-nomsod-res-sig"] || "")
        );
        if (!batchSig) {
          remainingForSingle.push(...chunk);
          continue;
        }
        try {
          const parsedBatch = JSON.parse(decodeStrictUtf8Buffer(batchRes.body)) as {
            items?: Record<string, string>;
          };
          const itemsMap = parsedBatch?.items && typeof parsedBatch.items === "object" ? parsedBatch.items : {};
          for (const item of chunk) {
            const raw = Object.hasOwn(itemsMap, item.id) ? itemsMap[item.id] : undefined;
            if (typeof raw !== "string") continue;
            const rawBytes = Buffer.byteLength(raw, "utf8");
            if (rawBytes > this.maxFileBytes) {
              this.log("warn", `memory batch sync "${item.id}" from ${peerBase} skipped: ${rawBytes} bytes exceeds maxFileBytes (${this.maxFileBytes}).`);
              continue;
            }
            if (totalFetchedBytes + rawBytes > MAX_SYNC_BUFFER_BYTES) continue;
            const sha = sha256Utf8(raw);
            if (!SHA256_HEX_RE.test(item.entry.sha256) || sha !== item.entry.sha256) continue;
            if (!this.parseMemoryJson(raw, item.id)) continue;
            totalFetchedBytes += rawBytes;
            fetchedPayloads.push({ id: item.id, entry: item.entry, raw, sha });
          }
        } catch {
          remainingForSingle.push(...chunk);
        }
      }
    } else {
      remainingForSingle.push(...toFetch);
    }

    for (const item of remainingForSingle) {
      if (this.stopped || totalFetchedBytes >= MAX_SYNC_BUFFER_BYTES) break;
      try {
        const itemTarget = `/peer/memories/item?id=${encodeURIComponent(item.id)}`;
        const itemUrl = new URL(itemTarget, peerBase);
        const { headers: itemHeaders, reqNonce: itemNonce } = createPeerRequestAuth(
          this.clusterId,
          this.clusterKey,
          "GET",
          peerBase,
          itemTarget
        );
        const itemRes = await httpRequestBuffer(
          itemUrl.toString(),
          "GET",
          this.maxFileBytes,
          10_000,
          itemHeaders
        );
        if (!itemRes || itemRes.status !== 200) {
          continue;
        }
        const itemSig = verifyPeerResponseSig(
          this.clusterId,
          this.clusterKey,
          itemNonce,
          itemRes.status,
          itemRes.body,
          String(itemRes.headers["x-nomsod-res-sig"] || "")
        );
        if (!itemSig) continue;

        const raw = decodeStrictUtf8Buffer(itemRes.body);
        const sha = sha256Utf8(raw);
        if (!SHA256_HEX_RE.test(item.entry.sha256) || sha !== item.entry.sha256) continue;
        if (!this.parseMemoryJson(raw, item.id)) continue;

        totalFetchedBytes += itemRes.body.length;
        fetchedPayloads.push({ id: item.id, entry: item.entry, raw, sha });
      } catch (err) {
        this.log(
          "warn",
          `memory sync fetch "${item.id}" from ${peerBase} skipped: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
    }

    if (fetchedPayloads.length > 0 || toDelete.length > 0) {
      await this.mutex.runExclusive(async () => {
        let dirty = false;
        let activeCount = Object.values(this.manifest.entries).filter(e => !e.deleted).length;
        let tombstoneCount = Object.values(this.manifest.entries).filter(e => Boolean(e.deleted)).length;
        const maxTombstones = Math.max(this.maxMemories * 2, 500);
        try {
          // Apply deletions first so activeCount frees capacity before additions.
          for (const d of toDelete) {
            try {
              const local = Object.hasOwn(this.manifest.entries, d.id)
                ? this.manifest.entries[d.id]
                : undefined;
              if (!isRemoteManifestEntryNewer(local, d.entry)) continue;
              if ((!local || local.deleted) && d.entry.updatedAtMs < this.now() - this.tombstoneRetentionMs) {
                continue;
              }
              const isNewTombstone = !local || !local.deleted;
              if (isNewTombstone && !local && tombstoneCount >= maxTombstones) continue;
              const targetPath = this.memoryFilePath(d.id);
              await assertNoSymlinkInside(targetPath, this.memoriesDir);
              await safeUnlink(targetPath);
              this.recordCache.delete(d.id);
              if (local && !local.deleted) {
                activeCount = Math.max(0, activeCount - 1);
              }
              if (isNewTombstone) {
                tombstoneCount += 1;
              }
              this.manifest.entries[d.id] = {
                memoryId: d.id,
                sha256: "",
                bytes: 0,
                updatedAtMs: d.entry.updatedAtMs,
                originNode: d.entry.originNode,
                deleted: true
              };
              applied += 1;
              dirty = true;
            } catch (err) {
              this.log(
                "warn",
                `memory sync delete "${d.id}" from ${peerBase} skipped: ${err instanceof Error ? err.message : String(err)}`
              );
              continue;
            }
          }
          for (const p of fetchedPayloads) {
            try {
              const local = Object.hasOwn(this.manifest.entries, p.id)
                ? this.manifest.entries[p.id]
                : undefined;
              if (!isRemoteManifestEntryNewer(local, p.entry)) continue;
              const isNewActive = !local || Boolean(local.deleted);
              if (isNewActive && activeCount >= this.maxMemories) {
                this.log("warn", `Skipping synced memory "${p.id}": active limit (${this.maxMemories}) reached.`);
                continue;
              }
              const targetPath = this.memoryFilePath(p.id);
              await assertNoSymlinkInside(targetPath, this.memoriesDir);
              let finalRaw = p.raw;
              let finalSha = p.sha;
              let finalUpdatedAtMs = p.entry.updatedAtMs;
              let finalOriginNode = p.entry.originNode;
              let parsedRec = this.parseMemoryJson(p.raw, p.id);
              if (parsedRec && local && !local.deleted && local.sha256 !== p.sha && this.maxRevisions > 0) {
                const existingLocal = await this.readMemoryRecord(p.id).catch(() => null);
                if (existingLocal) {
                  const merged = mergeMemoryRevisionHistory(
                    parsedRec,
                    existingLocal.record,
                    this.maxRevisions
                  );
                  if (merged.changed) {
                    const mergedAtMs = Math.max(this.now(), p.entry.updatedAtMs + 1);
                    let hist = merged.history;
                    let candidate: MemoryRecord = {
                      ...parsedRec,
                      updatedAtMs: mergedAtMs,
                      originNode: this.nodeName,
                      ...(hist.length > 0 ? { history: hist } : {})
                    };
                    let serialized = JSON.stringify(candidate, null, 2);
                    while (
                      Buffer.byteLength(serialized, "utf8") > this.maxFileBytes &&
                      hist.length > 0
                    ) {
                      hist = hist.slice(0, -1);
                      candidate = {
                        ...parsedRec,
                        updatedAtMs: mergedAtMs,
                        originNode: this.nodeName
                      };
                      if (hist.length > 0) {
                        candidate.history = hist;
                      } else {
                        delete candidate.history;
                      }
                      serialized = JSON.stringify(candidate, null, 2);
                    }
                    const remoteHistKeys = new Set(
                      (parsedRec.history ?? []).map(revisionHistoryKey)
                    );
                    const survivingHasNewEntry = hist.some(
                      entry => !remoteHistKeys.has(revisionHistoryKey(entry))
                    );
                    if (
                      survivingHasNewEntry &&
                      Buffer.byteLength(serialized, "utf8") <= this.maxFileBytes
                    ) {
                      parsedRec = candidate;
                      finalRaw = serialized;
                      finalSha = sha256Utf8(serialized);
                      finalUpdatedAtMs = mergedAtMs;
                      finalOriginNode = this.nodeName;
                    }
                  }
                }
              }
              await atomicWriteUtf8(targetPath, finalRaw);
              const syncedStat = await fs.lstat(targetPath).catch(() => null);
              if (parsedRec) {
                this.setCachedRecord(
                  parsedRec,
                  finalSha,
                  syncedStat?.mtimeMs ?? finalUpdatedAtMs,
                  syncedStat?.size ?? Buffer.byteLength(finalRaw, "utf8")
                );
              } else {
                this.recordCache.delete(p.id);
              }
              this.manifest.entries[p.id] = {
                memoryId: p.id,
                sha256: finalSha,
                bytes: Buffer.byteLength(finalRaw, "utf8"),
                updatedAtMs: finalUpdatedAtMs,
                originNode: finalOriginNode
              };
              if (isNewActive) {
                activeCount += 1;
              }
              applied += 1;
              dirty = true;
            } catch (err) {
              this.log(
                "warn",
                `memory sync apply "${p.id}" from ${peerBase} skipped: ${err instanceof Error ? err.message : String(err)}`
              );
              continue;
            }
          }
        } finally {
          if (dirty) {
            await this.saveManifestLocked();
          }
        }
      });
    }

    return { reached: true, applied };
  }

  async servePeerHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<boolean> {
    if (!url.pathname.startsWith("/peer/memories/")) {
      return false;
    }
    if (!this.clusterKey) {
      sendJson(res, 503, { error: "cluster_sync_not_configured" });
      return true;
    }

    const method = (req.method || "GET").toUpperCase();
    const requestTarget = `${url.pathname}${url.search}`;
    const auth = verifyPeerAuthRequest(req, requestTarget, this.clusterId, this.clusterKey);
    if (!auth.ok) {
      sendJson(res, 403, { error: "unauthorized_peer" });
      return true;
    }

    if (method === "GET" && url.pathname === "/peer/memories/manifest") {
      await this.reconcileLocalDisk();
      const bodyBuf = Buffer.from(JSON.stringify(this.manifest), "utf8");
      const sig = signPeerResponse(this.clusterId, this.clusterKey, auth.reqNonce, 200, bodyBuf);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-res-sig": sig
      });
      res.end(bodyBuf);
      return true;
    }

    if (method === "GET" && url.pathname === "/peer/memories/item") {
      const rawId = url.searchParams.get("id") || "";
      let validId: string;
      try {
        validId = validateMemoryId(rawId);
      } catch {
        sendJson(res, 400, { error: "invalid_memory_id" });
        return true;
      }
      const filePath = this.memoryFilePath(validId);
      try {
        await assertNoSymlinkInside(filePath, this.memoriesDir);
      } catch {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      const raw = await this.tryReadBounded(filePath, this.maxFileBytes);
      if (!raw) {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      const bodyBuf = Buffer.from(raw, "utf8");
      const sig = signPeerResponse(this.clusterId, this.clusterKey, auth.reqNonce, 200, bodyBuf);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-res-sig": sig
      });
      res.end(bodyBuf);
      return true;
    }

    if (method === "GET" && url.pathname === "/peer/memories/batch") {
      const rawIds = (url.searchParams.get("ids") || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 25);
      const items = nullProtoRecord<string>();
      let totalBytes = 0;
      for (const rawId of rawIds) {
        let validId: string;
        try {
          validId = validateMemoryId(rawId);
        } catch {
          continue;
        }
        const filePath = this.memoryFilePath(validId);
        try {
          await assertNoSymlinkInside(filePath, this.memoriesDir);
        } catch {
          continue;
        }
        const raw = await this.tryReadBounded(filePath, this.maxFileBytes);
        if (!raw) continue;
        const rawBytes = Buffer.byteLength(raw, "utf8");
        if (totalBytes + rawBytes > MAX_SYNC_BUFFER_BYTES) break;
        items[validId] = raw;
        totalBytes += rawBytes;
      }
      const bodyBuf = Buffer.from(JSON.stringify({ items }), "utf8");
      const sig = signPeerResponse(this.clusterId, this.clusterKey, auth.reqNonce, 200, bodyBuf);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-res-sig": sig
      });
      res.end(bodyBuf);
      return true;
    }

    if (method === "POST" && url.pathname === "/peer/memories/notify") {
      const bodyBuf = Buffer.from(JSON.stringify({ ok: true }), "utf8");
      const sig = signPeerResponse(this.clusterId, this.clusterKey, auth.reqNonce, 200, bodyBuf);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-res-sig": sig
      });
      res.end(bodyBuf);
      if (!this.stopped) {
        void this.syncWithPeers().catch(err =>
          this.log("warn", `notify sync failed: ${err instanceof Error ? err.message : String(err)}`)
        );
      }
      return true;
    }

    sendJson(res, 404, { error: "not_found" });
    return true;
  }
}

import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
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
  normalizeOptionalEmail,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import {
  prepareSearchDocument,
  searchWeightedDocuments,
  type PreparedSearchDocument
} from "./search-index.js";
import {
  buildMemorySearchBuckets,
  bumpRevision,
  detectMemoryBump,
  generateMemoryId,
  mergeMemoryRevisionHistory,
  normalizeCategory,
  normalizeRevision,
  parseRevision,
  sameTagSet,
  validateMemoryId,
  type MemoryQueryMatch
} from "./memory-store-helpers.js";
import {
  notifyMemoryPeers,
  pullMemoriesFromPeer,
  serveMemoryPeerHttp,
  type MemoryPeerSyncContext
} from "./memory-store-peer-sync.js";

export {
  bumpRevision,
  detectMemoryBump,
  mergeMemoryRevisionHistory,
  normalizeRevision,
  parseRevision,
  validateMemoryId,
  type MemoryQueryMatch
};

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
const MAX_TOMBSTONES = 1_500;
const MAX_SEARCH_CONTENT_TOTAL_CHARS = 32_000;
const RECONCILE_CONCURRENCY = 16;
const MAX_CHANGE_NOTE_CHARS = 240;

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

  private getPeerSyncContext(): MemoryPeerSyncContext {
    return {
      memoriesDir: this.memoriesDir,
      nodeName: this.nodeName,
      clusterId: this.clusterId,
      clusterKey: this.clusterKey,
      maxFileBytes: this.maxFileBytes,
      maxMemories: this.maxMemories,
      maxRevisions: this.maxRevisions,
      tombstoneRetentionMs: this.tombstoneRetentionMs,
      notifyWaitMs: this.notifyWaitMs,
      mutex: this.mutex,
      inFlightNotifyPeers: this.inFlightNotifyPeers,
      now: this.now,
      log: this.log,
      resolvePeers: this.resolvePeers,
      isStopped: () => this.stopped,
      getManifest: () => this.manifest,
      initializeLocked: () => this.initializeLocked(),
      saveManifestLocked: () => this.saveManifestLocked(),
      reconcileLocalDisk: () => this.reconcileLocalDisk(),
      syncWithPeers: () => this.syncWithPeers(),
      memoryFilePath: memoryId => this.memoryFilePath(memoryId),
      tryReadBounded: (filePath, maxBytes) => this.tryReadBounded(filePath, maxBytes),
      parseMemoryJson: (raw, expectedId) => this.parseMemoryJson(raw, expectedId),
      readMemoryRecord: memoryId => this.readMemoryRecord(memoryId),
      setCachedRecord: (record, sha256, mtimeMs, size) =>
        this.setCachedRecord(record, sha256, mtimeMs, size),
      deleteCachedRecord: memoryId => {
        this.recordCache.delete(memoryId);
      }
    };
  }

  async notifyPeers(): Promise<number> {
    return notifyMemoryPeers(this.getPeerSyncContext());
  }

  private async pullFromPeer(peerBase: string): Promise<{ reached: boolean; applied: number }> {
    return pullMemoriesFromPeer(this.getPeerSyncContext(), peerBase);
  }

  async servePeerHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<boolean> {
    return serveMemoryPeerHttp(this.getPeerSyncContext(), req, res, url);
  }
}

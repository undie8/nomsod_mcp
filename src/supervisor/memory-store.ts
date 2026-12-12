import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import type {
  MemoryDeleteParams,
  MemoryDeleteResult,
  MemoryGetParams,
  MemoryGetResult,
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
import { createCoalescedSyncController, type CoalescedSyncController } from "./cluster-store-sync-core.js";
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
  sha256Utf8,
  stripPrivateTags
} from "./cluster-sync-utils.js";
import type { PreparedSearchDocument } from "./search-index.js";
import {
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
  MANIFEST_FILENAME,
  MAX_CHANGE_NOTE_CHARS,
  createCachedMemoryEntry,
  loadMemoryManifest,
  parseMemoryJson as parseMemoryJsonWithOpts,
  readMemoryRecordCached,
  reconcileMemoryDiskLocked,
  saveMemoryManifest,
  type MemoryDiskContext,
  type MemoryRecordCacheEntry
} from "./memory-store-disk.js";
import {
  findSimilarMemories,
  formatMemoryGetResult,
  searchLoadedMemories,
  type LoadedMemoryEntry
} from "./memory-store-query.js";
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
  private readonly recordCache = new Map<string, MemoryRecordCacheEntry>();

  private manifest: MemoryManifest;
  private initialized = false;
  private lastReconcileMs = 0;
  private initPromise: Promise<void> | null = null;
  private started = false;
  private stopped = false;
  private readonly syncController: CoalescedSyncController<{ peersReached: number; applied: number }>;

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
    this.syncController = createCoalescedSyncController({
      runOnce: () => this.syncWithPeersInternal(),
      emptyResult: () => ({ peersReached: 0, applied: 0 }),
      intervalMs: this.syncIntervalMs,
      initialDelayMs: 5_000,
      canRun: () => !this.stopped,
      onBackgroundError: err => {
        this.log("warn", `background sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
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

  private getDiskContext(): MemoryDiskContext {
    return {
      memoriesDir: this.memoriesDir,
      nodeName: this.nodeName,
      maxFileBytes: this.maxFileBytes,
      maxRevisions: this.maxRevisions,
      recordCache: this.recordCache,
      manifest: this.manifest,
      now: this.now,
      memoryFilePath: memoryId => this.memoryFilePath(memoryId),
      tryReadBounded: (absPath, maxBytes) => this.tryReadBounded(absPath, maxBytes)
    };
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
    const loaded = await loadMemoryManifest(this.manifestPath, this.memoriesDir, this.nodeName);
    if (loaded) {
      this.manifest = loaded;
    }
    await this.reconcileLocalDiskLocked();
    this.initialized = true;
  }

  start(): void {
    if (this.started) return;
    this.stopped = false;
    this.started = true;
    this.syncController.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    await this.syncController.stop();
    await this.mutex.runExclusive(async () => {});
  }

  private async saveManifestLocked(): Promise<void> {
    await saveMemoryManifest(
      this.manifest,
      this.manifestPath,
      this.memoriesDir,
      this.nodeName,
      this.now(),
      this.tombstoneRetentionMs
    );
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
  ): MemoryRecordCacheEntry {
    const entry = createCachedMemoryEntry(record, sha256, mtimeMs, size);
    this.recordCache.set(record.memoryId, entry);
    return entry;
  }

  private async reconcileLocalDiskLocked(): Promise<void> {
    const { changed, scanned } = await reconcileMemoryDiskLocked(this.getDiskContext());
    if (scanned) {
      this.lastReconcileMs = this.now();
    }
    if (changed) {
      await this.saveManifestLocked();
    }
  }

  private parseMemoryJson(raw: string, expectedId?: string): MemoryRecord | null {
    return parseMemoryJsonWithOpts(raw, {
      expectedId,
      nodeName: this.nodeName,
      maxRevisions: this.maxRevisions
    });
  }

  private async readMemoryRecord(memoryId: string): Promise<LoadedMemoryEntry | null> {
    return readMemoryRecordCached(this.getDiskContext(), memoryId);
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
    const manifestEntries = Object.values(this.manifest.entries)
      .filter(e => !e.deleted)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const allRecords: LoadedMemoryEntry[] = [];
    for (const entry of manifestEntries) {
      const loaded = await this.readMemoryRecord(entry.memoryId);
      if (loaded) allRecords.push(loaded);
    }

    return searchLoadedMemories(allRecords, params, {
      nodeName: this.nodeName,
      nowMs: this.now()
    });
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
        return formatMemoryGetResult(cached.record, cached.sha256, params);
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
      return formatMemoryGetResult(entry.record, entry.sha256, params);
    });
  }

  async saveMemory(params: MemorySaveParams): Promise<MemorySaveResult> {
    const truncatedFields: string[] = [];
    let privateBlocksStripped = 0;
    const strippedTitle = stripPrivateTags((params.title || "").trim());
    privateBlocksStripped += strippedTitle.strippedCount;
    const rawTitle = strippedTitle.text;
    if (!rawTitle) {
      throw new Error(
        strippedTitle.strippedCount > 0
          ? "title is empty after stripping <private> blocks."
          : "title is required to save a memory."
      );
    }
    const strippedContent = stripPrivateTags((params.content || "").trim());
    privateBlocksStripped += strippedContent.strippedCount;
    const rawContent = strippedContent.text;
    if (!rawContent) {
      throw new Error(
        strippedContent.strippedCount > 0
          ? "content is empty after stripping <private> blocks."
          : "content is required to save a memory."
      );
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
        similarMemories = findSimilarMemories(candidates, title, 3);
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
      const validObsTypes = new Set(["fact", "decision", "bugfix", "gotcha", "rule_candidate"]);
      const observationType =
        typeof params.observationType === "string" && validObsTypes.has(params.observationType)
          ? params.observationType
          : existing?.record.observationType;
      const needsReview =
        typeof params.needsReview === "boolean"
          ? params.needsReview
          : existing?.record.needsReview;

      const nextTags = params.tags !== undefined ? cleanTags : existing?.record.tags || [];
      const strippedChangeNote =
        typeof params.changeNote === "string" && params.changeNote.trim()
          ? stripPrivateTags(params.changeNote.trim())
          : null;
      if (strippedChangeNote) {
        privateBlocksStripped += strippedChangeNote.strippedCount;
      }
      const rawChangeNote =
        strippedChangeNote && strippedChangeNote.text
          ? clipTextSafe(strippedChangeNote.text, MAX_CHANGE_NOTE_CHARS, "changeNote", truncatedFields)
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
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(observationType ? { observationType } : {}),
        ...(needsReview ? { needsReview: true } : {})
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
      ...(privateBlocksStripped > 0 ? { privateBlocksStripped } : {}),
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

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    return this.syncController.runNow();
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

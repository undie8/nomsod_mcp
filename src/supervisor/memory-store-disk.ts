import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  MemoryManifest,
  MemoryManifestEntry,
  MemoryObservationType,
  MemoryRecord,
  MemoryRevisionEntry
} from "../shared/memory-types.js";
import {
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clipTextSafe,
  normalizeOptionalEmail,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import {
  prepareSearchDocument,
  type PreparedSearchDocument
} from "./search-index.js";
import {
  buildMemorySearchBuckets,
  normalizeCategory,
  normalizeRevision,
  validateMemoryId
} from "./memory-store-helpers.js";

export const MANIFEST_FILENAME = ".memories-manifest.json";
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_TOMBSTONES = 1_500;
export const RECONCILE_CONCURRENCY = 16;
export const MAX_CHANGE_NOTE_CHARS = 240;

export interface MemoryRecordCacheEntry {
  record: MemoryRecord;
  sha256: string;
  mtimeMs: number;
  size: number;
  preparedSearch: PreparedSearchDocument;
}

export interface MemoryDiskContext {
  memoriesDir: string;
  nodeName: string;
  maxFileBytes: number;
  maxRevisions: number;
  recordCache: Map<string, MemoryRecordCacheEntry>;
  manifest: MemoryManifest;
  now: () => number;
  memoryFilePath: (memoryId: string) => string;
  tryReadBounded: (absPath: string, maxBytes: number) => Promise<string | null>;
}

export function createCachedMemoryEntry(
  record: MemoryRecord,
  sha256: string,
  mtimeMs: number,
  size: number
): MemoryRecordCacheEntry {
  return {
    record,
    sha256,
    mtimeMs,
    size,
    preparedSearch: prepareSearchDocument(buildMemorySearchBuckets(record))
  };
}

export function parseMemoryJson(
  raw: string,
  opts: { expectedId?: string; nodeName: string; maxRevisions: number }
): MemoryRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<MemoryRecord>;
    if (!parsed || parsed.version !== 1) return null;
    if (typeof parsed.memoryId !== "string") return null;
    const validId = validateMemoryId(parsed.memoryId);
    if (opts.expectedId && validId !== opts.expectedId) return null;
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
    const validObsTypes = new Set(["fact", "decision", "bugfix", "gotcha", "rule_candidate"]);
    const observationType: MemoryObservationType | undefined =
      typeof parsed.observationType === "string" && validObsTypes.has(parsed.observationType)
        ? (parsed.observationType as MemoryObservationType)
        : undefined;
    const needsReview = parsed.needsReview === true ? true : undefined;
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
              originNode: typeof h.originNode === "string" ? h.originNode : opts.nodeName,
              ...(entryNote ? { changeNote: entryNote } : {})
            } satisfies MemoryRevisionEntry;
          })
          .filter((h): h is MemoryRevisionEntry => h !== null)
          .slice(0, opts.maxRevisions)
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
      originNode: typeof parsed.originNode === "string" ? parsed.originNode : opts.nodeName,
      revision,
      ...(changeNote ? { changeNote } : {}),
      ...(history && history.length > 0 ? { history } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      ...(chatPlatform ? { chatPlatform } : {}),
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(lastVerifiedAtMs !== undefined ? { lastVerifiedAtMs } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(observationType ? { observationType } : {}),
      ...(needsReview ? { needsReview } : {})
    };
  } catch {
    return null;
  }
}

export async function loadMemoryManifest(
  manifestPath: string,
  memoriesDir: string,
  nodeName: string
): Promise<MemoryManifest | null> {
  let raw: string | null = null;
  try {
    raw = await readBoundedUtf8File(manifestPath, memoriesDir, MAX_MANIFEST_BYTES);
  } catch {
    return null;
  }
  if (!raw) return null;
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
      return {
        version: 1,
        nodeName,
        updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
        entries: clean
      };
    }
  } catch {
    // Corrupt manifest will be rebuilt from disk on reconcile
  }
  return null;
}

export function pruneMemoryTombstones(
  manifest: MemoryManifest,
  nowMs: number,
  tombstoneRetentionMs: number
): void {
  const cutoff = nowMs - tombstoneRetentionMs;
  const tombstones: Array<[string, MemoryManifestEntry]> = [];
  for (const [id, entry] of Object.entries(manifest.entries)) {
    if (!entry.deleted) continue;
    if (entry.updatedAtMs < cutoff) {
      delete manifest.entries[id];
    } else {
      tombstones.push([id, entry]);
    }
  }
  if (tombstones.length > MAX_TOMBSTONES) {
    tombstones.sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
    const excess = tombstones.length - MAX_TOMBSTONES;
    for (let i = 0; i < excess; i++) {
      delete manifest.entries[tombstones[i][0]];
    }
  }
}

export async function saveMemoryManifest(
  manifest: MemoryManifest,
  manifestPath: string,
  memoriesDir: string,
  nodeName: string,
  nowMs: number,
  tombstoneRetentionMs: number
): Promise<void> {
  pruneMemoryTombstones(manifest, nowMs, tombstoneRetentionMs);
  manifest.nodeName = nodeName;
  manifest.updatedAtMs = nowMs;
  await assertNoSymlinkInside(manifestPath, memoriesDir);
  await atomicWriteUtf8(manifestPath, JSON.stringify(manifest, null, 2));
}

export async function readMemoryRecordCached(
  ctx: MemoryDiskContext,
  memoryId: string
): Promise<{
  record: MemoryRecord;
  sha256: string;
  preparedSearch: PreparedSearchDocument;
} | null> {
  const cached = ctx.recordCache.get(memoryId);
  if (cached) {
    return {
      record: cached.record,
      sha256: cached.sha256,
      preparedSearch: cached.preparedSearch
    };
  }
  const filePath = ctx.memoryFilePath(memoryId);
  let stat: import("node:fs").Stats;
  try {
    stat = await fs.lstat(filePath);
  } catch {
    return null;
  }
  const raw = await ctx.tryReadBounded(filePath, ctx.maxFileBytes);
  if (!raw) return null;
  const record = parseMemoryJson(raw, {
    expectedId: memoryId,
    nodeName: ctx.nodeName,
    maxRevisions: ctx.maxRevisions
  });
  if (!record) return null;
  const sha = sha256Utf8(raw);
  const entry = createCachedMemoryEntry(record, sha, stat.mtimeMs, stat.size);
  ctx.recordCache.set(record.memoryId, entry);
  return {
    record: entry.record,
    sha256: entry.sha256,
    preparedSearch: entry.preparedSearch
  };
}

export async function reconcileMemoryDiskLocked(
  ctx: MemoryDiskContext
): Promise<{ changed: boolean; scanned: boolean }> {
  await fs.mkdir(ctx.memoriesDir, { recursive: true });
  let dirents: import("node:fs").Dirent[] = [];
  try {
    dirents = await fs.readdir(ctx.memoriesDir, { withFileTypes: true });
  } catch {
    return { changed: false, scanned: false };
  }

  const candidates: Array<{ validId: string; fullPath: string }> = [];
  for (const d of dirents) {
    if (d.isSymbolicLink() || d.isDirectory()) continue;
    const file = d.name;
    if (!file.endsWith(".json") || file === MANIFEST_FILENAME) continue;
    const base = file.slice(0, -5);
    try {
      const validId = validateMemoryId(base);
      candidates.push({ validId, fullPath: path.join(ctx.memoriesDir, file) });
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
          if (stat.isSymbolicLink() || !stat.isFile() || stat.size > ctx.maxFileBytes) {
            return null;
          }
        } catch {
          return null;
        }
        const cached = ctx.recordCache.get(validId);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          return { validId, fullPath, stat, cached, raw: null as string | null, rec: null as MemoryRecord | null };
        }
        const raw = await ctx.tryReadBounded(fullPath, ctx.maxFileBytes);
        if (!raw) return null;
        const rec = parseMemoryJson(raw, {
          expectedId: validId,
          nodeName: ctx.nodeName,
          maxRevisions: ctx.maxRevisions
        });
        if (!rec) return null;
        return { validId, fullPath, stat, cached: null, raw, rec };
      })
    );

    for (const item of inspected) {
      if (!item) continue;
      const { validId, fullPath, stat } = item;
      const existing = Object.hasOwn(ctx.manifest.entries, validId)
        ? ctx.manifest.entries[validId]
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
            ctx.recordCache.delete(validId);
            continue;
          }
        }
        foundOnDisk.add(validId);
        if (!existing || existing.deleted || existing.sha256 !== item.cached.sha256) {
          ctx.manifest.entries[validId] = {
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
          ctx.recordCache.delete(validId);
          continue;
        }
      }
      foundOnDisk.add(validId);
      const sha = sha256Utf8(raw);
      const bytes = Buffer.byteLength(raw, "utf8");
      ctx.recordCache.set(rec.memoryId, createCachedMemoryEntry(rec, sha, stat.mtimeMs, stat.size));
      if (!existing || existing.deleted || existing.sha256 !== sha) {
        ctx.manifest.entries[validId] = {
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

  for (const [id, entry] of Object.entries(ctx.manifest.entries)) {
    if (!entry.deleted && !foundOnDisk.has(id)) {
      const missing = await fs.lstat(ctx.memoryFilePath(id)).then(
        () => false,
        (err: NodeJS.ErrnoException) => err?.code === "ENOENT"
      );
      if (!missing) {
        continue;
      }
      ctx.recordCache.delete(id);
      ctx.manifest.entries[id] = {
        memoryId: id,
        sha256: "",
        bytes: 0,
        updatedAtMs: Math.max(ctx.now(), (entry.updatedAtMs ?? 0) + 1),
        originNode: ctx.nodeName,
        deleted: true
      };
      changed = true;
    }
  }
  for (const cachedId of Array.from(ctx.recordCache.keys())) {
    if (!foundOnDisk.has(cachedId)) {
      ctx.recordCache.delete(cachedId);
    }
  }

  return { changed, scanned: true };
}

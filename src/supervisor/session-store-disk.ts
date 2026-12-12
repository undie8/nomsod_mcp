import { promises as fs } from "node:fs";
import path from "node:path";
import type { SessionManifest, SessionRecord } from "../shared/session-types.js";
import {
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clipTextSafe,
  decodeStrictUtf8Buffer,
  isConfirmedMissing,
  isWindowsReservedSegment,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import { SESSION_ID_RE, isValidSessionRecord } from "./session-store-helpers.js";

export interface SessionRecordCacheEntry {
  record: SessionRecord;
  sha256: string;
  mtimeMs: number;
  size: number;
}

export interface SessionDiskContext {
  nodeName: string;
  sessionsDir: string;
  manifestPath(): string;
  sessionFilePath(sessionId: string): string;
  maxFileBytes: number;
  maxManifestBytes: number;
  maxTombstones: number;
  retentionDays: number;
  maxClosedSessions: number;
  tombstoneRetentionDays: number;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
  manifest: SessionManifest;
  statusCache: Map<string, "active" | "done">;
  recordCache: Map<string, SessionRecordCacheEntry>;
  putRecordCache(sessionId: string, entry: SessionRecordCacheEntry): void;
  readSessionRecord(sessionId: string): Promise<SessionRecord | null>;
  setLastReconcileMs(ms: number): void;
}

export function pruneExcessSessionTombstonesLocked(ctx: SessionDiskContext): void {
  const tombstones = Object.values(ctx.manifest.entries).filter(e => e.deleted);
  if (tombstones.length <= ctx.maxTombstones) return;
  tombstones.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  const removeCount = tombstones.length - ctx.maxTombstones;
  for (let i = 0; i < removeCount; i++) {
    delete ctx.manifest.entries[tombstones[i].sessionId];
  }
}

export async function saveSessionManifestLocked(ctx: SessionDiskContext): Promise<void> {
  ctx.manifest.nodeName = ctx.nodeName;
  pruneExcessSessionTombstonesLocked(ctx);
  await assertNoSymlinkInside(ctx.manifestPath(), ctx.sessionsDir);
  let json = JSON.stringify(ctx.manifest, null, 2) + "\n";
  if (Buffer.byteLength(json, "utf8") > ctx.maxManifestBytes) {
    const tombstones = Object.values(ctx.manifest.entries)
      .filter(e => e.deleted)
      .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    for (const tombstone of tombstones) {
      delete ctx.manifest.entries[tombstone.sessionId];
      json = JSON.stringify(ctx.manifest, null, 2) + "\n";
      if (Buffer.byteLength(json, "utf8") <= ctx.maxManifestBytes) break;
    }
    if (Buffer.byteLength(json, "utf8") > ctx.maxManifestBytes) {
      json = JSON.stringify(ctx.manifest);
    }
  }
  await atomicWriteUtf8(ctx.manifestPath(), json);
}

export async function reconcileSessionDiskLocked(ctx: SessionDiskContext): Promise<boolean> {
  let entries;
  try {
    await assertNoSymlinkInside(ctx.sessionsDir, ctx.sessionsDir);
    entries = await fs.readdir(ctx.sessionsDir, { withFileTypes: true });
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
      const abs = path.join(ctx.sessionsDir, entry.name);
      const stat = await fs.lstat(abs);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > ctx.maxFileBytes) {
        ctx.recordCache.delete(sessionId);
        continue;
      }
      const existing = Object.hasOwn(ctx.manifest.entries, sessionId)
        ? ctx.manifest.entries[sessionId]
        : undefined;
      const cached = ctx.recordCache.get(sessionId);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        if (existing?.deleted) {
          const recordUpdatedAtMs =
            typeof cached.record.updatedAtMs === "number" && Number.isFinite(cached.record.updatedAtMs)
              ? cached.record.updatedAtMs
              : Math.round(stat.mtimeMs);
          if (recordUpdatedAtMs <= existing.updatedAtMs) {
            await safeUnlink(abs).catch(() => undefined);
            ctx.recordCache.delete(sessionId);
            ctx.statusCache.delete(sessionId);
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
      if (buf.length > ctx.maxFileBytes) {
        ctx.recordCache.delete(sessionId);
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
          ctx.recordCache.delete(sessionId);
          ctx.statusCache.delete(sessionId);
          continue;
        }
      }
      if (parsedRecord) {
        ctx.putRecordCache(sessionId, {
          record: parsedRecord,
          sha256: sha,
          mtimeMs: stat.mtimeMs,
          size: stat.size
        });
      } else {
        ctx.recordCache.delete(sessionId);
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
  const nowMs = ctx.now();

  for (const [sessionId, file] of onDisk.entries()) {
    if (file.status) ctx.statusCache.set(sessionId, file.status);
    const existing = Object.hasOwn(ctx.manifest.entries, sessionId)
      ? ctx.manifest.entries[sessionId]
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
          : ctx.nodeName;
      ctx.manifest.entries[sessionId] = {
        sessionId,
        sha256: file.sha256,
        bytes: file.bytes,
        updatedAtMs: seededUpdatedAtMs,
        originNode: seededOriginNode
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, seededUpdatedAtMs);
      changed = true;
    } else if (existing.deleted || existing.sha256 !== file.sha256) {
      const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
      ctx.manifest.entries[sessionId] = {
        sessionId,
        sha256: file.sha256,
        bytes: file.bytes,
        updatedAtMs,
        originNode: ctx.nodeName
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, updatedAtMs);
      changed = true;
    }
  }

  for (const [sessionId, existing] of Object.entries(ctx.manifest.entries)) {
    if (!existing.deleted && !presentIds.has(sessionId)) {
      const abs = ctx.sessionFilePath(sessionId);
      if (!(await isConfirmedMissing(abs))) continue;
      ctx.statusCache.delete(sessionId);
      ctx.recordCache.delete(sessionId);
      const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
      ctx.manifest.entries[sessionId] = {
        sessionId,
        sha256: "",
        bytes: 0,
        updatedAtMs,
        originNode: ctx.nodeName,
        deleted: true
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, updatedAtMs);
      changed = true;
    }
  }

  const tombstoneCutoff = nowMs - ctx.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
  for (const [sessionId, existing] of Object.entries(ctx.manifest.entries)) {
    if (existing.deleted && existing.updatedAtMs < tombstoneCutoff) {
      delete ctx.manifest.entries[sessionId];
      changed = true;
    }
  }

  ctx.setLastReconcileMs(nowMs);
  if (changed) {
    await saveSessionManifestLocked(ctx);
  }
  return changed;
}

export async function pruneOldClosedSessionsOnDiskLocked(ctx: SessionDiskContext): Promise<boolean> {
  const records: SessionRecord[] = [];
  for (const entry of Object.values(ctx.manifest.entries)) {
    if (entry.deleted) continue;
    const rec = await ctx.readSessionRecord(entry.sessionId);
    if (rec && rec.status === "done") records.push(rec);
  }

  if (records.length === 0) return false;
  records.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const nowMs = ctx.now();
  const cutoffMs =
    ctx.retentionDays > 0 ? nowMs - ctx.retentionDays * 24 * 60 * 60 * 1000 : 0;
  const toDelete: SessionRecord[] = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const closedAt = rec.closedAtMs ?? rec.updatedAtMs;
    const tooOld = cutoffMs > 0 && closedAt < cutoffMs;
    const overCap = i >= ctx.maxClosedSessions;
    if (tooOld || overCap) {
      toDelete.push(rec);
    }
  }

  if (toDelete.length === 0) return false;
  let dirty = false;
  try {
    for (const rec of toDelete) {
      try {
        const existing = Object.hasOwn(ctx.manifest.entries, rec.sessionId)
          ? ctx.manifest.entries[rec.sessionId]
          : undefined;
        const abs = ctx.sessionFilePath(rec.sessionId);
        await assertNoSymlinkInside(abs, ctx.sessionsDir);
        await safeUnlink(abs);
        ctx.statusCache.delete(rec.sessionId);
        ctx.recordCache.delete(rec.sessionId);
        const updatedAtMs = Math.max(nowMs, (existing?.updatedAtMs ?? 0) + 1);
        ctx.manifest.entries[rec.sessionId] = {
          sessionId: rec.sessionId,
          sha256: "",
          bytes: 0,
          updatedAtMs,
          originNode: ctx.nodeName,
          deleted: true
        };
        ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, updatedAtMs);
        dirty = true;
      } catch (error) {
        ctx.log(
          "warn",
          `[session-sync] prune failed for ${rec.sessionId}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  } finally {
    if (dirty) {
      await saveSessionManifestLocked(ctx);
    }
  }
  return dirty;
}

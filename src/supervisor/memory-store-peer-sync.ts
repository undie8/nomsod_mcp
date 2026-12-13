import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import type {
  MemoryManifest,
  MemoryManifestEntry,
  MemoryRecord
} from "../shared/memory-types.js";
import {
  type AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  nullProtoRecord,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import {
  mergeMemoryRevisionHistory,
  revisionHistoryKey,
  sendJson,
  validateMemoryId
} from "./memory-store-helpers.js";

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_REMOTE_MANIFEST_ENTRIES = 2_000;
const MAX_SYNC_BATCH_FILES = 200;
const MAX_SYNC_BUFFER_BYTES = 16 * 1024 * 1024;
const POST_MERGE_NOTIFY_DEBOUNCE_MS = 100;
const memoryMergeNotifyTimers = new Map<string, NodeJS.Timeout>();

function scheduleDebouncedMemoryMergeNotify(ctx: MemoryPeerSyncContext): void {
  if (ctx.isStopped() || !ctx.clusterKey) return;
  const key = ctx.memoriesDir;
  const prev = memoryMergeNotifyTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    memoryMergeNotifyTimers.delete(key);
    if (ctx.isStopped()) return;
    void notifyMemoryPeers(ctx).catch(() => {});
  }, POST_MERGE_NOTIFY_DEBOUNCE_MS);
  timer.unref();
  memoryMergeNotifyTimers.set(key, timer);
}

export interface MemoryPeerSyncContext {
  readonly memoriesDir: string;
  readonly nodeName: string;
  readonly clusterId: string;
  readonly clusterKey: string;
  readonly maxFileBytes: number;
  readonly maxMemories: number;
  readonly maxRevisions: number;
  readonly tombstoneRetentionMs: number;
  readonly notifyWaitMs: number;
  readonly mutex: AsyncMutex;
  readonly inFlightNotifyPeers: Set<string>;
  readonly now: () => number;
  readonly log: (level: "info" | "warn", message: string) => void;
  readonly resolvePeers: () => Promise<string[]>;
  readonly isStopped: () => boolean;
  readonly getManifest: () => MemoryManifest;
  readonly initializeLocked: () => Promise<void>;
  readonly saveManifestLocked: () => Promise<void>;
  readonly reconcileLocalDisk: () => Promise<void>;
  readonly syncWithPeers: () => Promise<{ peersReached: number; applied: number }>;
  readonly memoryFilePath: (memoryId: string) => string;
  readonly tryReadBounded: (filePath: string, maxBytes: number) => Promise<string | null>;
  readonly parseMemoryJson: (raw: string, expectedId: string) => MemoryRecord | null;
  readonly readMemoryRecord: (memoryId: string) => Promise<{ record: MemoryRecord } | null>;
  readonly setCachedRecord: (record: MemoryRecord, sha256: string, mtimeMs: number, size: number) => void;
  readonly deleteCachedRecord: (memoryId: string) => void;
}

export async function notifyMemoryPeers(ctx: MemoryPeerSyncContext): Promise<number> {
  if (!ctx.clusterKey) return 0;

  let reached = 0;
  const notifyWork = (async () => {
    let peers: string[];
    try {
      peers = await ctx.resolvePeers();
    } catch {
      return;
    }
    if (peers.length === 0) return;

    await Promise.all(
      peers.map(async peerBase => {
        if (ctx.inFlightNotifyPeers.has(peerBase)) return;
        ctx.inFlightNotifyPeers.add(peerBase);
        try {
          const targetPath = "/peer/memories/notify";
          const url = new URL(targetPath, peerBase);
          const { headers, reqNonce } = createPeerRequestAuth(
            ctx.clusterId,
            ctx.clusterKey,
            "POST",
            peerBase,
            targetPath
          );
          const res = await httpRequestBuffer(url.toString(), "POST", 64 * 1024, 2_500, headers);
          if (res && res.status >= 200 && res.status < 300) {
            const providedSig = String(res.headers["x-nomsod-res-sig"] || "");
            const sigOk = verifyPeerResponseSig(
              ctx.clusterId,
              ctx.clusterKey,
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
          ctx.inFlightNotifyPeers.delete(peerBase);
        }
      })
    );
  })();

  if (ctx.notifyWaitMs <= 0) {
    void notifyWork;
    return 0;
  }

  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      notifyWork,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, ctx.notifyWaitMs);
        timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return reached;
}

export async function pullMemoriesFromPeer(
  ctx: MemoryPeerSyncContext,
  peerBase: string
): Promise<{ reached: boolean; applied: number }> {
  const manifestPath = "/peer/memories/manifest";
  const manifestUrl = new URL(manifestPath, peerBase);
  const { headers: reqHeaders, reqNonce } = createPeerRequestAuth(
    ctx.clusterId,
    ctx.clusterKey,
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
    ctx.clusterId,
    ctx.clusterKey,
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

  await ctx.mutex.runExclusive(async () => {
    await ctx.initializeLocked();
    const manifest = ctx.getManifest();
    for (const [rawId, entry] of remoteEntries) {
      if (!entry || typeof entry !== "object") continue;
      let validId: string;
      try {
        validId = validateMemoryId(rawId);
      } catch {
        continue;
      }
      if (!isValidRemoteTimestamp(entry.updatedAtMs, ctx.now())) continue;
      const local = Object.hasOwn(manifest.entries, validId)
        ? manifest.entries[validId]
        : undefined;
      if (!isRemoteManifestEntryNewer(local, entry)) continue;
      if (entry.deleted) {
        if ((!local || local.deleted) && entry.updatedAtMs < ctx.now() - ctx.tombstoneRetentionMs) {
          continue;
        }
        toDelete.push({ id: validId, entry });
      } else if (toFetch.length < MAX_SYNC_BATCH_FILES) {
        toFetch.push({ id: validId, entry });
      }
    }
  });

  let applied = 0;
  let synthesizedMerge = false;
  let totalFetchedBytes = 0;
  const fetchedPayloads: Array<{ id: string; entry: MemoryManifestEntry; raw: string; sha: string }> = [];

  const BATCH_SIZE = 25;
  let batchSupported = toFetch.length > 1;
  const remainingForSingle: Array<{ id: string; entry: MemoryManifestEntry }> = [];

  if (batchSupported) {
    for (let i = 0; i < toFetch.length && totalFetchedBytes < MAX_SYNC_BUFFER_BYTES; i += BATCH_SIZE) {
      if (ctx.isStopped()) break;
      const chunk = toFetch.slice(i, i + BATCH_SIZE);
      const idsParam = chunk.map(c => c.id).join(",");
      const batchTarget = `/peer/memories/batch?ids=${encodeURIComponent(idsParam)}`;
      const batchUrl = new URL(batchTarget, peerBase);
      const { headers: batchHeaders, reqNonce: batchNonce } = createPeerRequestAuth(
        ctx.clusterId,
        ctx.clusterKey,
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
        ctx.clusterId,
        ctx.clusterKey,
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
          if (typeof raw !== "string") {
            remainingForSingle.push(item);
            continue;
          }
          const rawBytes = Buffer.byteLength(raw, "utf8");
          if (rawBytes > ctx.maxFileBytes) {
            ctx.log("warn", `memory batch sync "${item.id}" from ${peerBase} skipped: ${rawBytes} bytes exceeds maxFileBytes (${ctx.maxFileBytes}).`);
            continue;
          }
          if (totalFetchedBytes + rawBytes > MAX_SYNC_BUFFER_BYTES) continue;
          const sha = sha256Utf8(raw);
          if (!SHA256_HEX_RE.test(item.entry.sha256) || sha !== item.entry.sha256) continue;
          if (!ctx.parseMemoryJson(raw, item.id)) continue;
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
    if (ctx.isStopped() || totalFetchedBytes >= MAX_SYNC_BUFFER_BYTES) break;
    try {
      const itemTarget = `/peer/memories/item?id=${encodeURIComponent(item.id)}`;
      const itemUrl = new URL(itemTarget, peerBase);
      const { headers: itemHeaders, reqNonce: itemNonce } = createPeerRequestAuth(
        ctx.clusterId,
        ctx.clusterKey,
        "GET",
        peerBase,
        itemTarget
      );
      const itemRes = await httpRequestBuffer(
        itemUrl.toString(),
        "GET",
        ctx.maxFileBytes,
        10_000,
        itemHeaders
      );
      if (!itemRes || itemRes.status !== 200) {
        continue;
      }
      const itemSig = verifyPeerResponseSig(
        ctx.clusterId,
        ctx.clusterKey,
        itemNonce,
        itemRes.status,
        itemRes.body,
        String(itemRes.headers["x-nomsod-res-sig"] || "")
      );
      if (!itemSig) continue;

      const raw = decodeStrictUtf8Buffer(itemRes.body);
      const sha = sha256Utf8(raw);
      if (!SHA256_HEX_RE.test(item.entry.sha256) || sha !== item.entry.sha256) continue;
      if (!ctx.parseMemoryJson(raw, item.id)) continue;

      totalFetchedBytes += itemRes.body.length;
      fetchedPayloads.push({ id: item.id, entry: item.entry, raw, sha });
    } catch (err) {
      ctx.log(
        "warn",
        `memory sync fetch "${item.id}" from ${peerBase} skipped: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
  }

  if (fetchedPayloads.length > 0 || toDelete.length > 0) {
    await ctx.mutex.runExclusive(async () => {
      const manifest = ctx.getManifest();
      let dirty = false;
      let activeCount = Object.values(manifest.entries).filter(e => !e.deleted).length;
      let tombstoneCount = Object.values(manifest.entries).filter(e => Boolean(e.deleted)).length;
      const maxTombstones = Math.max(ctx.maxMemories * 2, 500);
      try {
        // Apply deletions first so activeCount frees capacity before additions.
        for (const d of toDelete) {
          try {
            const local = Object.hasOwn(manifest.entries, d.id)
              ? manifest.entries[d.id]
              : undefined;
            if (!isRemoteManifestEntryNewer(local, d.entry)) continue;
            if ((!local || local.deleted) && d.entry.updatedAtMs < ctx.now() - ctx.tombstoneRetentionMs) {
              continue;
            }
            const isNewTombstone = !local || !local.deleted;
            if (isNewTombstone && !local && tombstoneCount >= maxTombstones) continue;
            const targetPath = ctx.memoryFilePath(d.id);
            await assertNoSymlinkInside(targetPath, ctx.memoriesDir);
            await safeUnlink(targetPath);
            ctx.deleteCachedRecord(d.id);
            if (local && !local.deleted) {
              activeCount = Math.max(0, activeCount - 1);
            }
            if (isNewTombstone) {
              tombstoneCount += 1;
            }
            manifest.entries[d.id] = {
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
            ctx.log(
              "warn",
              `memory sync delete "${d.id}" from ${peerBase} skipped: ${err instanceof Error ? err.message : String(err)}`
            );
            continue;
          }
        }
        for (const p of fetchedPayloads) {
          try {
            const local = Object.hasOwn(manifest.entries, p.id)
              ? manifest.entries[p.id]
              : undefined;
            if (!isRemoteManifestEntryNewer(local, p.entry)) continue;
            const isNewActive = !local || Boolean(local.deleted);
            if (isNewActive && activeCount >= ctx.maxMemories) {
              ctx.log("warn", `Skipping synced memory "${p.id}": active limit (${ctx.maxMemories}) reached.`);
              continue;
            }
            const targetPath = ctx.memoryFilePath(p.id);
            await assertNoSymlinkInside(targetPath, ctx.memoriesDir);
            let finalRaw = p.raw;
            let finalSha = p.sha;
            let finalUpdatedAtMs = p.entry.updatedAtMs;
            let finalOriginNode = p.entry.originNode;
            let parsedRec = ctx.parseMemoryJson(p.raw, p.id);
            let didMerge = false;
            if (parsedRec && local && !local.deleted && local.sha256 !== p.sha && ctx.maxRevisions > 0) {
              const existingLocal = await ctx.readMemoryRecord(p.id).catch(() => null);
              if (existingLocal) {
                const merged = mergeMemoryRevisionHistory(
                  parsedRec,
                  existingLocal.record,
                  ctx.maxRevisions
                );
                if (merged.changed) {
                  const mergedAtMs = Math.max(ctx.now(), p.entry.updatedAtMs + 1);
                  let hist = merged.history;
                  let candidate: MemoryRecord = {
                    ...parsedRec,
                    updatedAtMs: mergedAtMs,
                    originNode: ctx.nodeName,
                    ...(hist.length > 0 ? { history: hist } : {})
                  };
                  let serialized = JSON.stringify(candidate, null, 2);
                  while (
                    Buffer.byteLength(serialized, "utf8") > ctx.maxFileBytes &&
                    hist.length > 0
                  ) {
                    hist = hist.slice(0, -1);
                    candidate = {
                      ...parsedRec,
                      updatedAtMs: mergedAtMs,
                      originNode: ctx.nodeName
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
                    Buffer.byteLength(serialized, "utf8") <= ctx.maxFileBytes
                  ) {
                    parsedRec = candidate;
                    finalRaw = serialized;
                    finalSha = sha256Utf8(serialized);
                    finalUpdatedAtMs = mergedAtMs;
                    finalOriginNode = ctx.nodeName;
                    didMerge = true;
                  }
                }
              }
            }
            await atomicWriteUtf8(targetPath, finalRaw);
            if (didMerge) synthesizedMerge = true;
            const syncedStat = await fs.lstat(targetPath).catch(() => null);
            if (parsedRec) {
              ctx.setCachedRecord(
                parsedRec,
                finalSha,
                syncedStat?.mtimeMs ?? finalUpdatedAtMs,
                syncedStat?.size ?? Buffer.byteLength(finalRaw, "utf8")
              );
            } else {
              ctx.deleteCachedRecord(p.id);
            }
            manifest.entries[p.id] = {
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
            ctx.log(
              "warn",
              `memory sync apply "${p.id}" from ${peerBase} skipped: ${err instanceof Error ? err.message : String(err)}`
            );
            continue;
          }
        }
      } finally {
        if (dirty) {
          await ctx.saveManifestLocked();
        }
      }
    });
  }

  if (synthesizedMerge && !ctx.isStopped()) {
    scheduleDebouncedMemoryMergeNotify(ctx);
  }

  return { reached: true, applied };
}

export async function serveMemoryPeerHttp(
  ctx: MemoryPeerSyncContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  if (!url.pathname.startsWith("/peer/memories/")) {
    return false;
  }
  if (!ctx.clusterKey) {
    sendJson(res, 503, { error: "cluster_sync_not_configured" });
    return true;
  }

  const method = (req.method || "GET").toUpperCase();
  const requestTarget = `${url.pathname}${url.search}`;
  const auth = verifyPeerAuthRequest(req, requestTarget, ctx.clusterId, ctx.clusterKey);
  if (!auth.ok) {
    sendJson(res, 403, { error: "unauthorized_peer" });
    return true;
  }

  if (method === "GET" && url.pathname === "/peer/memories/manifest") {
    await ctx.reconcileLocalDisk();
    const bodyBuf = Buffer.from(JSON.stringify(ctx.getManifest()), "utf8");
    const sig = signPeerResponse(ctx.clusterId, ctx.clusterKey, auth.reqNonce, 200, bodyBuf);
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
    const filePath = ctx.memoryFilePath(validId);
    try {
      await assertNoSymlinkInside(filePath, ctx.memoriesDir);
    } catch {
      sendJson(res, 404, { error: "not_found" });
      return true;
    }
    const raw = await ctx.tryReadBounded(filePath, ctx.maxFileBytes);
    if (!raw) {
      sendJson(res, 404, { error: "not_found" });
      return true;
    }
    const bodyBuf = Buffer.from(raw, "utf8");
    const sig = signPeerResponse(ctx.clusterId, ctx.clusterKey, auth.reqNonce, 200, bodyBuf);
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
      const filePath = ctx.memoryFilePath(validId);
      try {
        await assertNoSymlinkInside(filePath, ctx.memoriesDir);
      } catch {
        continue;
      }
      const raw = await ctx.tryReadBounded(filePath, ctx.maxFileBytes);
      if (!raw) continue;
      const rawBytes = Buffer.byteLength(raw, "utf8");
      if (totalBytes + rawBytes > MAX_SYNC_BUFFER_BYTES) break;
      items[validId] = raw;
      totalBytes += rawBytes;
    }
    const bodyBuf = Buffer.from(JSON.stringify({ items }), "utf8");
    const sig = signPeerResponse(ctx.clusterId, ctx.clusterKey, auth.reqNonce, 200, bodyBuf);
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
    const sig = signPeerResponse(ctx.clusterId, ctx.clusterKey, auth.reqNonce, 200, bodyBuf);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-nomsod-res-sig": sig
    });
    res.end(bodyBuf);
    if (!ctx.isStopped()) {
      void ctx.syncWithPeers().catch(err =>
        ctx.log("warn", `notify sync failed: ${err instanceof Error ? err.message : String(err)}`)
      );
    }
    return true;
  }

  sendJson(res, 404, { error: "not_found" });
  return true;
}

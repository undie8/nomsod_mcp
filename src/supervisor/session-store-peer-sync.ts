import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import type {
  SessionManifest,
  SessionManifestEntry,
  SessionRecord
} from "../shared/session-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clipTextSafe,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import {
  SESSION_ID_RE,
  isValidSessionRecord,
  mergeConcurrentSessionRecord
} from "./session-store-helpers.js";

export interface SessionPeerSyncLimits {
  maxManifestBytes: number;
  maxActiveSessions: number;
  maxRemoteManifestEntries: number;
  maxSyncBatchFiles: number;
  maxSyncBufferBytes: number;
  maxTombstones: number;
}

export interface SessionPeerSyncContext {
  nodeName: string;
  sessionsDir: string;
  clusterId?: string;
  clusterKey?: string;
  resolvePeers?: () => Promise<string[]>;
  maxFileBytes: number;
  maxCheckpoints: number;
  tombstoneRetentionDays: number;
  limits: SessionPeerSyncLimits;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
  mutex: AsyncMutex;
  isStopped: () => boolean;
  isInitialized: () => boolean;
  initialize: () => Promise<void>;
  getManifestRef: () => SessionManifest;
  getManifest: () => Promise<SessionManifest>;
  reconcileLocalDisk: (force?: boolean) => Promise<boolean>;
  reconcileLocalDiskLocked: () => Promise<boolean>;
  pruneOldClosedSessionsLocked: () => Promise<boolean>;
  saveManifestLocked: () => Promise<void>;
  sessionFilePath: (sessionId: string) => string;
  activeSessionCount: () => number;
  readSessionRecord: (sessionId: string) => Promise<SessionRecord | null>;
  getStatusCache: () => Map<string, "active" | "done">;
  deleteRecordCache: (sessionId: string) => void;
  putRecordCache: (
    sessionId: string,
    entry: { record: SessionRecord; sha256: string; mtimeMs: number; size: number }
  ) => void;
  getSyncInFlight: () => Promise<{ peersReached: number; applied: number }> | undefined;
  getSyncPending: () => boolean;
  setSyncPending: (v: boolean) => void;
  getLastNotifyAtMs: () => number;
  setLastNotifyAtMs: (v: number) => void;
  getNotifyTimer: () => NodeJS.Timeout | undefined;
  setNotifyTimer: (t: NodeJS.Timeout | undefined) => void;
  syncWithPeers: () => Promise<{ peersReached: number; applied: number }>;
  setLastSyncStats: (stats: {
    lastSyncAt?: string;
    lastSyncPeersReached?: number;
    lastSyncApplied?: number;
    lastSyncError?: string | null;
  }) => void;
  onSessionsApplied?: (items: AppliedSessionSummary[]) => void;
}

export interface AppliedSessionSummary {
  relatedRepos: string[];
  accountEmails: string[];
  updatedAtMs: number;
}

const POST_MERGE_NOTIFY_DEBOUNCE_MS = 100;
const sessionMergeNotifyTimers = new Map<string, NodeJS.Timeout>();

function scheduleDebouncedSessionMergeNotify(ctx: SessionPeerSyncContext): void {
  if (ctx.isStopped() || !ctx.resolvePeers || !ctx.clusterId || !ctx.clusterKey) return;
  const key = ctx.sessionsDir;
  const prev = sessionMergeNotifyTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    sessionMergeNotifyTimers.delete(key);
    if (ctx.isStopped()) return;
    void notifySessionPeers(ctx).catch(() => {});
  }, POST_MERGE_NOTIFY_DEBOUNCE_MS);
  timer.unref();
  sessionMergeNotifyTimers.set(key, timer);
}

export async function notifySessionPeers(ctx: SessionPeerSyncContext): Promise<number> {
  if (ctx.isStopped() || !ctx.resolvePeers || !ctx.clusterId || !ctx.clusterKey) return 0;
  let peers: string[];
  try {
    peers = await ctx.resolvePeers();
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
          ctx.clusterId!,
          ctx.clusterKey!,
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
        if (!verifyPeerResponseSig(ctx.clusterId!, ctx.clusterKey!, reqNonce, res.status, res.body, sig)) {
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

export async function syncSessionStoreWithPeersOnce(
  ctx: SessionPeerSyncContext
): Promise<{ peersReached: number; applied: number }> {
  // Initialize BEFORE acquiring mutex to prevent non-re-entrant deadlock (P0-1)
  if (!ctx.isInitialized()) await ctx.initialize();

  await ctx.mutex.runExclusive(async () => {
    await ctx.reconcileLocalDiskLocked();
    await ctx.pruneOldClosedSessionsLocked();
  });

  if (!ctx.resolvePeers) {
    return { peersReached: 0, applied: 0 };
  }
  if (!ctx.clusterId || !ctx.clusterKey) {
    ctx.setLastSyncStats({ lastSyncError: "clusterKey/clusterId not configured; peer sync skipped" });
    return { peersReached: 0, applied: 0 };
  }

  let peers: string[];
  try {
    peers = await ctx.resolvePeers();
  } catch (error) {
    ctx.setLastSyncStats({ lastSyncError: error instanceof Error ? error.message : String(error) });
    return { peersReached: 0, applied: 0 };
  }

  let peersReached = 0;
  let applied = 0;
  let synthesizedMerge = false;
  const appliedSummaries: AppliedSessionSummary[] = [];
  let lastErr: string | null = null;
  const nowMs = ctx.now();
  const { limits } = ctx;
  const manifest = ctx.getManifestRef();
  const statusCache = ctx.getStatusCache();

  for (const base of peers) {
    if (ctx.isStopped()) break;
    const cleanBase = base.replace(/\/$/, "");
    try {
      const manifestTarget = "/internal/sessions/manifest";
      const manifestAuth = createPeerRequestAuth(
        ctx.clusterId,
        ctx.clusterKey,
        "GET",
        cleanBase,
        manifestTarget
      );
      const res = await httpRequestBuffer(
        `${cleanBase}${manifestTarget}`,
        "GET",
        limits.maxManifestBytes,
        3_000,
        manifestAuth.headers
      );
      if (!res || res.status !== 200) {
        lastErr = `peer ${cleanBase} manifest returned ${res ? res.status : "unreachable"}`;
        continue;
      }

      const peerSig = String(res.headers["x-nomsod-peer-sig"] || "");
      if (!verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, manifestAuth.reqNonce, res.status, res.body, peerSig)) {
        lastErr = `peer ${cleanBase} manifest signature verification failed`;
        ctx.log("warn", `[session-sync] ${lastErr}`);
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
      if (rawEntries.length > limits.maxRemoteManifestEntries) {
        lastErr = `remote manifest from ${cleanBase} exceeded ${limits.maxRemoteManifestEntries} entries; truncating`;
        ctx.log("warn", `[session-sync] ${lastErr}`);
      }
      const boundedEntries = rawEntries.slice(0, limits.maxRemoteManifestEntries);
      const tombstoneCutoff = nowMs - ctx.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
      let batchBytes = 0;
      const pendingFetches: SessionManifestEntry[] = [];

      for (const [sessionId, remoteEntry] of boundedEntries) {
        if (ctx.isStopped()) break;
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
            ctx.log("warn", `[session-sync] ${lastErr} from ${cleanBase}`);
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

          const localSnapshot = Object.hasOwn(manifest.entries, sessionId)
            ? manifest.entries[sessionId]
            : undefined;
          if (!isRemoteManifestEntryNewer(localSnapshot, normalizedRemote)) continue;

          if (normalizedRemote.deleted) {
            if (!localSnapshot && normalizedRemote.updatedAtMs < tombstoneCutoff) {
              continue;
            }
            if (pendingDeletes.length >= limits.maxTombstones) {
              lastErr = `pending delete batch capped at ${limits.maxTombstones}`;
              continue;
            }
            pendingDeletes.push(normalizedRemote);
            continue;
          }

          if (!SHA256_HEX_RE.test(normalizedRemote.sha256)) {
            lastErr = `skipping ${sessionId}: missing/invalid sha256`;
            continue;
          }
          if (normalizedRemote.bytes < 0 || normalizedRemote.bytes > ctx.maxFileBytes) {
            lastErr = `skipping ${sessionId}: advertised bytes (${normalizedRemote.bytes}) exceeds cap`;
            continue;
          }
          if (pendingFetches.length >= limits.maxSyncBatchFiles) {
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
        if (contentBytes > ctx.maxFileBytes) {
          lastErr = `session ${sessionId} exceeds byte cap`;
          return true;
        }
        if (batchBytes + contentBytes > limits.maxSyncBufferBytes) {
          lastErr = `session sync batch buffer cap (${limits.maxSyncBufferBytes} bytes) exceeded`;
          return false;
        }
        const actualSha = sha256Utf8(content);
        if (actualSha !== normalizedRemote.sha256) {
          lastErr = `sha256 mismatch for ${sessionId} from ${cleanBase}`;
          ctx.log("warn", `[session-sync] ${lastErr}`);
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
        for (let i = 0; i < pendingFetches.length && batchBytes < limits.maxSyncBufferBytes; i += SESSION_BATCH_SIZE) {
          if (ctx.isStopped()) break;
          if (!batchEnabled) {
            singleFallback.push(...pendingFetches.slice(i));
            break;
          }
          const chunk = pendingFetches.slice(i, i + SESSION_BATCH_SIZE);
          const batchTarget = `/internal/sessions/batch?ids=${encodeURIComponent(chunk.map(c => c.sessionId).join(","))}`;
          const batchAuth = createPeerRequestAuth(
            ctx.clusterId,
            ctx.clusterKey,
            "GET",
            cleanBase,
            batchTarget
          );
          const batchRes = await httpRequestBuffer(
            `${cleanBase}${batchTarget}`,
            "GET",
            limits.maxSyncBufferBytes,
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
          if (!verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, batchAuth.reqNonce, batchRes.status, batchRes.body, batchSig)) {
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
              if (typeof content !== "string") {
                singleFallback.push(normalizedRemote);
                continue;
              }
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
        if (ctx.isStopped()) break;
        const sessionId = normalizedRemote.sessionId;
        try {
          if (downloaded.size >= limits.maxSyncBatchFiles || batchBytes >= limits.maxSyncBufferBytes) {
            lastErr = `session sync batch cap reached (${downloaded.size} files, ${batchBytes} bytes)`;
            break;
          }
          const fileTarget = `/internal/sessions/file?id=${encodeURIComponent(sessionId)}`;
          const fileAuth = createPeerRequestAuth(
            ctx.clusterId,
            ctx.clusterKey,
            "GET",
            cleanBase,
            fileTarget
          );
          const fileRes = await httpRequestBuffer(
            `${cleanBase}${fileTarget}`,
            "GET",
            ctx.maxFileBytes,
            3_000,
            fileAuth.headers
          );
          if (!fileRes || fileRes.status !== 200) {
            lastErr = `file fetch failed for ${sessionId} (${fileRes ? fileRes.status : "unreachable"})`;
            continue;
          }
          const fileSig = String(fileRes.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, fileAuth.reqNonce, fileRes.status, fileRes.body, fileSig)) {
            lastErr = `file signature verification failed for ${sessionId}`;
            ctx.log("warn", `[session-sync] ${lastErr}`);
            continue;
          }
          const content = decodeStrictUtf8Buffer(fileRes.body);
          if (!acceptSessionPayload(normalizedRemote, content)) break;
        } catch (entryErr) {
          lastErr = `failed fetching ${sessionId}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`;
        }
      }

      if (downloaded.size > 0 || pendingDeletes.length > 0) {
        const peerApplied = await ctx.mutex.runExclusive(async () => {
          let dirty = false;
          let count = 0;
          let hasDoneWrite = false;

          try {
            for (const delEntry of pendingDeletes) {
              try {
                const sessionId = delEntry.sessionId;
                const current = Object.hasOwn(manifest.entries, sessionId)
                  ? manifest.entries[sessionId]
                  : undefined;
                if (!isRemoteManifestEntryNewer(current, delEntry)) continue;
                const absPath = ctx.sessionFilePath(sessionId);
                await assertNoSymlinkInside(absPath, ctx.sessionsDir);
                await safeUnlink(absPath);
                statusCache.delete(sessionId);
                ctx.deleteRecordCache(sessionId);
                manifest.entries[sessionId] = delEntry;
                manifest.updatedAtMs = Math.max(manifest.updatedAtMs, delEntry.updatedAtMs);
                dirty = true;
                count += 1;
              } catch (err) {
                lastErr = `delete commit failed for ${delEntry.sessionId}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }

            for (const [sessionId, { entry, content, status }] of downloaded.entries()) {
              try {
                const current = Object.hasOwn(manifest.entries, sessionId)
                  ? manifest.entries[sessionId]
                  : undefined;
                if (!isRemoteManifestEntryNewer(current, entry)) continue;
                const wasActive =
                  Boolean(current && !current.deleted) &&
                  (statusCache.get(sessionId) ?? "active") === "active";
                if (
                  status === "active" &&
                  !wasActive &&
                  ctx.activeSessionCount() >= limits.maxActiveSessions
                ) {
                  lastErr = `max active sessions (${limits.maxActiveSessions}) reached`;
                  continue;
                }
                let finalContent = content;
                let finalEntry = entry;
                let finalParsed: SessionRecord | null = null;
                let didMerge = false;
                try {
                  const remoteParsed = JSON.parse(content);
                  if (isValidSessionRecord(remoteParsed, sessionId)) {
                    finalParsed = remoteParsed;
                    if (current && !current.deleted && current.sha256 !== entry.sha256) {
                      const localRec = await ctx.readSessionRecord(sessionId);
                      if (localRec) {
                        const merged = mergeConcurrentSessionRecord(
                          localRec,
                          remoteParsed,
                          ctx.maxCheckpoints,
                          ctx.now(),
                          ctx.nodeName
                        );
                        if (merged) {
                          const mergedSerialized = JSON.stringify(merged, null, 2) + "\n";
                          const mergedBytes = Buffer.byteLength(mergedSerialized, "utf8");
                          if (mergedBytes <= ctx.maxFileBytes) {
                            finalContent = mergedSerialized;
                            finalParsed = merged;
                            finalEntry = {
                              sessionId,
                              sha256: sha256Utf8(mergedSerialized),
                              bytes: mergedBytes,
                              updatedAtMs: merged.updatedAtMs,
                              originNode: ctx.nodeName
                            };
                            didMerge = true;
                          }
                        }
                      }
                    }
                  }
                } catch {
                  finalParsed = null;
                }
                const absPath = ctx.sessionFilePath(sessionId);
                await assertNoSymlinkInside(absPath, ctx.sessionsDir);
                await atomicWriteUtf8(absPath, finalContent);
                if (didMerge) synthesizedMerge = true;
                statusCache.set(sessionId, status);
                if (finalParsed) {
                  const st = await fs.lstat(absPath).catch(() => null);
                  ctx.putRecordCache(sessionId, {
                    record: finalParsed,
                    sha256: finalEntry.sha256,
                    mtimeMs: st?.mtimeMs ?? finalEntry.updatedAtMs,
                    size: st?.size ?? finalEntry.bytes
                  });
                } else {
                  ctx.deleteRecordCache(sessionId);
                }
                manifest.entries[sessionId] = finalEntry;
                manifest.updatedAtMs = Math.max(manifest.updatedAtMs, finalEntry.updatedAtMs);
                dirty = true;
                count += 1;
                const accountEmails = [
                  ...new Set(
                    [finalParsed?.accountEmail, ...(finalParsed?.accountEmails ?? [])]
                      .map(e => (typeof e === "string" ? e.trim().toLowerCase() : ""))
                      .filter(Boolean)
                  )
                ];
                appliedSummaries.push({
                  relatedRepos: Array.isArray(finalParsed?.relatedRepos) ? [...finalParsed.relatedRepos] : [],
                  accountEmails,
                  updatedAtMs: finalEntry.updatedAtMs
                });
                if (status === "done") hasDoneWrite = true;
              } catch (err) {
                lastErr = `write commit failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          } finally {
            if (dirty) {
              await ctx.saveManifestLocked();
            }
          }
          if (hasDoneWrite) {
            await ctx.pruneOldClosedSessionsLocked();
          }
          return count;
        });
        applied += peerApplied;
      }
    } catch (peerErr) {
      lastErr = `peer ${cleanBase} sync error: ${peerErr instanceof Error ? peerErr.message : String(peerErr)}`;
      ctx.log("warn", `[session-sync] ${lastErr}`);
    }
  }

  if (applied > 0) {
    ctx.log("info", `[session-sync] applied ${applied} session update(s) from ${peersReached} peer(s)`);
    if (appliedSummaries.length > 0 && ctx.onSessionsApplied) {
      try {
        ctx.onSessionsApplied(appliedSummaries);
      } catch {
        // Best-effort checkpoint tracker reset must never disrupt peer sync.
      }
    }
  }
  if (synthesizedMerge && !ctx.isStopped()) {
    scheduleDebouncedSessionMergeNotify(ctx);
  }

  ctx.setLastSyncStats({
    lastSyncAt: new Date(ctx.now()).toISOString(),
    lastSyncPeersReached: peersReached,
    lastSyncApplied: applied,
    lastSyncError: lastErr
  });
  return { peersReached, applied };
}

export async function serveSessionPeerHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: SessionPeerSyncContext
): Promise<boolean> {
  if (!url.pathname.startsWith("/internal/sessions/")) return false;

  const requestTarget = url.pathname + url.search;
  const auth = verifyPeerAuthRequest(req, requestTarget, ctx.clusterId, ctx.clusterKey);
  if (!auth.ok) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "unauthorized_peer" }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/internal/sessions/manifest") {
    const manifest = await ctx.getManifest();
    const body = JSON.stringify(manifest);
    const sig = signPeerResponse(ctx.clusterId!, ctx.clusterKey!, auth.reqNonce, 200, body);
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
    await ctx.reconcileLocalDisk();
    const manifest = ctx.getManifestRef();
    const entry = Object.hasOwn(manifest.entries, rawId)
      ? manifest.entries[rawId]
      : undefined;
    if (!entry || entry.deleted) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
      return true;
    }
    try {
      const abs = ctx.sessionFilePath(rawId);
      const content = await readBoundedUtf8File(abs, ctx.sessionsDir, ctx.maxFileBytes);
      const sig = signPeerResponse(ctx.clusterId!, ctx.clusterKey!, auth.reqNonce, 200, content);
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
    await ctx.reconcileLocalDisk(false);
    const manifest = ctx.getManifestRef();
    const items = nullProtoRecord<string>();
    let totalBytes = 0;
    for (const rawId of rawIds) {
      if (!SESSION_ID_RE.test(rawId) || isWindowsReservedSegment(rawId)) continue;
      const entry = Object.hasOwn(manifest.entries, rawId)
        ? manifest.entries[rawId]
        : undefined;
      if (!entry || entry.deleted) continue;
      try {
        const abs = ctx.sessionFilePath(rawId);
        const content = await readBoundedUtf8File(abs, ctx.sessionsDir, ctx.maxFileBytes);
        const bytes = Buffer.byteLength(content, "utf8");
        if (totalBytes + bytes > ctx.limits.maxSyncBufferBytes) break;
        items[rawId] = content;
        totalBytes += bytes;
      } catch {
        continue;
      }
    }
    const body = JSON.stringify({ items });
    const sig = signPeerResponse(ctx.clusterId!, ctx.clusterKey!, auth.reqNonce, 200, body);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-nomsod-peer-sig": sig
    });
    res.end(body);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/internal/sessions/notify") {
    if (ctx.isStopped()) {
      const body = JSON.stringify({ ok: false, synced: false, error: "stopped" });
      const sig = signPeerResponse(ctx.clusterId!, ctx.clusterKey!, auth.reqNonce, 503, body);
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    const nowMs = ctx.now();
    let syncPromise: Promise<{ peersReached: number; applied: number }> | undefined;
    const inFlight = ctx.getSyncInFlight();
    if (inFlight) {
      ctx.setSyncPending(true);
      syncPromise = inFlight;
    } else if (nowMs - ctx.getLastNotifyAtMs() >= 250 || nowMs < ctx.getLastNotifyAtMs()) {
      ctx.setLastNotifyAtMs(nowMs);
      syncPromise = ctx.syncWithPeers().catch(error => {
        ctx.setLastSyncStats({ lastSyncError: error instanceof Error ? error.message : String(error) });
        return { peersReached: 0, applied: 0 };
      });
    } else if (!ctx.getNotifyTimer()) {
      const timer = setTimeout(() => {
        ctx.setNotifyTimer(undefined);
        if (ctx.isStopped()) return;
        ctx.setLastNotifyAtMs(ctx.now());
        void ctx.syncWithPeers().catch(error => {
          ctx.setLastSyncStats({ lastSyncError: error instanceof Error ? error.message : String(error) });
        });
      }, 250);
      timer.unref();
      ctx.setNotifyTimer(timer);
    }

    let synced = false;
    if (syncPromise) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        synced = await Promise.race([
          syncPromise.then(() => !ctx.isStopped() && !ctx.getSyncPending()),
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
    const sig = signPeerResponse(ctx.clusterId!, ctx.clusterKey!, auth.reqNonce, 200, body);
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

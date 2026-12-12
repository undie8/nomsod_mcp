import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import type { ProfileManifest, ProfileManifestEntry } from "../shared/profile-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clipTextSafe,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isValidRemoteTimestamp,
  pruneEmptyDirs,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import {
  MAX_MANIFEST_BYTES,
  MAX_PROFILE_ENTRIES,
  MAX_PROFILE_FILE_BYTES,
  MAX_REMOTE_MANIFEST_ENTRIES,
  MAX_SYNC_BATCH_FILES,
  MAX_SYNC_BUFFER_BYTES,
  MAX_TOMBSTONES,
  findProfileCaseCollision,
  isRemoteEntryNewer,
  resolveSafeProfilePath,
  validateProfileRelativePath
} from "./profile-store-helpers.js";

export interface ProfilePeerSyncContext {
  profileDir: string;
  clusterId?: string;
  clusterKey?: string;
  tombstoneRetentionDays: number;
  mutex: AsyncMutex;
  resolvePeers?: () => Promise<string[]>;
  isStopped: () => boolean;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
  getManifestRef: () => ProfileManifest;
  getManifestCopy: () => Promise<ProfileManifest>;
  reconcileLocalDisk: (force?: boolean) => Promise<boolean>;
  saveManifestLocked: () => Promise<void>;
  activeEntryCount: () => number;
  deleteFileHashCache: (relPath: string) => void;
  setLastSyncState: (state: {
    lastSyncAt: string;
    lastSyncPeersReached: number;
    lastSyncApplied: number;
    lastSyncError: string | null;
  }) => void;
  setLastSyncError: (err: string) => void;
  handleNotify: () => Promise<boolean>;
}

export async function notifyProfilePeers(ctx: ProfilePeerSyncContext): Promise<number> {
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
        const target = "/internal/profile/notify";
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

export async function syncProfileWithPeersOnce(
  ctx: ProfilePeerSyncContext
): Promise<{ peersReached: number; applied: number }> {
  await ctx.reconcileLocalDisk();
  if (!ctx.resolvePeers) {
    return { peersReached: 0, applied: 0 };
  }
  if (!ctx.clusterId || !ctx.clusterKey) {
    ctx.setLastSyncError("clusterKey/clusterId not configured; peer sync skipped");
    return { peersReached: 0, applied: 0 };
  }

  let peers: string[];
  try {
    peers = await ctx.resolvePeers();
  } catch (error) {
    ctx.setLastSyncError(error instanceof Error ? error.message : String(error));
    return { peersReached: 0, applied: 0 };
  }

  let peersReached = 0;
  let applied = 0;
  let lastErr: string | null = null;
  const nowMs = ctx.now();
  const manifest = ctx.getManifestRef();

  for (const base of peers) {
    if (ctx.isStopped()) break;
    const cleanBase = base.replace(/\/$/, "");
    try {
      const manifestTarget = "/internal/profile/manifest";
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
        MAX_MANIFEST_BYTES,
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
        ctx.log("warn", `[profile-sync] ${lastErr}`);
        continue;
      }

      let remote: ProfileManifest;
      try {
        remote = JSON.parse(decodeStrictUtf8Buffer(res.body)) as ProfileManifest;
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

      const downloadedFiles = new Map<string, { entry: ProfileManifestEntry; content: string }>();
      const pendingDeletes: ProfileManifestEntry[] = [];
      const rawEntries = Object.entries(remote.entries);
      if (rawEntries.length > MAX_REMOTE_MANIFEST_ENTRIES) {
        lastErr = `remote manifest from ${cleanBase} exceeded ${MAX_REMOTE_MANIFEST_ENTRIES} entries; truncating`;
        ctx.log("warn", `[profile-sync] ${lastErr}`);
      }
      const boundedEntries = rawEntries.slice(0, MAX_REMOTE_MANIFEST_ENTRIES);
      const tombstoneCutoff = nowMs - ctx.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
      const baseActiveCount = ctx.activeEntryCount();
      let deletableLocalCount = 0;
      for (const [rawKey, remoteEntry] of boundedEntries) {
        const relPath = validateProfileRelativePath(rawKey);
        if (!relPath || !remoteEntry?.deleted) continue;
        if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) continue;
        const localSnapshot = Object.hasOwn(manifest.entries, relPath)
          ? manifest.entries[relPath]
          : undefined;
        if (localSnapshot && !localSnapshot.deleted && remoteEntry.updatedAtMs > localSnapshot.updatedAtMs) {
          deletableLocalCount += 1;
        }
      }
      let projectedAdded = 0;
      let batchBytes = 0;

      for (const [rawKey, remoteEntry] of boundedEntries) {
        if (ctx.isStopped()) break;
        try {
          const relPath = validateProfileRelativePath(rawKey);
          if (!relPath || !remoteEntry) continue;
          if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) {
            lastErr = `rejected out-of-range timestamp for ${relPath}`;
            ctx.log("warn", `[profile-sync] ${lastErr} from ${cleanBase}`);
            continue;
          }

          const normalizedRemote: ProfileManifestEntry = {
            relativePath: relPath,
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

          const localSnapshot = Object.hasOwn(manifest.entries, relPath)
            ? manifest.entries[relPath]
            : undefined;
          if (!isRemoteEntryNewer(localSnapshot, normalizedRemote)) continue;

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
            lastErr = `skipping ${relPath}: missing/invalid sha256`;
            continue;
          }
          if (normalizedRemote.bytes < 0 || normalizedRemote.bytes > MAX_PROFILE_FILE_BYTES) {
            lastErr = `skipping ${relPath}: advertised bytes (${normalizedRemote.bytes}) exceeds cap`;
            continue;
          }
          if ((!localSnapshot || localSnapshot.deleted) && baseActiveCount - deletableLocalCount + projectedAdded >= MAX_PROFILE_ENTRIES) {
            lastErr = `max profile entries (${MAX_PROFILE_ENTRIES}) reached; skipping download of ${relPath}`;
            continue;
          }
          if (downloadedFiles.size >= MAX_SYNC_BATCH_FILES || batchBytes >= MAX_SYNC_BUFFER_BYTES) {
            lastErr = `profile sync batch cap reached (${downloadedFiles.size} files, ${batchBytes} bytes)`;
            break;
          }

          const fileTarget = `/internal/profile/file?path=${encodeURIComponent(relPath)}`;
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
            MAX_PROFILE_FILE_BYTES,
            3_000,
            fileAuth.headers
          );
          if (!fileRes || fileRes.status !== 200) {
            lastErr = `file fetch failed for ${relPath} (${fileRes ? fileRes.status : "unreachable"})`;
            continue;
          }

          const fileSig = String(fileRes.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, fileAuth.reqNonce, fileRes.status, fileRes.body, fileSig)) {
            lastErr = `file signature verification failed for ${relPath}`;
            ctx.log("warn", `[profile-sync] ${lastErr}`);
            continue;
          }

          const content = decodeStrictUtf8Buffer(fileRes.body);
          const contentBytes = Buffer.byteLength(content, "utf8");
          if (contentBytes > MAX_PROFILE_FILE_BYTES) {
            lastErr = `file ${relPath} exceeds byte cap`;
            continue;
          }
          if (batchBytes + contentBytes > MAX_SYNC_BUFFER_BYTES) {
            lastErr = `profile sync batch buffer cap (${MAX_SYNC_BUFFER_BYTES} bytes) exceeded`;
            break;
          }
          const actualSha = sha256Utf8(content);
          if (actualSha !== normalizedRemote.sha256) {
            lastErr = `sha256 mismatch for ${relPath} from ${cleanBase}`;
            ctx.log("warn", `[profile-sync] ${lastErr}`);
            continue;
          }

          if (!localSnapshot || localSnapshot.deleted) {
            projectedAdded += 1;
          }
          batchBytes += contentBytes;
          downloadedFiles.set(relPath, {
            entry: {
              ...normalizedRemote,
              sha256: actualSha,
              bytes: contentBytes
            },
            content
          });
        } catch (entryErr) {
          lastErr = `failed fetching ${rawKey}: ${entryErr instanceof Error ? entryErr.message : String(entryErr)}`;
        }
      }

      if (downloadedFiles.size > 0 || pendingDeletes.length > 0) {
        const peerApplied = await ctx.mutex.runExclusive(async () => {
          let dirty = false;
          let count = 0;

          try {
            for (const delEntry of pendingDeletes) {
              try {
                const relPath = delEntry.relativePath;
                const current = Object.hasOwn(manifest.entries, relPath)
                  ? manifest.entries[relPath]
                  : undefined;
                if (!isRemoteEntryNewer(current, delEntry)) continue;
                const absPath = resolveSafeProfilePath(ctx.profileDir, relPath);
                if (!findProfileCaseCollision(manifest.entries, relPath)) {
                  await assertNoSymlinkInside(absPath, ctx.profileDir);
                  await safeUnlink(absPath);
                  await pruneEmptyDirs(path.dirname(absPath), ctx.profileDir);
                }
                ctx.deleteFileHashCache(relPath);
                manifest.entries[relPath] = delEntry;
                manifest.updatedAtMs = Math.max(manifest.updatedAtMs, delEntry.updatedAtMs);
                dirty = true;
                count += 1;
              } catch (err) {
                lastErr = `delete commit failed for ${delEntry.relativePath}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }

            for (const [relPath, { entry, content }] of downloadedFiles.entries()) {
              try {
                const current = Object.hasOwn(manifest.entries, relPath)
                  ? manifest.entries[relPath]
                  : undefined;
                if (!isRemoteEntryNewer(current, entry)) continue;
                if ((!current || current.deleted) && ctx.activeEntryCount() >= MAX_PROFILE_ENTRIES) {
                  lastErr = `max profile entries (${MAX_PROFILE_ENTRIES}) reached`;
                  continue;
                }
                if (findProfileCaseCollision(manifest.entries, relPath)) {
                  lastErr = `case-variant collision for ${relPath}`;
                  continue;
                }
                const absPath = resolveSafeProfilePath(ctx.profileDir, relPath);
                await assertNoSymlinkInside(absPath, ctx.profileDir);
                await atomicWriteUtf8(absPath, content);
                ctx.deleteFileHashCache(relPath);
                manifest.entries[relPath] = entry;
                manifest.updatedAtMs = Math.max(manifest.updatedAtMs, entry.updatedAtMs);
                dirty = true;
                count += 1;
              } catch (err) {
                lastErr = `write commit failed for ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          } finally {
            if (dirty) {
              await ctx.saveManifestLocked();
            }
          }
          return count;
        });
        applied += peerApplied;
      }
    } catch (peerErr) {
      lastErr = `peer ${cleanBase} sync error: ${peerErr instanceof Error ? peerErr.message : String(peerErr)}`;
      ctx.log("warn", `[profile-sync] ${lastErr}`);
    }
  }

  if (applied > 0) {
    ctx.log("info", `[profile-sync] applied ${applied} profile update(s) from ${peersReached} peer(s)`);
  }

  ctx.setLastSyncState({
    lastSyncAt: new Date(ctx.now()).toISOString(),
    lastSyncPeersReached: peersReached,
    lastSyncApplied: applied,
    lastSyncError: lastErr
  });
  return { peersReached, applied };
}

export async function serveProfilePeerHttp(
  ctx: ProfilePeerSyncContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  if (!url.pathname.startsWith("/internal/profile/")) return false;

  const requestTarget = url.pathname + url.search;
  const auth = verifyPeerAuthRequest(req, requestTarget, ctx.clusterId, ctx.clusterKey);
  if (!auth.ok) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "unauthorized_peer" }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/internal/profile/manifest") {
    const manifest = await ctx.getManifestCopy();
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

  if (req.method === "GET" && url.pathname === "/internal/profile/file") {
    const rawPath = url.searchParams.get("path") || "";
    const relPath = validateProfileRelativePath(rawPath);
    if (!relPath) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "invalid_profile_path" }));
      return true;
    }
    await ctx.reconcileLocalDisk(false);
    const manifest = ctx.getManifestRef();
    const entry = Object.hasOwn(manifest.entries, relPath)
      ? manifest.entries[relPath]
      : undefined;
    if (!entry || entry.deleted) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
      return true;
    }
    try {
      const abs = resolveSafeProfilePath(ctx.profileDir, relPath);
      const content = await readBoundedUtf8File(abs, ctx.profileDir, MAX_PROFILE_FILE_BYTES);
      const sig = signPeerResponse(ctx.clusterId!, ctx.clusterKey!, auth.reqNonce, 200, content);
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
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

  if (req.method === "POST" && url.pathname === "/internal/profile/notify") {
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

    const synced = await ctx.handleNotify();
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

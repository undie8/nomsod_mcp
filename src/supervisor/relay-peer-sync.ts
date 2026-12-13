import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import {
  validateRelayId,
  type RelayManifest,
  type RelayManifestEntry,
  type RelayRecord
} from "../shared/relay-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import { validateRelayConfig } from "./relay-http.js";

export interface RelayPeerSyncContext {
  storeDir: string;
  nodeName: string;
  clusterId: string;
  clusterKey: string;
  mutex: AsyncMutex;
  resolvePeers?: () => Promise<string[]>;
  isStopped: () => boolean;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
  getManifest: () => RelayManifest;
  recordPath: (id: string) => string;
  countActiveRelaysLocked: () => number;
  saveManifestLocked: () => Promise<void>;
  reconcileLocalFilesLocked: () => Promise<void>;
  deleteRuntimeDelivery: (id: string) => void;
  triggerSyncWithPeers: () => void;
  maxRecordBytes: number;
  maxManifestBytes: number;
  maxManifestEntries: number;
  maxRelays: number;
  tombstoneRetentionMs: number;
}

export async function notifyRelayPeers(ctx: RelayPeerSyncContext): Promise<number> {
  if (ctx.isStopped() || !ctx.resolvePeers || !ctx.clusterId || !ctx.clusterKey) return 0;
  let peers: string[];
  try {
    peers = await ctx.resolvePeers();
  } catch {
    return 0;
  }
  if (peers.length === 0) return 0;
  const target = "/internal/relays/notify";
  let reached = 0;
  await Promise.all(
    peers.map(async peer => {
      try {
        const cleanBase = peer.replace(/\/+$/, "");
        const { headers, reqNonce } = createPeerRequestAuth(
          ctx.clusterId,
          ctx.clusterKey,
          "POST",
          cleanBase,
          target
        );
        const resp = await httpRequestBuffer(`${cleanBase}${target}`, "POST", 16 * 1024, 4_000, headers);
        if (!resp || resp.status < 200 || resp.status >= 300) return;
        const sig = String(resp.headers["x-nomsod-peer-sig"] || "");
        if (verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, reqNonce, resp.status, resp.body, sig)) {
          reached += 1;
        }
      } catch {
        // Best-effort peer notify
      }
    })
  );
  return reached;
}

export async function pullRelaysFromPeer(
  ctx: RelayPeerSyncContext,
  peerBase: string
): Promise<{ reached: boolean; applied: number }> {
  const cleanBase = peerBase.replace(/\/+$/, "");
  const target = "/internal/relays/manifest";
  const { headers, reqNonce } = createPeerRequestAuth(ctx.clusterId, ctx.clusterKey, "GET", cleanBase, target);
  const resp = await httpRequestBuffer(`${cleanBase}${target}`, "GET", ctx.maxManifestBytes, 5_000, headers);
  if (!resp || resp.status !== 200) return { reached: false, applied: 0 };
  const sig = String(resp.headers["x-nomsod-peer-sig"] || "");
  if (!verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, reqNonce, resp.status, resp.body, sig)) {
    throw new Error("Invalid peer signature on relay manifest");
  }
  const rawManifest = decodeStrictUtf8Buffer(resp.body);
  const remote = JSON.parse(rawManifest) as RelayManifest;
  if (!remote || remote.version !== 1 || !remote.entries || typeof remote.entries !== "object") {
    return { reached: false, applied: 0 };
  }

  const localSnapshot = await ctx.mutex.runExclusive(async () => ({
    ...ctx.getManifest().entries
  }));
  const manifest = ctx.getManifest();
  let applied = 0;
  const remoteEntries = Object.entries(remote.entries).slice(0, ctx.maxManifestEntries);
  const nowMs = ctx.now();
  const tombstoneCutoff = nowMs - ctx.tombstoneRetentionMs;

  for (const [rawId, rEntry] of remoteEntries) {
    if (ctx.isStopped()) break;
    if (!rEntry || typeof rEntry !== "object") continue;
    let id: string;
    try {
      id = validateRelayId(rawId);
    } catch {
      continue;
    }
    if (!isValidRemoteTimestamp(rEntry.updatedAtMs, nowMs)) continue;

    const normalizedRemote: RelayManifestEntry = {
      id,
      sha256: typeof rEntry.sha256 === "string" ? rEntry.sha256 : "",
      bytes:
        typeof rEntry.bytes === "number" && Number.isFinite(rEntry.bytes) && rEntry.bytes >= 0
          ? Math.trunc(rEntry.bytes)
          : 0,
      updatedAtMs: Math.trunc(rEntry.updatedAtMs),
      originNode:
        typeof rEntry.originNode === "string" && rEntry.originNode.trim().length > 0
          ? rEntry.originNode.trim()
          : typeof remote.nodeName === "string" && remote.nodeName.trim().length > 0
            ? remote.nodeName.trim()
            : "peer",
      ...(rEntry.deleted ? { deleted: true } : {})
    };

    const local = Object.hasOwn(localSnapshot, id)
      ? localSnapshot[id]
      : undefined;
    if (!isRemoteManifestEntryNewer(local, normalizedRemote)) continue;

    if (normalizedRemote.deleted) {
      const hasActiveLocal = Boolean(local && !local.deleted);
      if (!hasActiveLocal && normalizedRemote.updatedAtMs < tombstoneCutoff) {
        continue;
      }
      const didApply = await ctx.mutex.runExclusive(async () => {
        const cur = Object.hasOwn(manifest.entries, id)
          ? manifest.entries[id]
          : undefined;
        if (!isRemoteManifestEntryNewer(cur, normalizedRemote)) return false;
        const curActive = Boolean(cur && !cur.deleted);
        if (!curActive && normalizedRemote.updatedAtMs < tombstoneCutoff) {
          return false;
        }
        const filePath = ctx.recordPath(id);
        await assertNoSymlinkInside(filePath, ctx.storeDir);
        await safeUnlink(filePath);
        ctx.deleteRuntimeDelivery(id);
        manifest.entries[id] = {
          id,
          sha256: "",
          bytes: 0,
          updatedAtMs: normalizedRemote.updatedAtMs,
          originNode: normalizedRemote.originNode,
          deleted: true
        };
        manifest.updatedAtMs = Math.max(manifest.updatedAtMs, normalizedRemote.updatedAtMs);
        await ctx.saveManifestLocked();
        return true;
      });
      if (didApply) applied += 1;
      continue;
    }

    if (!SHA256_HEX_RE.test(normalizedRemote.sha256)) continue;
    try {
      const fTarget = `/internal/relays/file?id=${encodeURIComponent(id)}`;
      const { headers: fHeaders, reqNonce: fNonce } = createPeerRequestAuth(
        ctx.clusterId,
        ctx.clusterKey,
        "GET",
        cleanBase,
        fTarget
      );
      const fResp = await httpRequestBuffer(`${cleanBase}${fTarget}`, "GET", ctx.maxRecordBytes, 5_000, fHeaders);
      if (!fResp || fResp.status !== 200) continue;
      const fSig = String(fResp.headers["x-nomsod-peer-sig"] || "");
      if (!verifyPeerResponseSig(ctx.clusterId, ctx.clusterKey, fNonce, fResp.status, fResp.body, fSig)) {
        continue;
      }
      const rawRecord = decodeStrictUtf8Buffer(fResp.body);
      if (sha256Utf8(rawRecord) !== normalizedRemote.sha256) continue;
      const parsed = JSON.parse(rawRecord) as RelayRecord;
      if (parsed.version !== 1 || parsed.id !== id) continue;
      validateRelayConfig(parsed.provider, parsed.config, parsed.headers);
      const didApply = await ctx.mutex.runExclusive(async () => {
        const cur = Object.hasOwn(manifest.entries, id)
          ? manifest.entries[id]
          : undefined;
        if (!isRemoteManifestEntryNewer(cur, normalizedRemote)) return false;
        const isNewActive = !cur || Boolean(cur.deleted);
        if (isNewActive && ctx.countActiveRelaysLocked() >= ctx.maxRelays) {
          return false;
        }
        const filePath = ctx.recordPath(id);
        await assertNoSymlinkInside(filePath, ctx.storeDir);
        await atomicWriteUtf8(filePath, rawRecord);
        manifest.entries[id] = {
          id,
          sha256: normalizedRemote.sha256,
          bytes: Buffer.byteLength(rawRecord, "utf8"),
          updatedAtMs: normalizedRemote.updatedAtMs,
          originNode: normalizedRemote.originNode
        };
        manifest.updatedAtMs = Math.max(manifest.updatedAtMs, normalizedRemote.updatedAtMs);
        await ctx.saveManifestLocked();
        return true;
      });
      if (didApply) applied += 1;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.log("warn", `relay sync entry "${id}" from ${cleanBase} skipped: ${msg}`);
      continue;
    }
  }

  if (applied > 0) {
    await ctx.mutex.runExclusive(async () => {
      await ctx.reconcileLocalFilesLocked();
    });
  }
  return { reached: true, applied };
}

export async function serveRelayPeerHttp(
  ctx: RelayPeerSyncContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  if (!url.pathname.startsWith("/internal/relays/")) return false;
  if (!ctx.clusterKey) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "cluster_key_not_configured" }));
    return true;
  }

  const sendSignedJson = (status: number, bodyText: string, reqNonce: string) => {
    const sig = signPeerResponse(ctx.clusterId, ctx.clusterKey, reqNonce, status, bodyText);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-nomsod-peer-sig": sig
    });
    res.end(bodyText);
  };

  if (req.method === "GET" && url.pathname === "/internal/relays/manifest") {
    const target = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(req, target, ctx.clusterId, ctx.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }
    const manifestJson = ctx.mutex
      ? await ctx.mutex.runExclusive(async () => JSON.stringify(ctx.getManifest()))
      : JSON.stringify(ctx.getManifest());
    sendSignedJson(200, manifestJson, auth.reqNonce);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/internal/relays/file") {
    const target = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(req, target, ctx.clusterId, ctx.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }
    const rawId = url.searchParams.get("id") || "";
    let id: string;
    try {
      id = validateRelayId(rawId);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_id" }));
      return true;
    }
    try {
      const filePath = ctx.recordPath(id);
      await assertNoSymlinkInside(filePath, ctx.storeDir);
      const raw = await readBoundedUtf8File(filePath, ctx.storeDir, ctx.maxRecordBytes);
      sendSignedJson(200, raw, auth.reqNonce);
    } catch {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/internal/relays/notify") {
    const target = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(req, target, ctx.clusterId, ctx.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }
    ctx.triggerSyncWithPeers();
    sendSignedJson(200, JSON.stringify({ ok: true }), auth.reqNonce);
    return true;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
  return true;
}

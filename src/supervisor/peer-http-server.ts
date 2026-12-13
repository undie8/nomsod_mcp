import http from "node:http";
import { URL } from "node:url";
import type { AgentHub } from "../gateway/agent-hub.js";
import type { OAuthService } from "../gateway/oauth.js";
import type { DeviceRegistry } from "../gateway/registry.js";
import type { ClusterSecretsStore } from "./cluster-secrets-store.js";
import {
  HEALTH_NONCE_RE,
  normalizeSocketHostPort,
  signPeerHealthProof,
  signPeerResponse,
  verifyPeerAuthHeaders,
  verifyPeerAuthRequest
} from "./cluster-sync-utils.js";
import { serveDistribution } from "./distribution.js";
import type { EnrollmentService } from "./enrollment.js";
import type { ClusterMemoryStore } from "./memory-store.js";
import type { ClusterProfileStore } from "./profile-store.js";
import type { ClusterRelayStore } from "./relay-store.js";
import type { ClusterSessionStore } from "./session-store.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import type { ClusterSshTargetStore } from "./ssh-target-store.js";
import { parseJsonObjectBody, readRawBody, sendJson } from "./supervisor-helpers.js";
import type { SupportSessionStore } from "./support-sessions.js";
import type { TempMediaStore } from "./temp-media.js";
import type { ClusterUpstreamMcpStore } from "./upstream-mcp-store.js";

export const OAUTH_REVOCATION_DEFAULT_PAGE_LIMIT = 5_000;
export const OAUTH_REVOCATION_MAX_PAGE_LIMIT = 5_000;
export const OAUTH_REVOCATION_MAX_SYNC_PAGES = 64;

export interface OAuthRevocationPage {
  revocations: Record<string, number>;
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  hasMore: boolean;
}

export function sliceOAuthRevocationPage(
  all: Record<string, number>,
  rawOffset?: unknown,
  rawLimit?: unknown
): OAuthRevocationPage {
  const keys = Object.keys(all).sort();
  const total = keys.length;
  const parsedOffset = Number(rawOffset);
  const offset =
    Number.isFinite(parsedOffset) && parsedOffset > 0
      ? Math.min(Math.floor(parsedOffset), total)
      : 0;
  const parsedLimit = Number(rawLimit);
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(Math.floor(parsedLimit), OAUTH_REVOCATION_MAX_PAGE_LIMIT)
      : OAUTH_REVOCATION_DEFAULT_PAGE_LIMIT;
  const end = Math.min(offset + limit, total);
  const revocations: Record<string, number> = {};
  for (let i = offset; i < end; i++) {
    const key = keys[i];
    revocations[key] = all[key];
  }
  const hasMore = end < total;
  return {
    revocations,
    total,
    offset,
    limit,
    nextOffset: hasMore ? end : null,
    hasMore
  };
}

export type PeerJsonRequesterLike = (
  peer: string,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
  timeoutMs?: number,
  maxBytes?: number
) => Promise<{ status: number; json?: unknown } | null>;

export async function pullOAuthRevocationsFromPeer(options: {
  peer: string;
  peerJsonRequest: PeerJsonRequesterLike;
  mergeRevokedTokens: (revocations: unknown) => Promise<number>;
  initialOffset?: number;
  pageLimit?: number;
  maxPages?: number;
  timeoutMs?: number;
  maxBytes?: number;
  onHttpError?: (status: number, offset: number) => void;
}): Promise<{ pagesFetched: number; applied: number; truncated: boolean }> {
  const pageLimit = Math.max(
    1,
    Math.min(
      Math.floor(options.pageLimit ?? OAUTH_REVOCATION_DEFAULT_PAGE_LIMIT),
      OAUTH_REVOCATION_MAX_PAGE_LIMIT
    )
  );
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? OAUTH_REVOCATION_MAX_SYNC_PAGES));
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  let offset = Math.max(0, Math.floor(options.initialOffset ?? 0));
  let pagesFetched = 0;
  let applied = 0;
  let truncated = false;

  for (let page = 0; page < maxPages; page++) {
    const res = await options.peerJsonRequest(
      options.peer,
      "GET",
      `/internal/oauth/revocations?offset=${offset}&limit=${pageLimit}`,
      undefined,
      timeoutMs,
      maxBytes
    );
    if (!res) break;
    if (
      res.status < 200 ||
      res.status >= 300 ||
      !res.json ||
      typeof res.json !== "object" ||
      Array.isArray(res.json)
    ) {
      options.onHttpError?.(res.status, offset);
      break;
    }
    const payload = res.json as Record<string, unknown>;
    pagesFetched += 1;
    if (payload.revocations) {
      applied += await options.mergeRevokedTokens(payload.revocations);
    }
    const hasMore = payload.hasMore === true;
    const nextOffset =
      typeof payload.nextOffset === "number" && Number.isFinite(payload.nextOffset)
        ? Math.floor(payload.nextOffset)
        : null;
    if (!hasMore || nextOffset === null || nextOffset <= offset) {
      break;
    }
    if (page + 1 >= maxPages) {
      truncated = true;
      break;
    }
    offset = nextOffset;
  }

  return { pagesFetched, applied, truncated };
}

export interface PeerUpdateCoordinatorLike {
  servePeerHttp: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>;
}

export interface PeerHttpServerDeps {
  root: string;
  version: string;
  clusterId: string;
  clusterKey: string;
  nodeName: string;
  getLocalTunnelReady: () => boolean;
  getLocalDeviceId: () => string | undefined;
  deviceIds: () => string[];
  syncSupportSessionsWithPeers: () => Promise<unknown>;
  hub: Pick<
    AgentHub,
    | "id"
    | "listDevices"
    | "hasDevice"
    | "isSupportGuestDevice"
    | "request"
    | "endSupportDevice"
    | "updateSupportDeviceLabel"
    | "handleUpgrade"
  >;
  registry: Pick<DeviceRegistry, "listRecords">;
  tempMedia: Pick<TempMediaStore, "serveHttp">;
  profileStore: Pick<ClusterProfileStore, "servePeerHttp" | "status">;
  sessionStore: Pick<ClusterSessionStore, "servePeerHttp" | "status">;
  memoryStore: Pick<ClusterMemoryStore, "servePeerHttp" | "status">;
  sshMeshStore: Pick<ClusterSshMeshStore, "servePeerHttp" | "status">;
  sshTargetStore: Pick<ClusterSshTargetStore, "servePeerHttp" | "status">;
  upstreamMcpStore: Pick<ClusterUpstreamMcpStore, "servePeerHttp" | "status">;
  relayStore: Pick<ClusterRelayStore, "servePeerHttp" | "status">;
  clusterSecretsStore: Pick<ClusterSecretsStore, "servePeerHttp" | "status">;
  enrollment: Pick<EnrollmentService, "servePeerHttp">;
  updateCoordinator?: PeerUpdateCoordinatorLike;
  oauth?: Pick<OAuthService, "exportRevokedTokens" | "mergeRevokedTokens">;
  supportSessions: Pick<
    SupportSessionStore,
    | "exportRecords"
    | "mergePeerRecords"
    | "listSessions"
    | "findByRedeemToken"
    | "redeemSession"
    | "revokeSession"
  >;
}

export function createPeerHttpServer(deps: PeerHttpServerDeps): http.Server {
  const {
    root,
    version,
    clusterId,
    clusterKey,
    nodeName,
    getLocalTunnelReady,
    getLocalDeviceId,
    deviceIds,
    syncSupportSessionsWithPeers,
    hub,
    registry,
    tempMedia,
    profileStore,
    sessionStore,
    memoryStore,
    sshMeshStore,
    sshTargetStore,
    upstreamMcpStore,
    relayStore,
    clusterSecretsStore,
    enrollment,
    updateCoordinator,
    oauth,
    supportSessions
  } = deps;

  const peerServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        const nonce = (url.searchParams.get("nonce") || "").trim();
        const body = JSON.stringify({
          ok: true,
          service: "nomsod-peer",
          version,
          clusterId,
          gatewayNode: nodeName,
          connectedDevices: hub.listDevices().filter(d => !d.isSupportGuest).length,
          hubId: hub.id,
          deviceIds: deviceIds(),
          tunnelReady: getLocalTunnelReady()
        });
        const headers: Record<string, string> = {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        };
        const responderHostPort = normalizeSocketHostPort(
          req.socket?.localAddress,
          req.socket?.localPort
        );
        if (HEALTH_NONCE_RE.test(nonce) && clusterKey && responderHostPort) {
          headers["x-nomsod-peer-proof"] = signPeerHealthProof(
            clusterId,
            clusterKey,
            nonce,
            responderHostPort,
            body
          );
        }
        res.writeHead(200, headers);
        res.end(body);
        return;
      }

      if (await serveDistribution(req, res, url, root)) return;

      if (await tempMedia.serveHttp(req, res, url)) return;

      if (await profileStore.servePeerHttp(req, res, url)) return;

      if (await sessionStore.servePeerHttp(req, res, url)) return;

      if (await memoryStore.servePeerHttp(req, res, url)) return;

      if (await sshMeshStore.servePeerHttp(req, res, url)) return;

      if (await sshTargetStore.servePeerHttp(req, res, url)) return;

      if (await upstreamMcpStore.servePeerHttp(req, res, url)) return;

      if (await relayStore.servePeerHttp(req, res, url)) return;

      if (await clusterSecretsStore.servePeerHttp(req, res, url)) return;

      if (await enrollment.servePeerHttp(req, res, url)) return;

      if (updateCoordinator && (await updateCoordinator.servePeerHttp(req, res, url))) return;

      if (
        url.pathname.startsWith("/internal/support/") ||
        url.pathname === "/internal/devices/inventory" ||
        url.pathname === "/internal/sync/digest" ||
        url.pathname === "/internal/oauth/revocations"
      ) {
        if (!clusterKey) {
          sendJson(res, 503, { error: "cluster_key_unavailable" });
          return;
        }
        const requestTarget = url.pathname + url.search;
        const preAuth = verifyPeerAuthHeaders(req, requestTarget, clusterId, clusterKey);
        if (!preAuth.ok) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const maxPostBytes =
          url.pathname === "/internal/support/request"
            ? 20 * 1024 * 1024
            : url.pathname === "/internal/support/sync"
              ? 4 * 1024 * 1024
              : url.pathname === "/internal/oauth/revocations"
                ? 1024 * 1024
                : 32 * 1024;
        const rawBody = req.method === "POST" ? await readRawBody(req, maxPostBytes) : undefined;
        const auth = verifyPeerAuthRequest(req, requestTarget, clusterId, clusterKey, rawBody);
        if (!auth.ok) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const sendSignedPeer = (status: number, value: unknown): void => {
          const bodyStr = JSON.stringify(value);
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, status, bodyStr);
          res.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-nomsod-peer-sig": sig
          });
          res.end(bodyStr);
        };

        if (req.method === "GET" && url.pathname === "/internal/support/sessions") {
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            records: supportSessions.exportRecords()
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/sync") {
          const body = parseJsonObjectBody(rawBody ?? Buffer.alloc(0));
          const merged = await supportSessions.mergePeerRecords(body.records);
          for (const revokedDeviceId of merged.newlyRevokedDeviceIds) {
            void hub.endSupportDevice(revokedDeviceId, "revoked_via_peer_sync");
          }
          if (merged.applied > 0) {
            for (const rec of supportSessions.listSessions()) {
              if (rec.status !== "revoked") {
                hub.updateSupportDeviceLabel(rec.deviceId, rec.label);
              }
            }
          }
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            applied: merged.applied,
            records: supportSessions.exportRecords()
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/redeem") {
          const body = parseJsonObjectBody(rawBody ?? Buffer.alloc(0));
          const rawToken = typeof body.redeemToken === "string" ? body.redeemToken : "";
          if (!rawToken) {
            sendSignedPeer(400, { ok: false, error: "missing_redeem_token" });
            return;
          }
          const candidate = supportSessions.findByRedeemToken(rawToken);
          if (!candidate) {
            sendSignedPeer(404, { ok: false, error: "session_not_found" });
            return;
          }
          if (candidate.originNode !== nodeName) {
            sendSignedPeer(404, { ok: false, error: "wrong_origin_node" });
            return;
          }
          const redeemed = await supportSessions.redeemSession(rawToken);
          if (!redeemed.ok) {
            sendSignedPeer(401, redeemed);
            return;
          }
          void syncSupportSessionsWithPeers();
          sendSignedPeer(200, redeemed);
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/support/devices") {
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            devices: hub.listDevices().filter(d => d.isSupportGuest)
          });
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/sync/digest") {
          const profileSt = profileStore.status();
          const sessionsSt = sessionStore.status();
          const memoriesSt = memoryStore.status();
          const sshMeshSt = sshMeshStore.status();
          const sshTargetsSt = sshTargetStore.status();
          const upstreamMcpsSt = upstreamMcpStore.status();
          const relaysSt = relayStore.status();
          const secretsSt = clusterSecretsStore.status();
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            clusterId,
            version,
            generatedAtMs: Date.now(),
            stores: {
              profile: {
                count: profileSt.skillCount,
                lastSyncAt: profileSt.lastSyncAt,
                lastSyncError: profileSt.lastSyncError
              },
              sessions: {
                count: sessionsSt.totalSessions,
                active: sessionsSt.activeSessions,
                lastSyncAt: sessionsSt.lastSyncAt,
                lastSyncError: sessionsSt.lastSyncError
              },
              memories: {
                count: memoriesSt.totalMemories,
                lastSyncAt: memoriesSt.lastSyncAt,
                lastSyncError: memoriesSt.lastSyncError
              },
              sshMesh: {
                count: sshMeshSt.activeNodes,
                revoked: sshMeshSt.revokedNodes,
                lastSyncAt: sshMeshSt.lastSyncAt,
                lastSyncError: sshMeshSt.lastSyncError
              },
              sshTargets: {
                count: sshTargetsSt.totalTargets,
                online: sshTargetsSt.onlineTargets,
                lastSyncAt: sshTargetsSt.lastSyncAt,
                lastSyncError: sshTargetsSt.lastSyncError
              },
              upstreamMcps: {
                count: upstreamMcpsSt.totalMcps,
                enabled: upstreamMcpsSt.enabledMcps,
                lastSyncAt: upstreamMcpsSt.lastSyncAt,
                lastSyncError: upstreamMcpsSt.lastSyncError
              },
              relays: {
                count: relaysSt.totalRelays,
                enabled: relaysSt.enabledRelays,
                lastSyncAt: relaysSt.lastSyncAt,
                lastSyncError: relaysSt.lastSyncError
              },
              secrets: {
                count: secretsSt.totalSecrets,
                lastSyncAt: secretsSt.lastSyncAt,
                lastSyncError: secretsSt.lastSyncError
              }
            }
          });
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/devices/inventory") {
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            localDeviceId: getLocalDeviceId(),
            version,
            liveDevices: hub.listDevices().filter(d => !d.isSupportGuest),
            knownDevices: registry.listRecords().map(r => ({
              deviceId: r.deviceId,
              firstPairedAt: r.firstPairedAt,
              lastSeenAt: r.lastSeenAt,
              nodeRole: r.nodeRole,
              lastDescriptor: r.lastDescriptor
            }))
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/request") {
          const body = parseJsonObjectBody(rawBody ?? Buffer.alloc(0));
          const targetDeviceId = String(body.deviceId || "");
          const method = String(body.method || "");
          const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
          if (!targetDeviceId || !hub.hasDevice(targetDeviceId) || !hub.isSupportGuestDevice(targetDeviceId)) {
            sendSignedPeer(404, { ok: false, error: "device_not_local" });
            return;
          }
          try {
            const result = await hub.request(targetDeviceId, method, body.params, timeoutMs);
            sendSignedPeer(200, { ok: true, result });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            sendSignedPeer(500, { ok: false, error: message });
          }
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/oauth/revocations") {
          if (!oauth) {
            sendSignedPeer(503, { ok: false, error: "oauth_unavailable" });
            return;
          }
          const page = sliceOAuthRevocationPage(
            oauth.exportRevokedTokens(),
            url.searchParams.get("offset") ?? undefined,
            url.searchParams.get("limit") ?? undefined
          );
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            ...page
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/oauth/revocations") {
          if (!oauth) {
            sendSignedPeer(503, { ok: false, error: "oauth_unavailable" });
            return;
          }
          const body = parseJsonObjectBody(rawBody ?? Buffer.alloc(0));
          const applied = await oauth.mergeRevokedTokens(body.revocations);
          const page = sliceOAuthRevocationPage(
            oauth.exportRevokedTokens(),
            url.searchParams.get("offset") ?? undefined,
            url.searchParams.get("limit") ?? undefined
          );
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            applied,
            ...page
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/end") {
          const body = parseJsonObjectBody(rawBody ?? Buffer.alloc(0));
          const target = String(body.sessionIdOrDeviceId || "");
          const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
          const revoked = target ? await supportSessions.revokeSession(target) : null;
          const targetDeviceId = revoked?.deviceId ?? (target.startsWith("support_") ? target : undefined);
          const disconnected = targetDeviceId ? await hub.endSupportDevice(targetDeviceId, reason) : false;
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            revoked: Boolean(revoked),
            sessionId: revoked?.sessionId,
            deviceId: targetDeviceId,
            disconnected
          });
          return;
        }

        sendSignedPeer(404, { error: "not_found" });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_peer_error" });
      } else {
        res.destroy();
      }
    }
  });

  peerServer.keepAliveTimeout = 10_000;
  peerServer.headersTimeout = 15_000;
  peerServer.requestTimeout = 330_000;

  peerServer.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/agent") {
      socket.destroy();
      return;
    }
    hub.handleUpgrade(req, socket, head);
  });

  return peerServer;
}

import http from "node:http";
import { URL } from "node:url";
import type { AgentHub } from "../gateway/agent-hub.js";
import type { OAuthService } from "../gateway/oauth.js";
import {
  DEFAULT_FANOUT_CAP,
  DEFAULT_FANOUT_CONCURRENCY,
  DEFAULT_FANOUT_INCLUDE,
  DEVICE_CATEGORIES,
  classifyDevice,
  isDeviceOnline,
  mapWithConcurrency,
  parseIncludeQueryParam,
  selectFanoutDevices
} from "../shared/device-visibility.js";
import type { SupportSessionRecord } from "../shared/support-types.js";
import { type ClusterMonitor, deviceSetHash } from "./cluster-consistency.js";
import type { ClusterDashboard } from "./dashboard.js";
import { serveDistribution } from "./distribution.js";
import type { EnrollmentService } from "./enrollment.js";
import type { PeerListener } from "./peer-listener.js";
import type { RuntimeManager } from "./runtime-manager.js";
import { sendJson } from "./supervisor-helpers.js";
import {
  type SupportRateLimiter,
  type SupportSessionStore,
  extractClientIp
} from "./support-sessions.js";
import type { TempMediaStore } from "./temp-media.js";

export interface PublicHttpServerDeps {
  root: string;
  version: string;
  clusterId: string;
  clusterKey: string;
  publicBase: string;
  getLocalTunnelReady: () => boolean;
  deviceIds: () => string[];
  resolveDistributionPeers: () => Promise<string[]>;
  syncSupportSessionsWithPeers: () => Promise<unknown>;
  renderSupportCmd: (redeemToken: string) => string;
  renderSupportRunPs1: (redeemToken: string, session: SupportSessionRecord) => string;
  getPeerPublicStatus: () => ReturnType<PeerListener["publicStatus"]>;
  hub: Pick<AgentHub, "id" | "listDevices" | "request" | "handleUpgrade">;
  oauth: Pick<OAuthService, "handle" | "isAuthorized" | "challenge" | "verifyBearerRequest">;
  dashboard: Pick<ClusterDashboard, "handle">;
  enrollment: Pick<EnrollmentService, "bootstrap">;
  tempMedia: Pick<TempMediaStore, "serveHttp">;
  runtimeManager: Pick<RuntimeManager, "status" | "proxy">;
  clusterMonitor: Pick<ClusterMonitor, "current">;
  supportRateLimiter: Pick<SupportRateLimiter, "allow">;
  supportSessions: Pick<SupportSessionStore, "findPendingByRedeemToken">;
}

export function createPublicHttpServer(deps: PublicHttpServerDeps): http.Server {
  const {
    root,
    version,
    clusterId,
    clusterKey,
    publicBase,
    getLocalTunnelReady,
    deviceIds,
    resolveDistributionPeers,
    syncSupportSessionsWithPeers,
    renderSupportCmd,
    renderSupportRunPs1,
    getPeerPublicStatus,
    hub,
    oauth,
    dashboard,
    enrollment,
    tempMedia,
    runtimeManager,
    clusterMonitor,
    supportRateLimiter,
    supportSessions
  } = deps;

  const publicServer = http.createServer(async (req, res) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      } catch {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers":
            "Authorization,Content-Type,MCP-Protocol-Version,Mcp-Method,Mcp-Name"
        });
        res.end();
        return;
      }

      if (await serveDistribution(req, res, url, root, resolveDistributionPeers)) return;

      if (await tempMedia.serveHttp(req, res, url, resolveDistributionPeers)) return;

      if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/support/")) {
        const supportSecurityHeaders: Record<string, string> = {
          "cache-control": "private, no-store, max-age=0",
          "x-content-type-options": "nosniff",
          "x-robots-tag": "noindex, nofollow",
          "referrer-policy": "no-referrer"
        };
        const clientIp = extractClientIp(req);
        if (!supportRateLimiter.allow(clientIp)) {
          res.writeHead(429, {
            ...supportSecurityHeaders,
            "content-type": "application/json; charset=utf-8",
            "retry-after": "60"
          });
          res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "rate_limited" }));
          return;
        }

        const match = url.pathname.match(/^\/support\/([^/]+)\/(NomsodSupport\.cmd|run\.ps1)$/);
        if (!match) {
          res.writeHead(404, {
            ...supportSecurityHeaders,
            "content-type": "application/json; charset=utf-8"
          });
          res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "not_found" }));
          return;
        }

        let redeemToken = "";
        try {
          redeemToken = decodeURIComponent(match[1]);
        } catch {
          res.writeHead(400, {
            ...supportSecurityHeaders,
            "content-type": "application/json; charset=utf-8"
          });
          res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "invalid_token" }));
          return;
        }
        const artifact = match[2];

        let pending = supportSessions.findPendingByRedeemToken(redeemToken);
        if (!pending && clusterKey) {
          await syncSupportSessionsWithPeers();
          pending = supportSessions.findPendingByRedeemToken(redeemToken);
        }

        if (!pending) {
          res.writeHead(404, {
            ...supportSecurityHeaders,
            "content-type": "text/plain; charset=utf-8"
          });
          res.end(req.method === "HEAD" ? undefined : "Invalid or expired support link.");
          return;
        }

        if (artifact === "NomsodSupport.cmd") {
          const body = renderSupportCmd(redeemToken);
          res.writeHead(200, {
            ...supportSecurityHeaders,
            "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="NomsodSupport.cmd"',
            "content-length": String(Buffer.byteLength(body, "utf8"))
          });
          res.end(req.method === "HEAD" ? undefined : body);
          return;
        }

        const body = renderSupportRunPs1(redeemToken, pending);
        res.writeHead(200, {
          ...supportSecurityHeaders,
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(Buffer.byteLength(body, "utf8"))
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      if (url.pathname === "/health") {
        const activeRuntime = runtimeManager.status().active;
        const healthy = Boolean(activeRuntime && activeRuntime.alive !== false);
        sendJson(res, healthy ? 200 : 503, {
          ok: healthy,
          service: "nomsod-supervisor",
          version,
          clusterId,
          supervisorPid: process.pid,
          connectedDevices: hub.listDevices().filter(d => !d.isSupportGuest).length,
          transport: "streamable-http-stateless",
          publicBase,
          runtime: activeRuntime,
          hubId: hub.id,
          deviceSetHash: deviceSetHash(deviceIds()),
          tunnelReady: getLocalTunnelReady(),
          peer: getPeerPublicStatus(),
          cluster: (({ consistent, missingDevices, drainRecommended, checkedAt, peers }) => ({
            consistent,
            missingDevices,
            drainRecommended,
            checkedAt,
            readyTunnelPeers: peers.filter(p => p.reachable && p.tunnelReady).length
          }))(clusterMonitor.current())
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/enroll/bootstrap") {
        const auth = String(req.headers.authorization || "");
        const match = auth.match(/^Bearer\s+(.+)$/i);
        if (!match) {
          sendJson(res, 401, { error: "invalid_enrollment_token" });
          return;
        }

        const platform = (url.searchParams.get("platform") || "").toLowerCase();
        const bundle = await enrollment.bootstrap(match[1], platform);
        if (!bundle) {
          sendJson(res, 401, { error: "invalid_or_expired_enrollment_token" });
          return;
        }

        sendJson(res, 200, bundle);
        return;
      }

      if (await oauth.handle(req, res, url)) return;

      if (await dashboard.handle(req, res, url)) return;

      if (url.pathname === "/devices" && req.method === "GET") {
        if (!(await oauth.isAuthorized(req))) {
          oauth.challenge(res);
          return;
        }
        const parsedInclude = parseIncludeQueryParam(url.searchParams, DEVICE_CATEGORIES);
        if (!parsedInclude.ok) {
          sendJson(res, 400, { ok: false, error: "invalid_include", invalidTokens: parsedInclude.invalidTokens });
          return;
        }
        const allDevices = hub.listDevices();
        const devices = parsedInclude.explicit
          ? allDevices.filter(d => parsedInclude.categories.has(classifyDevice(d)))
          : allDevices;
        sendJson(res, 200, { devices });
        return;
      }

      if (url.pathname === "/jobs" && req.method === "GET") {
        if (!(await oauth.isAuthorized(req))) {
          oauth.challenge(res);
          return;
        }
        const requestedDeviceId = (url.searchParams.get("deviceId") || "").trim();
        const allLocal = hub.listDevices();
        let devices: typeof allLocal;
        if (requestedDeviceId) {
          devices = allLocal.filter(
            d => d.deviceId === requestedDeviceId && isDeviceOnline(d) && classifyDevice(d) !== "ssh"
          );
        } else {
          const parsedInclude = parseIncludeQueryParam(url.searchParams, DEFAULT_FANOUT_INCLUDE);
          if (!parsedInclude.ok) {
            sendJson(res, 400, { ok: false, error: "invalid_include", invalidTokens: parsedInclude.invalidTokens });
            return;
          }
          const includeList = Array.from(parsedInclude.categories).filter(cat => cat !== "ssh");
          devices = includeList.length > 0
            ? selectFanoutDevices(allLocal, { include: includeList, cap: DEFAULT_FANOUT_CAP }).selected
            : [];
        }
        const results = await mapWithConcurrency(
          devices,
          DEFAULT_FANOUT_CONCURRENCY,
          async d => {
            try {
              const jobRes = (await hub.request(d.deviceId, "job.list", undefined, 3000)) as {
                jobs?: unknown[];
              };
              return { deviceId: d.deviceId, hostname: d.hostname, jobs: jobRes?.jobs || [] };
            } catch {
              return { deviceId: d.deviceId, hostname: d.hostname, jobs: [] };
            }
          }
        );
        sendJson(res, 200, { ok: true, devicesCount: devices.length, devices: results });
        return;
      }

      if (url.pathname === "/mcp") {
        const verified = await oauth.verifyBearerRequest(req);
        if (!verified) {
          oauth.challenge(res);
          return;
        }
        delete req.headers["x-nomsod-account-email"];
        delete req.headers["x-nomsod-token-key"];
        if (verified.email) {
          req.headers["x-nomsod-account-email"] = verified.email;
        }
        req.headers["x-nomsod-token-key"] = verified.tokenKey;
        runtimeManager.proxy(req, res);
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      console.error(
        `[supervisor] publicServer error: ${error instanceof Error ? error.message : String(error)}`
      );
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_server_error" });
      } else {
        res.destroy();
      }
    }
  });

  publicServer.on("upgrade", (req, socket, head) => {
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

  return publicServer;
}

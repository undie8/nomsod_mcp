import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { validateSessionId } from "./session-store.js";
import { readRecentAuditEntries } from "../gateway/audit-log.js";
import { readIncidentsSummary } from "../shared/incidents.js";
import {
  isSameOriginAction,
  renderDashboardPage,
  renderLoginPage,
  resolveRequestBaseUrl,
  sendHtml,
  sendJson
} from "./dashboard-html.js";
import { handleDashboardActionRoute } from "./dashboard-actions.js";
import {
  WorkersLauncherProbeCache,
  renderMainHomeLauncherHtml,
  sanitizeMainNextPath
} from "./dashboard-launcher.js";
import { handleMainMiniProxy } from "./dashboard-mini-proxy.js";
import { excludeMiniDevices } from "./mini-federation.js";
import type {
  DashboardBackupEntry,
  DashboardDeps,
  DashboardDeviceInventoryItem,
  DashboardDeviceJobs,
  DashboardInstallInvite,
  DashboardReleaseCockpit,
  DashboardRepoSyncResult,
  DashboardSupportCreateResult,
  DashboardSupportSessionSummary
} from "./dashboard-types.js";

export { isSameOriginAction } from "./dashboard-html.js";
export type {
  DashboardBackupEntry,
  DashboardDeps,
  DashboardDeviceInventoryItem,
  DashboardDeviceJobs,
  DashboardInstallInvite,
  DashboardReleaseCockpit,
  DashboardRepoSyncResult,
  DashboardSupportCreateResult,
  DashboardSupportSessionSummary
};

export const DEFAULT_OVERVIEW_SESSION_LIMIT = 50;
export const MAX_OVERVIEW_SESSION_LIMIT = 200;

export function parseOverviewSessionLimit(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_OVERVIEW_SESSION_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_OVERVIEW_SESSION_LIMIT;
  return Math.max(1, Math.min(MAX_OVERVIEW_SESSION_LIMIT, Math.trunc(parsed)));
}

interface WorkersTargetProbe {
  url: string;
  online: boolean;
  readyAccounts: number;
  idleAccounts: number;
  isLocal: boolean;
  order: number;
}

function probeWorkersTargetHealth(targetUrl: string, workersToken: string, timeoutMs = 1_200): Promise<{
  online: boolean;
  readyAccounts: number;
  idleAccounts: number;
}> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (online: boolean, readyAccounts = 0, idleAccounts = 0) => {
      if (!settled) {
        settled = true;
        resolve({ online, readyAccounts, idleAccounts });
      }
    };
    try {
      const base = new URL(targetUrl);
      const headers: Record<string, string> = {};
      if (workersToken) headers["x-workers-token"] = workersToken;
      const req = http.get(
        {
          hostname: base.hostname,
          port: base.port || 80,
          path: "/api/health",
          headers,
          timeout: timeoutMs
        },
        res => {
          const chunks: Buffer[] = [];
          res.on("data", c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.once("end", () => {
            if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
              finish(false);
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                ok?: boolean;
                readyAccounts?: number;
                idleAccounts?: number;
              };
              finish(
                parsed.ok !== false,
                typeof parsed.readyAccounts === "number" ? parsed.readyAccounts : 0,
                typeof parsed.idleAccounts === "number" ? parsed.idleAccounts : 0
              );
            } catch {
              finish(true, 0, 0);
            }
          });
          res.once("error", () => finish(false));
        }
      );
      req.once("timeout", () => {
        req.destroy();
        finish(false);
      });
      req.once("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

export class ClusterDashboard {
  private workersRouteCache: { key: string; expiresAt: number; orderedUrls: string[] } | null = null;
  private readonly workersLauncherCache: WorkersLauncherProbeCache;

  constructor(private readonly deps: DashboardDeps) {
    this.workersLauncherCache = new WorkersLauncherProbeCache({
      probeFn: deps.workersProbeFn,
      timeoutMs: deps.workersProbeTimeoutMs
    });
  }

  private resolveWorkersCandidatesAndToken(): {
    candidateTargets: string[];
    workersToken: string;
    explicitPrimaryUrl: string;
  } {
    let workersToken = (process.env.NOMSOD_WORKERS_TOKEN || "").trim();
    if (!workersToken) {
      const home = os.homedir();
      const base =
        process.platform === "win32"
          ? path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Nomsod MCP")
          : process.platform === "darwin"
            ? path.join(home, "Library", "Application Support", "Nomsod MCP")
            : path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "nomsod-mcp");
      const tokFile = path.join(base, "data", "gemini-workers", ".dashboard-token");
      try {
        if (fs.existsSync(tokFile)) workersToken = fs.readFileSync(tokFile, "utf8").trim();
      } catch {
        // ignore
      }
    }
    if (typeof this.deps.workersTargets === "function") {
      const candidateTargets = this.deps.workersTargets().filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);
      return { candidateTargets, workersToken, explicitPrimaryUrl: "" };
    }
    const workersPort = Number(process.env.NOMSOD_WORKERS_DASHBOARD_PORT || process.env.NOMSOD_WORKERS_UI_PORT || 8771) || 8771;
    const localWorkersUrl = `http://127.0.0.1:${workersPort}`;
    const coreDevices = typeof this.deps.listDevices === "function" ? excludeMiniDevices(this.deps.listDevices()) : [];
    const onlineDeviceIds = new Set(coreDevices.filter(d => d.online).map(d => d.deviceId));
    const discoveredPeerWorkersUrls =
      typeof this.deps.sshMeshStore?.listDedupedNodes === "function"
        ? this.deps.sshMeshStore
            .listDedupedNodes(false)
            .filter(node => Boolean(node.tailscaleIp) && onlineDeviceIds.has(node.deviceId))
            .map(node => `http://${node.tailscaleIp}:${workersPort}`)
        : [];
    const explicitPrimaryUrl = (process.env.NOMSOD_WORKERS_DASHBOARD_URL || "").trim();
    const candidateTargets = [
      explicitPrimaryUrl || localWorkersUrl,
      process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL || "",
      localWorkersUrl,
      ...discoveredPeerWorkersUrls
    ].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);
    return { candidateTargets, workersToken, explicitPrimaryUrl };
  }

  private async resolveRankedWorkersTargets(candidates: string[], workersToken: string): Promise<string[]> {
    if (candidates.length <= 1) return candidates;
    const cacheKey = candidates.join("|");
    const now = Date.now();
    if (this.workersRouteCache && this.workersRouteCache.key === cacheKey && this.workersRouteCache.expiresAt > now) {
      return this.workersRouteCache.orderedUrls;
    }
    const probes: WorkersTargetProbe[] = await Promise.all(
      candidates.map(async (url, order) => {
        const health = await probeWorkersTargetHealth(url, workersToken);
        const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
        return {
          url,
          online: health.online,
          readyAccounts: health.readyAccounts,
          idleAccounts: health.idleAccounts,
          isLocal,
          order
        };
      })
    );
    probes.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.readyAccounts !== b.readyAccounts) return b.readyAccounts - a.readyAccounts;
      if (a.idleAccounts !== b.idleAccounts) return b.idleAccounts - a.idleAccounts;
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return a.order - b.order;
    });
    const orderedUrls = probes.map(p => p.url);
    this.workersRouteCache = {
      key: cacheKey,
      expiresAt: now + 5_000,
      orderedUrls
    };
    return orderedUrls;
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && url.pathname === "/") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        const safeNext = sanitizeMainNextPath(url.searchParams.get("next"));
        sendHtml(
          res,
          200,
          renderLoginPage(this.deps.version, this.deps.oauth.isGoogleAuthEnabled(), {
            nextPath: safeNext === "/" ? undefined : safeNext
          })
        );
        return true;
      }
      const coreDevices = excludeMiniDevices(this.deps.listDevices());
      const styleNonce = randomBytes(16).toString("base64");
      const scriptNonce = randomBytes(16).toString("base64");
      const adminMiniPublicUrl = (
        this.deps.miniFederation?.adminMiniPublicUrl ??
        this.deps.adminMiniPublicUrl ??
        "https://admin-mini.nomsod.net"
      )
        .trim()
        .replace(/\/+$/, "");
      sendHtml(
        res,
        200,
        renderMainHomeLauncherHtml({
          version: this.deps.version,
          email: session.email,
          nodeName: this.deps.nodeName,
          clusterId: this.deps.clusterId,
          coreTotalDevices: coreDevices.length,
          coreOnlineDevices: coreDevices.filter(d => d.online).length,
          tunnelReady: this.deps.isTunnelReady(),
          runtimeAlive: this.deps.isRuntimeAlive(),
          miniConfigured: Boolean(this.deps.miniFederation),
          adminMiniPublicUrl,
          styleNonce,
          scriptNonce
        }),
        undefined,
        scriptNonce,
        styleNonce
      );
      return true;
    }

    if (method === "GET" && (url.pathname === "/main" || url.pathname === "/dashboard")) {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        const safeNext = sanitizeMainNextPath(`${url.pathname}${url.search}`);
        sendHtml(
          res,
          200,
          renderLoginPage(this.deps.version, this.deps.oauth.isGoogleAuthEnabled(), {
            nextPath: safeNext === "/" ? undefined : safeNext
          })
        );
        return true;
      }
      const scriptNonce = randomBytes(16).toString("base64");
      sendHtml(
        res,
        200,
        renderDashboardPage(this.deps.version, session.email, scriptNonce, {
          homeHref: "/",
          extraHeaderHtml: `<a class="btn-link" href="/">Home</a><a class="btn-link" href="/mini">Mini</a>`
        }),
        undefined,
        scriptNonce
      );
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/launcher/workers") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const { candidateTargets, workersToken } = this.resolveWorkersCandidatesAndToken();
      const status = await this.workersLauncherCache.probe(candidateTargets, workersToken);
      sendJson(res, 200, status);
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/launcher/mini") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!this.deps.miniFederation) {
        const adminMiniPublicUrl = (this.deps.adminMiniPublicUrl ?? "https://admin-mini.nomsod.net")
          .trim()
          .replace(/\/+$/, "");
        sendJson(res, 200, {
          state: "unconfigured",
          adminMiniPublicUrl,
          userCount: 0,
          clusterCount: 0,
          onlineClusterCount: 0,
          deviceCount: 0,
          onlineDeviceCount: 0,
          checkedAtMs: Date.now()
        });
        return true;
      }
      const force = url.searchParams.get("refresh") === "1";
      const status = await this.deps.miniFederation.getLauncherStatus(session.email, { force });
      sendJson(res, 200, status);
      return true;
    }

    if (await handleMainMiniProxy(req, res, url, method, this.deps)) {
      return true;
    }

    if (url.pathname === "/workers" || url.pathname.startsWith("/workers/")) {
      const session = this.deps.oauth.verifyDashboardSession(req);
      const isApi = url.pathname.startsWith("/workers/api/");
      if (!session) {
        if (isApi) {
          sendJson(res, 401, { error: "unauthorized" });
        } else {
          const safeNext = sanitizeMainNextPath(`${url.pathname}${url.search}`);
          sendHtml(
            res,
            200,
            renderLoginPage(this.deps.version, this.deps.oauth.isGoogleAuthEnabled(), {
              nextPath: safeNext === "/" ? undefined : safeNext
            })
          );
        }
        return true;
      }
      if (method !== "GET" && method !== "HEAD") {
        if (!isSameOriginAction(req, url, false, this.deps.publicBaseUrl)) {
          sendJson(res, 403, { ok: false, error: "cross_origin_forbidden" });
          return true;
        }
      }

      const { candidateTargets, workersToken, explicitPrimaryUrl } = this.resolveWorkersCandidatesAndToken();
      const targets = explicitPrimaryUrl
        ? [
            explicitPrimaryUrl,
            ...(await this.resolveRankedWorkersTargets(
              candidateTargets.filter(u => u !== explicitPrimaryUrl),
              workersToken
            ))
          ]
        : await this.resolveRankedWorkersTargets(candidateTargets, workersToken);

      const strippedPath = url.pathname.slice("/workers".length) || "/";
      const upstreamPath = `${strippedPath}${url.search}`;
      const maxBodyBytes = strippedPath === "/api/uploads" ? 26 * 1024 * 1024 : 2 * 1024 * 1024;
      const bodyChunks: Buffer[] = [];
      let bodyBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bodyBytes += buf.length;
        if (bodyBytes > maxBodyBytes) {
          sendJson(res, 413, { ok: false, error: "payload_too_large" });
          return true;
        }
        bodyChunks.push(buf);
      }
      const reqBody = bodyChunks.length ? Buffer.concat(bodyChunks) : null;
      const isIdempotent = method === "GET" || method === "HEAD";

      let proxied = false;
      let timedOut = false;
      for (const targetUrl of targets) {
        const targetBase = new URL(targetUrl);
        const result = await new Promise<"ok" | "connect_error" | "timeout">(resolve => {
          let settled = false;
          const finish = (s: "ok" | "connect_error" | "timeout") => {
            if (!settled) {
              settled = true;
              resolve(s);
            }
          };
          const headers: Record<string, string | string[] | undefined> = { ...req.headers };
          delete headers.host;
          delete headers.connection;
          delete headers.cookie;
          delete headers.authorization;
          delete headers["proxy-authorization"];
          if (workersToken) headers["x-workers-token"] = workersToken;
          if (reqBody) headers["content-length"] = String(reqBody.length);
          const proxyReq = http.request(
            {
              hostname: targetBase.hostname,
              port: targetBase.port || 80,
              path: upstreamPath,
              method: req.method,
              headers
            },
            proxyRes => {
              const resHeaders = { ...proxyRes.headers };
              delete resHeaders["set-cookie"];
              delete resHeaders["www-authenticate"];
              delete resHeaders["proxy-authenticate"];
              res.writeHead(proxyRes.statusCode || 502, resHeaders);
              proxyRes.pipe(res);
              proxyRes.once("end", () => finish("ok"));
              proxyRes.once("error", () => finish("ok"));
            }
          );
          proxyReq.setTimeout(90_000, () => {
            proxyReq.destroy(new Error("Workers dashboard upstream timeout"));
            finish("timeout");
          });
          proxyReq.once("error", () => finish("connect_error"));
          if (reqBody) proxyReq.write(reqBody);
          proxyReq.end();
        });
        if (result === "ok") {
          proxied = true;
          break;
        }
        if (result === "connect_error") {
          this.workersRouteCache = null;
        }
        if (result === "timeout") {
          timedOut = true;
          // Never retry non-idempotent POST/DELETE on timeout (prevents duplicate dispatch)
          if (!isIdempotent) break;
        }
      }

      if (!proxied && !res.headersSent) {
        if (timedOut) {
          sendJson(res, 504, {
            ok: false,
            error: "workers_dashboard_timeout",
            hint: "Upstream Gemini Workers dashboard timed out (>90s)."
          });
        } else if (isApi) {
          sendJson(res, 503, {
            ok: false,
            error: "workers_dashboard_offline",
            hint: "No online Cluster Agent is currently serving Gemini Workers Dashboard."
          });
        } else {
          sendHtml(
            res,
            503,
            "<!doctype html><html><body style='font-family:system-ui;padding:32px;background:#09090b;color:#fafafa;'><h3>Gemini Workers Dashboard is offline</h3><p>Ensure at least one Cluster Agent node is online with Gemini Workers enabled, or return to <a href='/' style='color:#fafafa;'>Nomsod MCP</a>.</p></body></html>"
          );
        }
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/login") {
      const safeNext = sanitizeMainNextPath(url.searchParams.get("next"));
      this.deps.oauth.startDashboardGoogleLogin(res, safeNext === "/" ? undefined : safeNext);
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/logout") {
      if (!isSameOriginAction(req, url, false, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "cross_origin_forbidden" });
        return true;
      }
      await this.deps.oauth.revokeDashboardSession(req);
      res.writeHead(302, {
        location: "/",
        "cache-control": "no-store",
        "set-cookie": this.deps.oauth.clearDashboardCookieHeader()
      });
      res.end();
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/overview") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }

      const query = (url.searchParams.get("q") || "").trim() || undefined;
      const sessionLimit = parseOverviewSessionLimit(url.searchParams.get("sessionLimit"));
      const devices = excludeMiniDevices(this.deps.listDevices());
      const onlineDevices = devices.filter(d => d.online);
      const profileSt = this.deps.profileStore.status();
      const sessionsSt = this.deps.sessionStore.status();
      const memoriesSt = this.deps.memoryStore.status();
      const sshMeshSt = this.deps.sshMeshStore.status();
      const sshTargetsSt = this.deps.sshTargetStore?.status();
      const upstreamSt = this.deps.upstreamMcpStore?.status();
      const relaysSt = this.deps.relayStore?.status();
      const secretsSt = this.deps.clusterSecretsStore?.status();
      const tunnelReady = this.deps.isTunnelReady();
      const runtimeAlive = this.deps.isRuntimeAlive();

      const alerts: string[] = [];
      if (!tunnelReady) alerts.push("Cloudflare tunnel is not ready");
      if (!runtimeAlive) alerts.push("Gateway runtime is not alive");
      if (profileSt.lastSyncError) alerts.push(`Profile sync: ${profileSt.lastSyncError}`);
      if (sessionsSt.lastSyncError) alerts.push(`Session sync: ${sessionsSt.lastSyncError}`);
      if (memoriesSt.lastSyncError) alerts.push(`Memory sync: ${memoriesSt.lastSyncError}`);
      if (sshMeshSt.lastSyncError) alerts.push(`SSH Mesh sync: ${sshMeshSt.lastSyncError}`);
      if (sshTargetsSt?.lastSyncError) alerts.push(`SSH Targets sync: ${sshTargetsSt.lastSyncError}`);
      if (upstreamSt?.lastSyncError) alerts.push(`Upstream MCP sync: ${upstreamSt.lastSyncError}`);
      if (relaysSt?.lastSyncError) alerts.push(`Relays sync: ${relaysSt.lastSyncError}`);
      if (secretsSt?.lastSyncError) alerts.push(`Secrets sync: ${secretsSt.lastSyncError}`);
      const onlineVersions = Array.from(new Set(onlineDevices.map(d => d.version).filter(Boolean)));
      if (onlineVersions.length > 1) {
        alerts.push(`Version mismatch: ${onlineVersions.join(", ")}`);
      }
      const offline = devices.filter(d => !d.online);
      if (offline.length > 0) {
        alerts.push(`Offline: ${offline.map(d => d.displayName).join(", ")}`);
      }
      const incidents = this.deps.logDir ? readIncidentsSummary(this.deps.logDir, 20) : undefined;
      if (incidents && incidents.totalLines > 0) {
        alerts.push(`Unresolved incidents.log entries: ${incidents.totalLines}${incidents.truncated ? "+" : ""}`);
      }

      const [ctx, sessRes, memRes, upstreamMcps, relays, supportSessions, deviceInventory] = await Promise.all([
        this.deps.profileStore.getGlobalContext({ maxPolicyBytes: 1024, maxSkills: 200 }),
        this.deps.sessionStore.listSessions({ status: "all", query, limit: sessionLimit }),
        this.deps.memoryStore.searchMemories({ query, limit: 30 }),
        this.deps.upstreamMcpStore ? this.deps.upstreamMcpStore.list() : Promise.resolve([]),
        this.deps.relayStore ? this.deps.relayStore.list() : Promise.resolve([]),
        this.deps.listSupportSessions ? this.deps.listSupportSessions() : Promise.resolve([]),
        this.deps.listDeviceInventory ? this.deps.listDeviceInventory() : Promise.resolve(null)
      ]);

      const fallbackInventory: DashboardDeviceInventoryItem[] = (deviceInventory ? excludeMiniDevices(deviceInventory) : null) ?? [
        ...devices.map(d => ({
          deviceId: d.deviceId,
          displayName: d.displayName,
          category: (d.displayName.toLowerCase() === this.deps.nodeName.toLowerCase() ? "cluster" : "agent") as "cluster" | "agent",
          platform: d.platform,
          arch: d.arch,
          version: d.version,
          online: d.online,
          lastSeenAt: d.lastSeenAt,
          capabilities: d.capabilities ?? []
        })),
        ...supportSessions
          .filter(s => s.status !== "revoked")
          .map(s => ({
            deviceId: s.deviceId,
            displayName: s.label || "Support Guest",
            category: "support" as const,
            platform: "win32",
            arch: "x64",
            online: s.online,
            supportSessionId: s.sessionId,
            supportMode: s.supportMode,
            supportStatus: s.status,
            expiresAt: s.expiresAt
          }))
      ];

      sendJson(res, 200, {
        ok: alerts.length === 0,
        email: session.email,
        nodeName: this.deps.nodeName,
        clusterId: this.deps.clusterId,
        version: this.deps.version,
        publicBaseUrl: resolveRequestBaseUrl(req, url, this.deps.publicBaseUrl),
        installEnabled: typeof this.deps.createInstallCommand === "function",
        supportEnabled: typeof this.deps.createSupportSession === "function",
        supportSessions,
        sshTargetsEnabled: typeof this.deps.saveSshTarget === "function",
        roleSwitchEnabled: typeof this.deps.switchDeviceRole === "function",
        ...(this.deps.listSshTargets
          ? (() => {
              const s = this.deps.listSshTargets();
              return { sshTargets: s.targets, sshSetupCommands: s.setupCommands };
            })()
          : {}),
        deviceInventory: fallbackInventory,
        tunnelReady,
        alerts,
        ...(incidents ? { incidents } : {}),
        devices: devices.map(d => ({
          deviceId: d.deviceId,
          displayName: d.displayName,
          platform: d.platform,
          arch: d.arch,
          version: d.version,
          online: d.online,
          capabilities: d.capabilities ?? [],
          capabilitiesCount: d.capabilities?.length ?? 0,
          lastSeenAt: d.lastSeenAt
        })),
        stores: {
          profile: {
            skillCount: profileSt.skillCount,
            policyExists: profileSt.policyExists,
            lastSyncError: profileSt.lastSyncError
          },
          sessions: {
            activeSessions: sessionsSt.activeSessions,
            totalSessions: sessionsSt.totalSessions,
            lastSyncError: sessionsSt.lastSyncError
          },
          memories: { totalMemories: memoriesSt.totalMemories, lastSyncError: memoriesSt.lastSyncError },
          sshMesh: { activeNodes: this.deps.sshMeshStore.listDedupedNodes(false).length, lastSyncError: sshMeshSt.lastSyncError }
        },
        skills: ctx.skills.map(s => ({
          name: s.name,
          description: s.description,
          files: s.files
        })),
        sessions: sessRes.sessions,
        sessionsLimit: sessionLimit,
        sessionsMatchedTotal: sessRes.total,
        memories: memRes.memories,
        upstreamMcps,
        relays
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/session") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const rawId = (url.searchParams.get("id") || "").trim();
      let sessionId: string;
      try {
        sessionId = validateSessionId(rawId);
      } catch {
        sendJson(res, 400, { error: "invalid_session_id" });
        return true;
      }
      const mode = url.searchParams.get("mode") === "full" ? "full" : "compact";
      const detail = await this.deps.sessionStore.getSession({
        sessionId,
        mode,
        checkpointLimit: mode === "full" ? 100 : 20
      });
      if (!detail.found) {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      sendJson(res, 200, detail);
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/memory") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const memoryId = (url.searchParams.get("id") || "").trim();
      if (!memoryId) {
        sendJson(res, 400, { error: "invalid_memory_id" });
        return true;
      }
      try {
        const detail = await this.deps.memoryStore.getMemory({ memoryId, includeHistory: true });
        if (!detail.found) {
          sendJson(res, 404, { error: "not_found" });
          return true;
        }
        sendJson(res, 200, detail);
      } catch {
        sendJson(res, 400, { error: "invalid_memory_id" });
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/policy") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const ctx = await this.deps.profileStore.getGlobalContext({
        maxPolicyBytes: 256 * 1024,
        maxSkills: 0
      });
      const content = ctx.policy?.content ?? "";
      sendJson(res, 200, {
        exists: Boolean(ctx.policy?.exists),
        file: "AGENTS.md",
        content,
        sha256: ctx.policy?.sha256 ?? null,
        bytes: Buffer.byteLength(content, "utf8")
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/skill") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const name = (url.searchParams.get("name") || "").trim();
      const file = (url.searchParams.get("file") || "").trim() || undefined;
      if (!name) {
        sendJson(res, 400, { error: "invalid_skill_name" });
        return true;
      }
      try {
        const detail = await this.deps.profileStore.readGlobalSkill(name, file);
        sendJson(res, 200, { exists: true, ...detail });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        const isNotFound = /not found/i.test(msg);
        sendJson(res, isNotFound ? 404 : 400, { error: isNotFound ? "not_found" : "invalid_skill_name" });
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/backups") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const backups = this.deps.listBackups ? await this.deps.listBackups().catch(() => []) : [];
      backups.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      sendJson(res, 200, { backups: backups.slice(0, 60) });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/activity") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const limitRaw = Number(url.searchParams.get("limit") || "50");
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw))) : 50;
      const errorsOnly = url.searchParams.get("errorsOnly") === "1";
      const reqId = (url.searchParams.get("reqId") || "").trim() || undefined;
      const deviceNames = new Map(this.deps.listDevices().map(d => [d.deviceId, d.displayName]));
      const [rawEntries, jobs] = await Promise.all([
        this.deps.auditLogPath
          ? readRecentAuditEntries(this.deps.auditLogPath, { limit, errorsOnly, reqId })
          : Promise.resolve([]),
        this.deps.listJobs ? this.deps.listJobs().catch(() => []) : Promise.resolve([])
      ]);
      sendJson(res, 200, {
        entries: rawEntries.map(e => ({
          ...e,
          deviceName: e.deviceId ? deviceNames.get(e.deviceId) || e.deviceId : undefined
        })),
        jobs
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/ssh-mesh") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const profileSt = this.deps.profileStore.status();
      const sessionsSt = this.deps.sessionStore.status();
      const memoriesSt = this.deps.memoryStore.status();
      const sshMeshSt = this.deps.sshMeshStore.status();
      const sshTargetsSt = this.deps.sshTargetStore?.status();
      const upstreamSt = this.deps.upstreamMcpStore?.status();
      const relaysSt = this.deps.relayStore?.status();
      const secretsSt = this.deps.clusterSecretsStore?.status();

      // Deduplicate active SSH Mesh entries that share the same hostname + key body (keep newest)
      const nodes = this.deps.sshMeshStore.listDedupedNodes(true).map(n => ({
        deviceId: n.deviceId,
        hostname: n.hostname,
        platform: n.platform,
        tailscaleIp: n.tailscaleIp,
        lanIps: n.lanIps,
        sshUser: n.sshUser,
        sshPort: n.sshPort,
        revoked: n.revoked,
        updatedAtMs: n.updatedAtMs
      }));
      const storeList = [
        { name: "Profile", ...profileSt },
        { name: "Sessions", ...sessionsSt },
        { name: "Memories", ...memoriesSt },
        { name: "SSH Mesh", ...sshMeshSt },
        ...(sshTargetsSt ? [{ name: "SSH Targets", ...sshTargetsSt }] : []),
        ...(upstreamSt ? [{ name: "Upstream MCPs", ...upstreamSt }] : []),
        ...(relaysSt ? [{ name: "Relays", ...relaysSt }] : []),
        ...(secretsSt ? [{ name: "Secrets", ...secretsSt }] : [])
      ];
      const releaseCockpit = this.deps.getClusterReleaseStatus
        ? this.deps.getClusterReleaseStatus()
        : {
            activeReleaseId: null,
            runtimeAlive: this.deps.isRuntimeAlive(),
            tunnelReady: this.deps.isTunnelReady(),
            drainRecommended: false,
            consistent: true,
            missingDevices: 0,
            peers: []
          };
      sendJson(res, 200, {
        enabled: sshMeshSt.enabled,
        activeNodes: nodes.filter(n => !n.revoked).length,
        revokedNodes: nodes.filter(n => n.revoked).length,
        nodes,
        releaseCockpit,
        syncReposEnabled: typeof this.deps.syncClusterRepos === "function",
        stores: storeList.map(s => ({
          name: s.name,
          lastSyncAt: s.lastSyncAt,
          lastSyncPeersReached: s.lastSyncPeersReached,
          lastSyncApplied: s.lastSyncApplied,
          lastSyncError: s.lastSyncError
        }))
      });
      return true;
    }

    return handleDashboardActionRoute(req, res, url, method, this.deps);
  }
}

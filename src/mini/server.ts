import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { URL, fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { createToolAuditLogger } from "../gateway/audit-log.js";
import { MiniEnrollBootstrapResultSchema } from "../shared/mini-contracts.js";
import {
  MINI_CLUSTER_ID_HEX_RE,
  MINI_WS_CLOSE_CODES,
  MINI_WS_MAX_PAYLOAD_BYTES,
  type MiniActorId
} from "../shared/mini-types.js";
import { getNomsodVersion } from "../shared/version.js";
import { CoordinationStore } from "../supervisor/coordination-store.js";
import { ClusterMemoryStore } from "../supervisor/memory-store.js";
import { ClusterProfileStore } from "../supervisor/profile-store.js";
import { ClusterSessionStore } from "../supervisor/session-store.js";
import { ClusterUpstreamMcpStore } from "../supervisor/upstream-mcp-store.js";
import { MiniAuditHub } from "./audit-log.js";
import { MiniDesktopEnrollService } from "./desktop-enroll.js";
import {
  readMiniAgentBundleManifestSync,
  type MiniAgentBundleManifest
} from "./install-handler.js";
import { verifyCloudflareAccessJwt } from "./jwt-jwks.js";
import {
  MiniOAuthService,
  applyMiniSecurityHeaders,
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata
} from "./mini-oauth.js";
import { MiniOAuthStore } from "./mini-oauth-store.js";
import { constantTimeStringEqual, intersectMiniToolsets } from "./mini-policy.js";
import {
  renderMiniDownloadPage,
  renderMiniPrivacyPage,
  renderMiniTermsPage
} from "./public-pages.js";
import { assertNoWorkersEnvVars } from "./runtime-guard.js";
import {
  FixedWindowRateLimiter,
  getClientIp,
  isDisabledMiniRoute,
  parseRequestHostname,
  readJsonLimited,
  sendMiniJson as sendJson
} from "./server-helpers.js";
import type {
  MiniServerContext,
  MiniServerOptions,
  MiniTenantBundle
} from "./server-types.js";
import { handleMiniAgentUpgrade } from "./server-ws.js";
import { StorageQuotaLedger } from "./storage-quota.js";
import { ExportTicketStore } from "./streaming-export.js";
import { TenantHub } from "./tenant-hub.js";
import { TenantManager } from "./tenant-manager.js";
import { MiniRegistryError, TenantRegistry } from "./tenant-registry.js";
import { isValidFormPostOrigin, mintCspNonces, sendStrictMiniHtml } from "./ui-shared.js";

export { isDisabledMiniRoute };
export type { MiniServerContext, MiniServerOptions, MiniTenantBundle };

const MINI_ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "assets");
const miniIconCache = new Map<string, Buffer | null>();

function readMiniIconAsset(filename: string): Buffer | null {
  if (miniIconCache.has(filename)) {
    return miniIconCache.get(filename) ?? null;
  }
  const candidates = [
    path.join(MINI_ASSETS_DIR, filename),
    path.resolve(process.cwd(), "assets", filename)
  ];
  for (const candidate of candidates) {
    try {
      const buf = fs.readFileSync(candidate);
      miniIconCache.set(filename, buf);
      return buf;
    } catch {
      // Try next candidate.
    }
  }
  miniIconCache.set(filename, null);
  return null;
}

const DEFAULT_PING_INTERVAL_MS = 30_000;
const MAX_ENROLL_BODY_BYTES = 16 * 1024;
const MAX_MCP_BODY_BYTES = 1_048_576;
const MAX_MCP_SESSIONS = 1_024;

const EXPLICIT_MCP_RE = /^\/c\/(mini_[a-f0-9]{12})\/mcp$/;
const EXPLICIT_PRM_RE = /^\/\.well-known\/oauth-protected-resource\/c\/(mini_[a-f0-9]{12})\/mcp$/;

interface PinnedMcpSession {
  sessionId: string;
  userId: string;
  googleSub: string;
  clusterId: string;
  createdAtMs: number;
}

export class MiniServer {
  readonly context: MiniServerContext;
  private readonly options: MiniServerOptions;
  private readonly miniHostname: string;
  private readonly adminHostname: string;
  private readonly miniOrigin: string;
  private readonly wsUrl: string;
  private readonly now: () => number;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly preAuthSockets = new Set<WebSocket>();
  private readonly aliveSockets = new WeakSet<WebSocket>();
  private readonly mcpSessions = new Map<string, PinnedMcpSession>();
  private readonly enrollIpLimiter = new FixedWindowRateLimiter(30);
  private readonly oauthRegisterIpLimiter = new FixedWindowRateLimiter(15);
  private readonly oauthAuthorizeIpLimiter = new FixedWindowRateLimiter(60);
  private readonly oauthConsentIpLimiter = new FixedWindowRateLimiter(30);
  private readonly oauthTokenIpLimiter = new FixedWindowRateLimiter(60);
  private readonly mcpIpLimiter = new FixedWindowRateLimiter(300);
  private readonly selfRevokeIpLimiter = new FixedWindowRateLimiter(30);
  private readonly portalApiIpLimiter = new FixedWindowRateLimiter(180);
  private readonly wsIpLimiter = new FixedWindowRateLimiter(60);
  private readonly wsTokenLimiter = new FixedWindowRateLimiter(30);
  private readonly desktopEnroll: MiniDesktopEnrollService;
  private pingTimer: NodeJS.Timeout | undefined;
  private maintenanceTimer: NodeJS.Timeout | undefined;
  private closed = false;

  private constructor(options: MiniServerOptions, context: MiniServerContext) {
    this.options = options;
    this.context = context;
    const miniUrl = new URL(options.miniPublicUrl);
    const adminUrl = new URL(options.adminMiniPublicUrl);
    this.miniHostname = miniUrl.hostname.toLowerCase();
    this.adminHostname = adminUrl.hostname.toLowerCase();
    if (this.miniHostname === this.adminHostname) {
      throw new Error("miniPublicUrl and adminMiniPublicUrl must use distinct hostnames (Decision 1a)");
    }
    this.miniOrigin = miniUrl.origin;
    this.wsUrl = `${miniUrl.protocol === "https:" ? "wss:" : "ws:"}//${miniUrl.host}/agent`;
    this.now = options.now ?? (() => Date.now());
    this.desktopEnroll = new MiniDesktopEnrollService({ wsUrl: this.wsUrl, now: this.now });

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: MINI_WS_MAX_PAYLOAD_BYTES
    });
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch(err => {
        const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[nomsod-mini] unhandled HTTP error on ${req.method ?? "UNKNOWN"} ${rawPath}: ${msg}`);
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal_error" });
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });
    this.httpServer.keepAliveTimeout = 65_000;
    this.httpServer.headersTimeout = 66_000;
    this.httpServer.requestTimeout = 300_000;
    this.httpServer.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  static async create(options: MiniServerOptions): Promise<MiniServer> {
    assertNoWorkersEnvVars(options.env ?? process.env);
    const now = options.now ?? (() => Date.now());
    const serverVersion = options.serverVersion ?? getNomsodVersion();
    const minAgentVersion = options.minAgentVersion ?? "0.4.147";
    const dataDir = path.resolve(options.dataDir);
    const tenantsRoot = path.join(dataDir, "tenants");

    const hub = new TenantHub({
      minAgentVersion,
      recommendedAgentVersion: options.recommendedAgentVersion ?? serverVersion,
      now
    });
    const quotaLedger = new StorageQuotaLedger(tenantsRoot);
    const tenantManager = new TenantManager<MiniTenantBundle>({
      tenantsRoot,
      openBundle: async (clusterId, rootDir) => {
        await quotaLedger.hydrateCluster(clusterId, { cleanupOrphanTmp: true });
        const silentLog = (): void => undefined;
        const profileStore = new ClusterProfileStore({
          rootDir,
          nodeName: clusterId,
          clusterId,
          profileDir: path.join(rootDir, "profile"),
          now,
          log: silentLog
        });
        const sessionStore = new ClusterSessionStore({
          rootDir,
          nodeName: clusterId,
          clusterId,
          sessionsDir: path.join(rootDir, "sessions"),
          now,
          log: silentLog
        });
        const memoryStore = new ClusterMemoryStore({
          rootDir,
          nodeName: clusterId,
          clusterId,
          memoriesDir: path.join(rootDir, "memories"),
          now,
          log: silentLog
        });
        const upstreamMcpStore = new ClusterUpstreamMcpStore({
          rootDir,
          nodeName: clusterId,
          clusterId,
          storeDir: path.join(rootDir, "upstreams"),
          allowLiteralHeaders: true,
          now,
          log: silentLog
        });
        const coordinationStore = new CoordinationStore({
          stateDir: path.join(rootDir, "coordination"),
          now
        });
        const auditLogger = createToolAuditLogger({
          filePath: path.join(rootDir, "audit", "activity.jsonl")
        });
        return {
          clusterId,
          rootDir,
          profileStore,
          sessionStore,
          memoryStore,
          upstreamMcpStore,
          coordinationStore,
          auditLogger
        };
      },
      closeBundle: async (_clusterId, bundle) => {
        await Promise.allSettled([
          bundle.profileStore.stop(),
          bundle.sessionStore.stop(),
          bundle.memoryStore.stop(),
          bundle.upstreamMcpStore.stop(),
          bundle.auditLogger.flush()
        ]);
      },
      now
    });
    const audit = new MiniAuditHub(options.dataDir, now);
    const oauthStore = await MiniOAuthStore.open(options.dataDir, now);
    let serverRef: MiniServer | undefined;

    const registry = await TenantRegistry.open({
      dataDir: options.dataDir,
      blockedEmails: options.blockedEmails,
      now,
      onRevocation: event => {
        hub.applyRevocationEvent(event);
        oauthStore.handleRevocationEvent(event);
        serverRef?.purgeRevokedMcpSessions(event.userId, event.clusterIds, event.kind);
      }
    });
    const oauth = new MiniOAuthService({
      miniBaseUrl: options.miniPublicUrl,
      adminMiniBaseUrl: options.adminMiniPublicUrl,
      googleClientId: options.googleClientId,
      googleClientSecret: options.googleClientSecret,
      googleJwks: options.googleJwks,
      adminEmails: options.adminEmails,
      adminSessionSecret: options.adminSessionSecret,
      registry,
      store: oauthStore,
      audit,
      fetchImpl: options.fetchImpl,
      now
    });
    const exportTickets = new ExportTicketStore(now);
    const resolvedBundleDir = options.agentBundleDir?.trim()
      ? path.resolve(options.agentBundleDir.trim())
      : undefined;
    const getAgentBundleManifest = (): MiniAgentBundleManifest | null =>
      readMiniAgentBundleManifestSync(resolvedBundleDir);
    const ctx: MiniServerContext = {
      dataDir,
      tenantsRoot,
      registry,
      hub,
      tenantManager,
      quotaLedger,
      audit,
      oauth,
      oauthStore,
      exportTickets,
      miniPublicUrl: new URL(options.miniPublicUrl).origin,
      adminMiniPublicUrl: new URL(options.adminMiniPublicUrl).origin,
      serverVersion,
      minAgentVersion,
      ...(resolvedBundleDir ? { agentBundleDir: resolvedBundleDir } : {}),
      get agentDownloadReady(): boolean {
        return getAgentBundleManifest() !== null;
      },
      getAgentBundleManifest
    };
    const instance = new MiniServer(options, ctx);
    serverRef = instance;
    return instance;
  }

  async start(): Promise<{ host: string; port: number }> {
    const bindHost = this.options.bindHost ?? "127.0.0.1";
    const port = this.options.port ?? 3220;
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(port, bindHost, () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });
    const pingMs = this.options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    if (pingMs > 0) {
      this.pingTimer = setInterval(() => this.sweepDeadSockets(), pingMs);
      this.pingTimer.unref();
    }
    this.maintenanceTimer = setInterval(() => {
      void this.context.tenantManager.evictIdle().catch(() => undefined);
      void this.context.registry.sweepExpiredRebinds().catch(() => undefined);
    }, 60_000);
    this.maintenanceTimer.unref();
    const addr = this.httpServer.address() as AddressInfo;
    return { host: addr.address, port: addr.port };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = undefined;
    }
    this.context.hub.closeAll("server_shutting_down");
    for (const ws of this.preAuthSockets) {
      try {
        ws.close(1001, "server_shutting_down");
      } catch {
        // Ignore teardown socket error.
      }
    }
    this.preAuthSockets.clear();
    for (const ws of this.wss.clients) {
      try {
        ws.terminate();
      } catch {
        // Ignore teardown socket error.
      }
    }
    await new Promise<void>(resolve => this.wss.close(() => resolve()));
    this.httpServer.closeIdleConnections?.();
    const forceCloseTimer = setTimeout(() => {
      this.httpServer.closeAllConnections?.();
    }, 1_500);
    forceCloseTimer.unref();
    await new Promise<void>(resolve => this.httpServer.close(() => resolve()));
    clearTimeout(forceCloseTimer);
    await this.context.tenantManager.closeAll();
    await this.context.oauthStore.flush();
    await this.context.registry.close();
  }

  private purgeRevokedMcpSessions(
    userId: string | undefined,
    clusterIds: readonly string[],
    kind: string
  ): void {
    const clusterSet = new Set(clusterIds);
    for (const [id, session] of this.mcpSessions.entries()) {
      if (
        (userId && session.userId === userId) ||
        (kind !== "device_revoked" && kind !== "user_sub_reset" && clusterSet.has(session.clusterId))
      ) {
        this.mcpSessions.delete(id);
      }
    }
  }

  private sweepDeadSockets(): void {
    for (const ws of this.wss.clients) {
      if (this.preAuthSockets.has(ws)) continue;
      if (!this.aliveSockets.has(ws)) {
        ws.terminate();
        continue;
      }
      this.aliveSockets.delete(ws);
      ws.ping();
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyMiniSecurityHeaders(res);
    const hostname = parseRequestHostname(req.headers.host);
    const isMiniHost = hostname === this.miniHostname;
    const isAdminHost = hostname === this.adminHostname;
    if (!isMiniHost && !isAdminHost) {
      sendJson(res, 421, { error: "misdirected_request" });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", isAdminHost ? this.context.adminMiniPublicUrl : this.miniOrigin);
    } catch {
      sendJson(res, 400, { error: "invalid_url" });
      return;
    }
    const pathname = url.pathname;

    if (isDisabledMiniRoute(pathname)) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        service: "nomsod-mini",
        surface: isAdminHost ? "mini-admin" : "mini",
        version: this.context.serverVersion,
        stats: this.context.hub.getStats()
      });
      return;
    }

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathname === "/favicon.ico" || pathname === "/favicon.png" || pathname === "/apple-touch-icon.png")
    ) {
      const isIco = pathname === "/favicon.ico";
      const iconBuf = readMiniIconAsset(isIco ? "nomsod-mini-icon.ico" : "nomsod-mini-icon.png");
      if (iconBuf) {
        res.statusCode = 200;
        res.setHeader("content-type", isIco ? "image/x-icon" : "image/png");
        res.setHeader("content-length", String(iconBuf.byteLength));
        res.setHeader("cache-control", "public, max-age=86400");
        res.end(req.method === "HEAD" ? undefined : iconBuf);
        return;
      }
      res.statusCode = 404;
      res.end();
      return;
    }

    if (isAdminHost) {
      await this.handleAdminHostRequest(req, res, url);
      return;
    }
    await this.handleMiniHostRequest(req, res, url);
  }

  private async handleAdminHostRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const pathname = url.pathname;
    if (
      pathname.startsWith("/portal") ||
      pathname === "/mcp" ||
      pathname.startsWith("/c/") ||
      pathname.startsWith("/oauth/") ||
      pathname.startsWith("/.well-known/") ||
      pathname.startsWith("/enroll/") ||
      pathname.startsWith("/install/") ||
      pathname.startsWith("/admin-rpc") ||
      pathname === "/download" ||
      pathname === "/privacy" ||
      pathname === "/terms" ||
      pathname === "/agent"
    ) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    const cfHeader = req.headers["cf-access-jwt-assertion"];
    if (typeof cfHeader !== "string" || !cfHeader.trim()) {
      sendJson(res, 403, { error: "cf_access_required" });
      return;
    }
    const cfVerified = await verifyCloudflareAccessJwt({
      token: cfHeader.trim(),
      teamDomain: this.options.cfTeamDomain,
      expectedAud: this.options.cfAccessAud,
      jwks: this.options.cfAccessJwks,
      nowSec: Math.floor(this.now() / 1000)
    });
    if (!cfVerified.ok) {
      sendJson(res, 403, { error: "cf_access_invalid" });
      return;
    }
    if (!this.context.oauth.isAllowedAdminEmail(cfVerified.email)) {
      sendJson(res, 403, { error: "access_denied" });
      return;
    }

    if (req.method === "GET" && pathname === "/admin/login") {
      this.context.oauth.startAdminLogin(res, url.searchParams.get("next"));
      return;
    }
    if (req.method === "GET" && pathname === "/admin/google/callback") {
      await this.context.oauth.handleGoogleCallback(req, res, url, "admin", cfVerified.email);
      return;
    }
    if (pathname === "/admin/logout") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
        return;
      }
      if (!isValidFormPostOrigin(req, url, this.context.adminMiniPublicUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return;
      }
      await this.context.oauth.handleLogout(req, res, "mini-admin");
      return;
    }
    if (this.options.onAdminRequest) {
      await this.options.onAdminRequest(req, res, url, cfVerified.email, this.context);
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  }

  private async handleMiniHostRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    const pathname = url.pathname;
    if (pathname === "/admin" || (pathname.startsWith("/admin/") && !pathname.startsWith("/admin-rpc"))) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && pathname === "/") {
      res.writeHead(302, {
        location: "/portal",
        "cache-control": "no-store"
      });
      res.end();
      return;
    }
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathname === "/download" || pathname === "/privacy" || pathname === "/terms")
    ) {
      const { styleNonce } = mintCspNonces();
      const manifest = pathname === "/download" ? this.context.getAgentBundleManifest() : null;
      const html =
        pathname === "/download"
          ? renderMiniDownloadPage({
              miniPublicUrl: this.context.miniPublicUrl,
              serverVersion: this.context.serverVersion,
              agentVersion: manifest?.agentVersion,
              nodeMinVersion: manifest?.nodeMinVersion,
              agentDownloadReady: manifest !== null,
              styleNonce
            })
          : pathname === "/privacy"
            ? renderMiniPrivacyPage({ serverVersion: this.context.serverVersion, styleNonce })
            : renderMiniTermsPage({ serverVersion: this.context.serverVersion, styleNonce });
      sendStrictMiniHtml(res, 200, html, { styleNonce });
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-authorization-server" ||
        pathname === "/.well-known/openid-configuration")
    ) {
      sendJson(res, 200, buildAuthorizationServerMetadata(this.miniOrigin));
      return;
    }
    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(res, 200, buildProtectedResourceMetadata(this.miniOrigin, "/mcp"));
      return;
    }
    if (req.method === "GET") {
      const prmMatch = EXPLICIT_PRM_RE.exec(pathname);
      if (prmMatch && prmMatch[1] && MINI_CLUSTER_ID_HEX_RE.test(prmMatch[1])) {
        sendJson(res, 200, buildProtectedResourceMetadata(this.miniOrigin, `/c/${prmMatch[1]}/mcp`));
        return;
      }
    }

    if (req.method === "POST" && pathname === "/oauth/register") {
      if (!this.oauthRegisterIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      await this.context.oauth.handleRegister(req, res);
      return;
    }
    if (req.method === "GET" && pathname === "/oauth/authorize") {
      if (!this.oauthAuthorizeIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      this.context.oauth.startOAuthAuthorize(req, res, url);
      return;
    }
    if (req.method === "POST" && pathname === "/oauth/consent") {
      if (!this.oauthConsentIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      await this.context.oauth.handleConsentDecision(req, res);
      return;
    }
    if (req.method === "GET" && pathname === "/oauth/google/callback") {
      await this.context.oauth.handleGoogleCallback(req, res, url, "mini");
      return;
    }
    if (req.method === "POST" && pathname === "/oauth/token") {
      if (!this.oauthTokenIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      await this.context.oauth.handleToken(req, res, url);
      return;
    }

    if (req.method === "POST" && pathname === "/agent/self-revoke") {
      if (!this.selfRevokeIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      await this.handleAgentSelfRevoke(req, res);
      return;
    }

    if (req.method === "POST" && pathname === "/enroll/bootstrap") {
      await this.handleEnrollBootstrap(req, res);
      return;
    }
    if (pathname.startsWith("/enroll/desktop/")) {
      const handled = await this.desktopEnroll.handle(req, res, url, this.context);
      if (handled) return;
    }

    if (pathname === "/mcp" || EXPLICIT_MCP_RE.test(pathname)) {
      if (!this.mcpIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      await this.handleMcpEndpoint(req, res, url);
      return;
    }

    if (pathname.startsWith("/admin-rpc")) {
      if (this.options.onAdminRpcRequest) {
        await this.options.onAdminRpcRequest(req, res, url, this.context);
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (pathname.startsWith("/install/")) {
      if (this.options.onInstallRequest) {
        await this.options.onInstallRequest(req, res, url, this.context);
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (req.method === "GET" && pathname === "/portal/login") {
      this.context.oauth.startPortalLogin(res, url.searchParams.get("next"));
      return;
    }
    if (pathname === "/portal/logout") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
        return;
      }
      if (!isValidFormPostOrigin(req, url, this.context.miniPublicUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return;
      }
      await this.context.oauth.handleLogout(req, res, "mini-portal");
      return;
    }
    if (pathname === "/portal" || pathname.startsWith("/portal/")) {
      if (pathname.startsWith("/portal/api/") && !this.portalApiIpLimiter.allow(getClientIp(req), this.now())) {
        sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        return;
      }
      if (this.options.onPortalRequest) {
        await this.options.onPortalRequest(req, res, url, this.context);
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  private async handleAgentSelfRevoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const authHeader = req.headers.authorization;
    const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    const match = typeof rawAuth === "string" ? /^Bearer\s+(\S+)$/i.exec(rawAuth.trim()) : null;
    const token = match?.[1] ?? "";
    if (!token || !token.startsWith("nmd_")) {
      sendJson(res, 401, { error: "invalid_device_token" });
      return;
    }
    const device = this.context.registry.findDeviceByToken(token);
    if (!device) {
      sendJson(res, 401, { error: "unknown_device_token" });
      return;
    }
    if (device.status === "revoked") {
      sendJson(res, 200, { ok: true, alreadyRevoked: true, innerDeviceId: device.innerDeviceId });
      return;
    }
    try {
      const cluster = this.context.registry.findClusterById(device.clusterId);
      if (!cluster) {
        sendJson(res, 404, { error: "cluster_not_found" });
        return;
      }
      await this.context.registry.revokeDevice({
        userId: cluster.ownerUserId,
        clusterId: device.clusterId,
        innerDeviceId: device.innerDeviceId,
        actorId: cluster.ownerUserId as MiniActorId
      });
      await this.context.audit.authEvents.append({
        event: "device_self_revoked",
        outcome: "ok",
        clusterId: device.clusterId,
        innerDeviceId: device.innerDeviceId
      });
      sendJson(res, 200, { ok: true, revoked: true, innerDeviceId: device.innerDeviceId });
    } catch (err) {
      const status = err instanceof MiniRegistryError ? err.httpStatus : 500;
      const code = err instanceof MiniRegistryError ? err.code : "self_revoke_failed";
      sendJson(res, status, { error: code });
    }
  }

  private async handleEnrollBootstrap(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.enrollIpLimiter.allow(getClientIp(req), this.now())) {
      sendJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonLimited(req, MAX_ENROLL_BODY_BYTES);
    } catch (err) {
      const tooLarge = err instanceof Error && err.message === "payload_too_large";
      sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? "payload_too_large" : "invalid_json" });
      return;
    }
    const parsed = z
      .object({
        enrollToken: z.string().min(8).max(256),
        innerDeviceId: z.string().min(1).max(64),
        displayName: z.string().min(1).max(80),
        platform: z.string().min(1).max(64)
      })
      .strict()
      .safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    try {
      const redeemed = await this.context.registry.redeemEnrollToken({
        plaintextToken: parsed.data.enrollToken,
        innerDeviceId: parsed.data.innerDeviceId,
        displayName: parsed.data.displayName,
        platform: parsed.data.platform
      });
      await this.context.audit.authEvents.append({
        event: "device_enrolled",
        outcome: "ok",
        clusterId: redeemed.cluster.clusterId,
        innerDeviceId: redeemed.device.innerDeviceId
      });
      const payload = MiniEnrollBootstrapResultSchema.parse({
        clusterId: redeemed.cluster.clusterId,
        innerDeviceId: redeemed.device.innerDeviceId,
        wireDeviceId: redeemed.wireDeviceId,
        deviceToken: redeemed.deviceToken,
        gatewayUrl: this.wsUrl.replace(/^ws:/, "wss:"),
        accessMode: redeemed.cluster.accessMode,
        minAgentVersion: this.context.minAgentVersion
      });
      sendJson(res, 200, payload);
    } catch (err) {
      const status = err instanceof MiniRegistryError ? err.httpStatus : 403;
      const code = err instanceof MiniRegistryError ? err.code : "enroll_failed";
      await this.context.audit.authEvents.append({
        event: "device_enroll_denied",
        outcome: "denied",
        reason: code
      });
      sendJson(res, status, { error: code });
    }
  }

  private async handleMcpEndpoint(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> {
    if (url.searchParams.has("cluster")) {
      sendJson(res, 400, { error: "invalid_cluster_selector" });
      return;
    }
    const auth = this.context.oauth.authenticateBearerForMcp(req, url.pathname);
    if (!auth.ok) {
      sendJson(
        res,
        auth.httpStatus,
        { error: auth.code },
        auth.wwwAuthenticate ? { "www-authenticate": auth.wwwAuthenticate } : undefined
      );
      return;
    }

    const headerSid =
      typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
    let sessionId = headerSid;
    if (sessionId) {
      const pinned = this.mcpSessions.get(sessionId);
      if (
        !pinned ||
        !constantTimeStringEqual(pinned.googleSub, auth.user.googleSub ?? "") ||
        pinned.clusterId !== auth.cluster.clusterId
      ) {
        sendJson(res, 404, { error: "Session not found" });
        return;
      }
    } else {
      if (this.mcpSessions.size >= MAX_MCP_SESSIONS) {
        const oldest = this.mcpSessions.keys().next().value;
        if (oldest) this.mcpSessions.delete(oldest);
      }
      sessionId = randomBytes(24).toString("base64url");
      this.mcpSessions.set(sessionId, {
        sessionId,
        userId: auth.user.userId,
        googleSub: auth.user.googleSub ?? "",
        clusterId: auth.cluster.clusterId,
        createdAtMs: this.now()
      });
    }

    if (req.method === "GET" && !this.options.onMcpRequest) {
      const lease = await this.context.tenantManager.acquire(auth.cluster.clusterId);
      let leaseReleased = false;
      const releaseLeaseOnce = () => {
        if (!leaseReleased) {
          leaseReleased = true;
          lease.release();
        }
      };
      const streamId = randomBytes(12).toString("hex");
      const controller = new AbortController();
      try {
        applyMiniSecurityHeaders(res);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "mcp-session-id": sessionId,
          connection: "keep-alive"
        });
        res.write(`: connected ${auth.cluster.clusterId}\n\n`);
        const cleanup = () => {
          this.context.hub.unregisterSseStream(streamId);
          releaseLeaseOnce();
          if (!res.writableEnded) res.end();
        };
        controller.signal.addEventListener("abort", cleanup, { once: true });
        req.once("close", cleanup);
        res.once("close", cleanup);
        this.context.hub.registerSseStream({
          streamId,
          userId: auth.user.userId,
          clusterId: auth.cluster.clusterId,
          controller,
          onRelease: releaseLeaseOnce
        });
        if (req.destroyed || res.writableEnded || res.destroyed) {
          cleanup();
        }
      } catch (err) {
        this.context.hub.unregisterSseStream(streamId);
        releaseLeaseOnce();
        throw err;
      }
      return;
    }

    await this.context.tenantManager.withTenant(auth.cluster.clusterId, async () => {
      if (this.options.onMcpRequest) {
        await this.options.onMcpRequest(req, res, url, auth, sessionId, this.context);
        return;
      }
      const rawToolsets = url.searchParams.get("toolsets") ?? url.searchParams.get("tools");
      const requested = rawToolsets ? rawToolsets.split(",") : null;
      const effectiveToolsets = Array.from(intersectMiniToolsets(requested));
      let rpcBody: unknown = {};
      if (req.method === "POST") {
        try {
          rpcBody = await readJsonLimited(req, MAX_MCP_BODY_BYTES);
        } catch {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }
      }
      const rpcId =
        typeof rpcBody === "object" && rpcBody !== null && "id" in rpcBody
          ? (rpcBody as { id?: unknown }).id
          : null;
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            clusterId: auth.cluster.clusterId,
            toolsets: effectiveToolsets,
            devices: this.context.hub.listClusterDevices(auth.cluster.clusterId).map(d => ({
              deviceId: d.innerDeviceId,
              agentVersion: d.agentVersion,
              outdated: d.outdated
            }))
          }
        },
        { "mcp-session-id": sessionId }
      );
    });
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    handleMiniAgentUpgrade(
      {
        context: this.context,
        miniHostname: this.miniHostname,
        adminHostname: this.adminHostname,
        miniOrigin: this.miniOrigin,
        helloTimeoutMs: this.options.helloTimeoutMs,
        now: this.now,
        isClosed: () => this.closed,
        wss: this.wss,
        preAuthSockets: this.preAuthSockets,
        aliveSockets: this.aliveSockets,
        wsIpLimiter: this.wsIpLimiter,
        wsTokenLimiter: this.wsTokenLimiter
      },
      req,
      socket,
      head
    );
  }
}

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { MINI_CLUSTER_ID_HEX_RE, MINI_USER_ID_RE } from "../shared/mini-types.js";
import {
  escapeHtml,
  isSameOriginAction,
  readJsonBody,
  renderLoginPage,
  renderMiniShellPage,
  sendHtml,
  sendJson
} from "./dashboard-html.js";
import { sanitizeMainNextPath } from "./dashboard-launcher.js";
import { MAIN_MINI_PROXY_CLIENT_SCRIPT } from "./dashboard-mini-proxy-client.js";
import type { DashboardDeps } from "./dashboard-types.js";
import { MiniFederationError, type MiniFederatedUser } from "./mini-federation.js";

const DEFAULT_ADMIN_MINI_PUBLIC_URL = "https://admin-mini.nomsod.net";
const PAGE_USER_RE = /^\/mini\/([^/]+)\/?$/;
const PAGE_CLUSTER_RE = /^\/mini\/([^/]+)\/([^/]+)\/?$/;
const API_USER_RE = /^\/mini\/api\/users\/([^/]+)$/;
const API_USER_ACTION_RE = /^\/mini\/api\/users\/([^/]+)\/(status|reset-sub|clusters)$/;
const API_CLUSTER_ACTION_RE =
  /^\/mini\/api\/users\/([^/]+)\/clusters\/([^/]+)\/(status|quotas|access-mode|device\/revoke)$/;

const ALLOWED_ACCESS_MODES = new Set<string>(["managed", "on-demand", "disabled"]);

function resolveAdminMiniUrl(deps: DashboardDeps): string {
  const raw = deps.miniFederation?.adminMiniPublicUrl ?? deps.adminMiniPublicUrl ?? DEFAULT_ADMIN_MINI_PUBLIC_URL;
  return raw.trim().replace(/\/+$/, "");
}

function buildAdminDeepLink(base: string, userId?: string, clusterId?: string): string {
  if (userId && clusterId) {
    return `${base}/u/${encodeURIComponent(userId)}/c/${encodeURIComponent(clusterId)}`;
  }
  if (userId) {
    return `${base}/u/${encodeURIComponent(userId)}`;
  }
  return base;
}

function hasJsonContentType(req: IncomingMessage): boolean {
  const raw = String(req.headers["content-type"] ?? "").trim().toLowerCase();
  return raw === "application/json" || raw.startsWith("application/json;");
}

function sendProxyError(res: ServerResponse, err: unknown): void {
  if (err instanceof MiniFederationError) {
    sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
    return;
  }
  if (err instanceof Error && err.message === "payload_too_large") {
    sendJson(res, 413, { ok: false, error: "payload_too_large" });
    return;
  }
  if (err instanceof Error && (err.message === "invalid_json_object" || err instanceof SyntaxError)) {
    sendJson(res, 400, { ok: false, error: "invalid_json" });
    return;
  }
  sendJson(res, 502, { ok: false, error: "mini_proxy_error" });
}

function requireJsonMutation(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  publicBaseUrl?: string
): boolean {
  if (!isSameOriginAction(req, url, true, publicBaseUrl)) {
    sendJson(res, 403, { ok: false, error: "cross_origin_forbidden" });
    return false;
  }
  if (!hasJsonContentType(req)) {
    sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
    return false;
  }
  return true;
}

async function handleMiniProxyApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  actorEmail: string,
  deps: DashboardDeps
): Promise<void> {
  const pathname = url.pathname;
  const federation = deps.miniFederation;

  // Match strictly against the lifecycle-only route allowlist (all data-plane and disabled routes return 404).
  if (pathname === "/mini/api/users") {
    if (method !== "GET" && method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }
    if (method === "POST" && !requireJsonMutation(req, res, url, deps.publicBaseUrl)) return;
    if (!federation) {
      sendJson(res, 503, { ok: false, error: "mini_not_configured" });
      return;
    }
    if (method === "GET") {
      const users = await federation.listUsers(actorEmail);
      sendJson(res, 200, { ok: true, users });
      return;
    }
    const body = await readJsonBody(req, 16_384);
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const initialSlug = typeof body.initialSlug === "string" ? body.initialSlug.trim() : "";
    const initialClusterName =
      typeof body.initialClusterName === "string" && body.initialClusterName.trim()
        ? body.initialClusterName.trim()
        : undefined;
    const created = await federation.createUserInvite(actorEmail, {
      email,
      displayName,
      initialSlug,
      ...(initialClusterName ? { initialClusterName } : {})
    });
    sendJson(res, 201, { ok: true, ...created });
    return;
  }

  const userMatch = API_USER_RE.exec(pathname);
  if (userMatch?.[1]) {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }
    const userId = userMatch[1];
    if (!MINI_USER_ID_RE.test(userId)) {
      sendJson(res, 404, { ok: false, error: "user_not_found" });
      return;
    }
    if (!federation) {
      sendJson(res, 503, { ok: false, error: "mini_not_configured" });
      return;
    }
    const user = await federation.getUser(actorEmail, userId);
    sendJson(res, 200, { ok: true, user });
    return;
  }

  const userActionMatch = API_USER_ACTION_RE.exec(pathname);
  if (userActionMatch?.[1] && userActionMatch[2]) {
    const userId = userActionMatch[1];
    const action = userActionMatch[2];
    if (!MINI_USER_ID_RE.test(userId)) {
      sendJson(res, 404, { ok: false, error: "user_not_found" });
      return;
    }
    if (action === "clusters" && method === "GET") {
      if (!federation) {
        sendJson(res, 503, { ok: false, error: "mini_not_configured" });
        return;
      }
      const clusters = await federation.listClusters(actorEmail, userId);
      sendJson(res, 200, { ok: true, clusters });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }
    if (!requireJsonMutation(req, res, url, deps.publicBaseUrl)) return;
    if (!federation) {
      sendJson(res, 503, { ok: false, error: "mini_not_configured" });
      return;
    }
    const body = await readJsonBody(req, 16_384);
    if (action === "status") {
      const status =
        body.status === "active" || body.status === "suspended" || body.status === "revoked"
          ? body.status
          : null;
      if (!status) {
        sendJson(res, 400, { ok: false, error: "invalid_status" });
        return;
      }
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      const updated = await federation.setUserStatus(actorEmail, { userId, status, reason });
      sendJson(res, 200, { ok: true, ...updated });
      return;
    }
    if (action === "reset-sub") {
      const reason = typeof body.reason === "string" ? body.reason : "";
      const rebindTtlMs =
        typeof body.rebindTtlMs === "number" && Number.isFinite(body.rebindTtlMs)
          ? body.rebindTtlMs
          : undefined;
      const rebindTtlMinutes =
        typeof body.rebindTtlMinutes === "number" && Number.isFinite(body.rebindTtlMinutes)
          ? body.rebindTtlMinutes
          : undefined;
      const revokeDevices = body.revokeDevices === true;
      const result = await federation.resetUserSub(actorEmail, {
        userId,
        reason,
        rebindTtlMs,
        rebindTtlMinutes,
        revokeDevices
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (action === "clusters") {
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      const displayName =
        typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : undefined;
      const created = await federation.createCluster(actorEmail, { userId, slug, displayName });
      sendJson(res, 201, { ok: true, ...created });
      return;
    }
  }

  const clusterActionMatch = API_CLUSTER_ACTION_RE.exec(pathname);
  if (clusterActionMatch?.[1] && clusterActionMatch[2] && clusterActionMatch[3]) {
    const userId = clusterActionMatch[1];
    const clusterId = clusterActionMatch[2];
    const action = clusterActionMatch[3];
    if (!MINI_USER_ID_RE.test(userId) || !MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
      sendJson(res, 404, { ok: false, error: "cluster_not_found" });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }
    if (!requireJsonMutation(req, res, url, deps.publicBaseUrl)) return;
    if (!federation) {
      sendJson(res, 503, { ok: false, error: "mini_not_configured" });
      return;
    }
    const body = await readJsonBody(req, 16_384);
    if (action === "status") {
      const status =
        body.status === "active" || body.status === "suspended" || body.status === "revoked"
          ? body.status
          : null;
      if (!status) {
        sendJson(res, 400, { ok: false, error: "invalid_status" });
        return;
      }
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      const updated = await federation.setClusterStatus(actorEmail, { userId, clusterId, status, reason });
      sendJson(res, 200, { ok: true, ...updated });
      return;
    }
    if (action === "quotas") {
      const maxDevices =
        typeof body.maxDevices === "number" && Number.isFinite(body.maxDevices) ? body.maxDevices : undefined;
      const maxStorageBytes =
        typeof body.maxStorageBytes === "number" && Number.isFinite(body.maxStorageBytes)
          ? body.maxStorageBytes
          : undefined;
      const maxFiles =
        typeof body.maxFiles === "number" && Number.isFinite(body.maxFiles) ? body.maxFiles : undefined;
      if (maxDevices === undefined && maxStorageBytes === undefined && maxFiles === undefined) {
        sendJson(res, 400, { ok: false, error: "empty_quotas" });
        return;
      }
      const updated = await federation.setClusterQuotas(actorEmail, {
        userId,
        clusterId,
        maxDevices,
        maxStorageBytes,
        maxFiles
      });
      sendJson(res, 200, { ok: true, ...updated });
      return;
    }
    if (action === "device/revoke") {
      const rawId = typeof body.innerDeviceId === "string" ? body.innerDeviceId : body.deviceId;
      const innerDeviceId = typeof rawId === "string" ? rawId.trim() : "";
      if (!innerDeviceId) {
        sendJson(res, 400, { ok: false, error: "missing_device_id" });
        return;
      }
      const revoked = await federation.revokeDevice(actorEmail, { userId, clusterId, innerDeviceId });
      sendJson(res, 200, { ok: true, ...revoked });
      return;
    }
    if (action === "access-mode") {
      const mode = typeof body.accessMode === "string" ? body.accessMode.trim() : "";
      if (!ALLOWED_ACCESS_MODES.has(mode)) {
        sendJson(res, 400, { ok: false, error: "invalid_access_mode" });
        return;
      }
      const ttlHours =
        typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours) ? body.ttlHours : undefined;
      const onDemandGrantExpiresAtMs =
        typeof body.onDemandGrantExpiresAtMs === "number" && Number.isFinite(body.onDemandGrantExpiresAtMs)
          ? body.onDemandGrantExpiresAtMs
          : undefined;
      const updated = await federation.setClusterAccessMode(actorEmail, {
        userId,
        clusterId,
        accessMode: mode as "managed" | "on-demand" | "disabled",
        ttlHours,
        onDemandGrantExpiresAtMs
      });
      sendJson(res, 200, { ok: true, ...updated });
      return;
    }
  }

  // Strictly reject all data-plane and disabled routes with 404 (Decision 1a / Spec Section 7.3).
  sendJson(res, 404, { ok: false, error: "not_found" });
}

/**
 * Handles `/mini`, `/mini/<userId>`, `/mini/<userId>/<clusterId>`, and the lifecycle-only
 * `/mini/api/*` JSON surface mounted inside Main (`main-mini-proxy`).
 */
export async function handleMainMiniProxy(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  deps: DashboardDeps
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== "/mini" && !pathname.startsWith("/mini/")) {
    return false;
  }

  const isApi = pathname === "/mini/api" || pathname.startsWith("/mini/api/");
  const session = deps.oauth.verifyDashboardSession(req);
  if (!session) {
    if (isApi) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
    } else if (method === "GET") {
      const safeNext = sanitizeMainNextPath(`${pathname}${url.search}`);
      sendHtml(
        res,
        200,
        renderLoginPage(deps.version, deps.oauth.isGoogleAuthEnabled(), {
          nextPath: safeNext === "/" ? undefined : safeNext
        })
      );
    } else {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }
    return true;
  }

  if (isApi) {
    try {
      await handleMiniProxyApi(req, res, url, method, session.email, deps);
    } catch (err) {
      sendProxyError(res, err);
    }
    return true;
  }

  if (method !== "GET") {
    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }

  let selectedUserId: string | undefined;
  let selectedClusterId: string | undefined;
  if (pathname !== "/mini" && pathname !== "/mini/") {
    const clusterMatch = PAGE_CLUSTER_RE.exec(pathname);
    const userMatch = clusterMatch ? null : PAGE_USER_RE.exec(pathname);
    if (clusterMatch?.[1] && clusterMatch[2]) {
      selectedUserId = clusterMatch[1];
      selectedClusterId = clusterMatch[2];
      if (!MINI_USER_ID_RE.test(selectedUserId) || !MINI_CLUSTER_ID_HEX_RE.test(selectedClusterId)) {
        sendJson(res, 404, { ok: false, error: "cluster_not_found" });
        return true;
      }
    } else if (userMatch?.[1]) {
      selectedUserId = userMatch[1];
      if (!MINI_USER_ID_RE.test(selectedUserId)) {
        sendJson(res, 404, { ok: false, error: "user_not_found" });
        return true;
      }
    } else {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return true;
    }
  }

  const adminMiniPublicUrl = resolveAdminMiniUrl(deps);
  const federation = deps.miniFederation;
  let users: MiniFederatedUser[] = [];
  let loadError: string | null = null;
  if (federation) {
    try {
      if (selectedUserId) {
        const user = await federation.getUser(session.email, selectedUserId);
        if (selectedClusterId && !user.clusters.some(c => c.clusterId === selectedClusterId)) {
          sendJson(res, 404, { ok: false, error: "cluster_not_found" });
          return true;
        }
        users = [user];
      } else {
        users = await federation.listUsers(session.email);
      }
    } catch (err) {
      if (err instanceof MiniFederationError && err.status === 404) {
        sendJson(res, 404, { ok: false, error: err.code });
        return true;
      }
      loadError = err instanceof MiniFederationError ? err.code : "mini_rpc_unreachable";
    }
  }

  const deepLink = buildAdminDeepLink(adminMiniPublicUrl, selectedUserId, selectedClusterId);
  const crumbParts = [`<a class="mini-crumb" href="/">Home</a>`, `<span class="mini-crumb-sep">/</span>`];
  if (selectedUserId) {
    crumbParts.push(`<a class="mini-crumb" href="/mini">Mini</a>`);
    crumbParts.push(`<span class="mini-crumb-sep">/</span>`);
    crumbParts.push(`<span class="mini-crumb mini-mono">${escapeHtml(selectedUserId)}</span>`);
    if (selectedClusterId) {
      crumbParts.push(`<span class="mini-crumb-sep">/</span>`);
      crumbParts.push(`<span class="mini-crumb mini-mono">${escapeHtml(selectedClusterId)}</span>`);
    }
  } else {
    crumbParts.push(`<span class="mini-crumb">Mini Lifecycle</span>`);
  }

  const styleNonce = randomBytes(16).toString("base64");
  const scriptNonce = randomBytes(16).toString("base64");
  const bodyHtml = `<nav class="mini-strip" aria-label="Breadcrumb">
    <div class="mini-strip-left">${crumbParts.join("")}</div>
    <div class="mini-strip-right">
      <a class="btn-link" href="${escapeHtml(deepLink)}" target="_blank" rel="noopener noreferrer">Open Mini Admin</a>
    </div>
  </nav>
  <div id="miniProxyRoot" class="mini-launcher-grid"></div>`;

  const html = renderMiniShellPage({
    title: "Nomsod Mini — Lifecycle Panel",
    brandLabel: "Nomsod MCP",
    version: deps.version,
    email: session.email,
    homeHref: "/",
    logoutUrl: "/dashboard/logout",
    styleNonce,
    scriptNonce,
    extraHeaderHtml: `<a class="btn-link" href="/">Home</a><a class="btn-link" href="/main">Main</a>`,
    bodyHtml,
    extraDataJson: {
      id: "nomsodMiniProxyData",
      value: {
        configured: Boolean(federation),
        adminMiniPublicUrl,
        selectedUserId: selectedUserId ?? null,
        selectedClusterId: selectedClusterId ?? null,
        users,
        error: loadError
      }
    },
    scripts: [MAIN_MINI_PROXY_CLIENT_SCRIPT]
  });
  sendHtml(res, 200, html, undefined, scriptNonce, styleNonce);
  return true;
}

import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { z } from "zod";
import { buildDashboardCsp, escapeHtml } from "../dashboard-ui/html.js";
import {
  computeEffectiveClusterStatus,
  MINI_CLUSTER_ID_HEX_RE,
  type MiniActorId
} from "../shared/mini-types.js";
import {
  applyMiniSecurityHeaders,
  buildHostCookie,
  parseStrictSingleCookie,
  readBoundedText
} from "./mini-oauth-helpers.js";
import { constantTimeStringEqual } from "./mini-policy.js";
import type { MiniServerContext } from "./server-types.js";
import {
  FixedWindowRateLimiter,
  getClientIp,
  readJsonLimited,
  sendMiniJson
} from "./server-helpers.js";
import { MiniRegistryError } from "./tenant-registry.js";
import { isValidFormPostOrigin, mintCspNonces, sendStrictMiniHtml } from "./ui-shared.js";

const DESKTOP_BIND_COOKIE = "__Host-nomsod_mini_desk";
const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
const MAX_PENDING_REQUESTS = 256;
const MAX_EXCHANGE_CODES = 256;
const MAX_FORM_BYTES = 8 * 1024;
const MAX_JSON_BYTES = 8 * 1024;

const PKCE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const STATE_RE = /^[A-Za-z0-9_.-]{16,128}$/;
const ALLOWED_PLATFORMS = new Set(["win32", "darwin", "linux"]);

interface PendingDesktopRequest {
  reqId: string;
  bindToken: string;
  csrfToken: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  deviceName: string;
  platform: string;
  expiresAtMs: number;
}

interface PendingDesktopCode {
  code: string;
  userId: string;
  userEmail: string;
  clusterId: string;
  innerDeviceId: string;
  displayName: string;
  platform: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAtMs: number;
}

const ExchangeBodySchema = z
  .object({
    code: z.string().startsWith("nmdc_").min(20).max(160),
    codeVerifier: z.string().regex(PKCE_RE),
    redirectUri: z.string().min(16).max(256)
  })
  .strict();

const APPROVE_STYLES = `
:root {
  color-scheme: dark;
  --bg: #0a0a0c;
  --panel: #121216;
  --panel-2: #18181d;
  --border: #26262e;
  --text: #f4f4f6;
  --muted: #a1a1aa;
  --warn-bg: #2a2110;
  --warn-bd: #5e471c;
  --warn-fg: #f3cc7a;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  line-height: 1.5;
}
.card {
  width: 100%;
  max-width: 460px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 26px;
}
.brand {
  font-size: 13px;
  font-weight: 700;
  color: var(--muted);
  letter-spacing: 0.02em;
  text-transform: uppercase;
  margin-bottom: 6px;
}
h1 {
  margin: 0 0 6px;
  font-size: 22px;
  line-height: 1.25;
}
.sub {
  margin: 0 0 18px;
  color: var(--muted);
  font-size: 13.5px;
}
.account-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--panel-2);
  border: 1px solid var(--border);
  margin-bottom: 18px;
  font-size: 13px;
}
.account-email {
  font-weight: 600;
  word-break: break-all;
}
.switch-link {
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}
.switch-link:hover { color: var(--text); }
.field {
  margin-bottom: 14px;
}
label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--muted);
  margin-bottom: 6px;
}
input[type="text"], select {
  width: 100%;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #09090b;
  color: var(--text);
  font-size: 14px;
}
.ws-static {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #09090b;
  font-size: 13.5px;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ws-meta { color: var(--muted); font-size: 12.5px; }
.note {
  margin: 14px 0 18px;
  font-size: 12.5px;
  color: var(--muted);
}
.warn {
  margin: 0 0 16px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn-fg);
  font-size: 13px;
}
.actions {
  display: flex;
  gap: 10px;
}
button, .btn-link {
  flex: 1;
  padding: 10px 14px;
  border-radius: 9px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  text-align: center;
  text-decoration: none;
  border: 1px solid var(--border);
  background: var(--panel-2);
  color: var(--text);
}
.btn-primary {
  background: #f4f4f6;
  color: #0a0a0c;
  border-color: #f4f4f6;
}
.btn-primary:hover { background: #e2e2e7; }
.btn-primary:disabled { opacity: 0.45; cursor: not-allowed; }
`;

function validateLoopbackRedirectUri(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length > 128) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.hostname !== "127.0.0.1") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.port || !/^\d{4,5}$/.test(parsed.port)) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) return null;
  if (parsed.pathname !== "/callback") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  return `http://127.0.0.1:${port}/callback`;
}

function sanitizeDeviceName(raw: string | null | undefined, fallback = "Desktop"): string {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

function makeInnerDeviceId(displayName: string, platform: string): string {
  const fallbackSlug = platform === "darwin" ? "mac-device" : platform === "win32" ? "win-device" : "device";
  const slug =
    displayName
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || fallbackSlug;
  return `${slug}-${randomBytes(4).toString("hex")}`;
}

function platformLabel(platform: string): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return "Desktop";
}

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function renderStatusHtml(title: string, heading: string, message: string, styleNonce: string, backHref?: string): string {
  const linkHtml = backHref
    ? `<div class="actions"><a class="btn-link" href="${escapeHtml(backHref)}">Open Web Portal</a></div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="icon" type="image/x-icon" href="/favicon.ico" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>${escapeHtml(title)}</title>
<style nonce="${escapeHtml(styleNonce)}">${APPROVE_STYLES}</style>
</head>
<body>
<main class="card">
  <div class="brand">Nomsod Mini</div>
  <h1>${escapeHtml(heading)}</h1>
  <p class="sub">${escapeHtml(message)}</p>
  ${linkHtml}
</main>
</body>
</html>`;
}

export class MiniDesktopEnrollService {
  private readonly wsUrl: string;
  private readonly now: () => number;
  private readonly pendingRequests = new Map<string, PendingDesktopRequest>();
  private readonly exchangeCodes = new Map<string, PendingDesktopCode>();
  private readonly ipLimiter = new FixedWindowRateLimiter(30);

  constructor(opts: { wsUrl: string; now: () => number }) {
    this.wsUrl = opts.wsUrl;
    this.now = opts.now;
  }

  private prune(nowMs: number): void {
    for (const [k, v] of this.pendingRequests.entries()) {
      if (nowMs > v.expiresAtMs) this.pendingRequests.delete(k);
    }
    for (const [k, v] of this.exchangeCodes.entries()) {
      if (nowMs > v.expiresAtMs) this.exchangeCodes.delete(k);
    }
  }

  private sendErrorPage(
    res: ServerResponse,
    status: number,
    heading: string,
    message: string,
    extraHeaders?: Record<string, string>
  ): void {
    const { styleNonce } = mintCspNonces();
    const html = renderStatusHtml(`${heading} — Nomsod Mini`, heading, message, styleNonce, "/portal");
    sendStrictMiniHtml(res, status, html, { styleNonce }, extraHeaders);
  }

  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ): Promise<boolean> {
    const pathname = url.pathname;
    if (pathname === "/enroll/desktop/start") {
      if (req.method !== "GET") {
        sendMiniJson(res, 405, { error: "method_not_allowed" }, { allow: "GET" });
        return true;
      }
      this.handleStart(req, res, url, ctx);
      return true;
    }
    if (pathname === "/enroll/desktop/approve") {
      if (req.method === "GET") {
        this.handleApproveGet(req, res, url, ctx);
        return true;
      }
      if (req.method === "POST") {
        await this.handleApprovePost(req, res, url, ctx);
        return true;
      }
      sendMiniJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, POST" });
      return true;
    }
    if (pathname === "/enroll/desktop/exchange") {
      if (req.method !== "POST") {
        sendMiniJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
        return true;
      }
      await this.handleExchange(req, res, ctx);
      return true;
    }
    return false;
  }

  private handleStart(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ): void {
    const nowMs = this.now();
    if (!this.ipLimiter.allow(getClientIp(req), nowMs)) {
      this.sendErrorPage(res, 429, "Too many requests", "Please wait a minute and click Sign in with Google from the Nomsod Mini tray icon again.");
      return;
    }
    const redirectUri = validateLoopbackRedirectUri(url.searchParams.get("redirect_uri"));
    const codeChallenge = (url.searchParams.get("code_challenge") ?? "").trim();
    const codeChallengeMethod = (url.searchParams.get("code_challenge_method") ?? "").trim();
    const state = (url.searchParams.get("state") ?? "").trim();
    const rawPlatform = (url.searchParams.get("platform") ?? "").trim().toLowerCase();
    const platform = ALLOWED_PLATFORMS.has(rawPlatform) ? rawPlatform : "unknown";
    const deviceName = sanitizeDeviceName(url.searchParams.get("device_name"), `${platformLabel(platform)} PC`);
    const forceLogin = url.searchParams.get("prompt") === "login";

    if (!redirectUri || codeChallengeMethod !== "S256" || !PKCE_RE.test(codeChallenge) || !STATE_RE.test(state)) {
      this.sendErrorPage(
        res,
        400,
        "Invalid sign-in request",
        "Start desktop sign-in directly from the Nomsod Mini tray or menu bar icon."
      );
      return;
    }

    this.prune(nowMs);
    if (this.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      const oldest = this.pendingRequests.keys().next().value;
      if (oldest) this.pendingRequests.delete(oldest);
    }

    const reqId = randomBytes(24).toString("base64url");
    const bindToken = randomBytes(24).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    this.pendingRequests.set(reqId, {
      reqId,
      bindToken,
      csrfToken,
      redirectUri,
      codeChallenge,
      state,
      deviceName,
      platform,
      expiresAtMs: nowMs + REQUEST_TTL_MS
    });

    const approvePath = `/enroll/desktop/approve?req=${encodeURIComponent(reqId)}`;
    const auth = forceLogin ? { ok: false as const, code: "reauth" } : ctx.oauth.authenticatePortalSession(req);
    const location = auth.ok
      ? approvePath
      : `/portal/login?next=${encodeURIComponent(approvePath)}`;

    applyMiniSecurityHeaders(res);
    res.writeHead(302, {
      location,
      "set-cookie": buildHostCookie(DESKTOP_BIND_COOKIE, bindToken, Math.floor(REQUEST_TTL_MS / 1000))
    });
    res.end();
  }

  private lookupBoundRequest(req: IncomingMessage, reqId: string, nowMs: number): PendingDesktopRequest | null {
    if (!reqId || reqId.length > 128) return null;
    this.prune(nowMs);
    const pending = this.pendingRequests.get(reqId);
    if (!pending || nowMs > pending.expiresAtMs) return null;
    const cookie = parseStrictSingleCookie(req, DESKTOP_BIND_COOKIE);
    if (!cookie.ok || !cookie.value) return null;
    if (!constantTimeStringEqual(cookie.value, pending.bindToken)) return null;
    return pending;
  }

  private handleApproveGet(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ): void {
    const nowMs = this.now();
    const reqId = (url.searchParams.get("req") ?? "").trim();
    const pending = this.lookupBoundRequest(req, reqId, nowMs);
    if (!pending) {
      this.sendErrorPage(
        res,
        400,
        "Sign-in session expired",
        "This desktop sign-in request has expired or was opened in a different browser. Click Sign in with Google in the Nomsod Mini tray icon to try again."
      );
      return;
    }

    const auth = ctx.oauth.authenticatePortalSession(req);
    if (!auth.ok) {
      const approvePath = `/enroll/desktop/approve?req=${encodeURIComponent(reqId)}`;
      applyMiniSecurityHeaders(res);
      res.writeHead(302, {
        location: `/portal/login?next=${encodeURIComponent(approvePath)}`
      });
      res.end();
      return;
    }

    const user = auth.user;
    const snap = ctx.registry.getSnapshot();
    const activeWorkspaces = snap.clusters
      .filter(c => c.ownerUserId === user.userId && computeEffectiveClusterStatus(c, user, nowMs) === "active")
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map(c => {
        const activeDevices = snap.devices.filter(d => d.clusterId === c.clusterId && d.status === "active").length;
        return { cluster: c, activeDevices, maxDevices: c.quotas.maxDevices };
      });

    const preferredId =
      (user.defaultClusterId && activeWorkspaces.some(w => w.cluster.clusterId === user.defaultClusterId)
        ? user.defaultClusterId
        : activeWorkspaces[0]?.cluster.clusterId) ?? "";

    const hasAvailableSlot = activeWorkspaces.some(w => w.activeDevices < w.maxDevices);
    const errorCode = url.searchParams.get("err") ?? "";
    let warnHtml = "";
    if (activeWorkspaces.length === 0) {
      warnHtml = `<div class="warn">Your account does not have an active workspace yet. Contact your administrator.</div>`;
    } else if (!hasAvailableSlot || errorCode === "max_devices") {
      warnHtml = `<div class="warn">This workspace has reached its maximum device limit. Revoke an unused device in the Web Portal or ask your administrator to increase the quota.</div>`;
    }

    let workspaceFieldHtml = "";
    if (activeWorkspaces.length === 1 && activeWorkspaces[0]) {
      const w = activeWorkspaces[0];
      workspaceFieldHtml = `<div class="field">
        <label>Workspace</label>
        <input type="hidden" name="clusterId" value="${escapeHtml(w.cluster.clusterId)}" />
        <div class="ws-static">
          <span>${escapeHtml(w.cluster.displayName || w.cluster.slug)} (${escapeHtml(w.cluster.slug)})</span>
          <span class="ws-meta">${w.activeDevices}/${w.maxDevices} devices</span>
        </div>
      </div>`;
    } else if (activeWorkspaces.length > 1) {
      const options = activeWorkspaces
        .map(w => {
          const sel = w.cluster.clusterId === preferredId ? " selected" : "";
          const full = w.activeDevices >= w.maxDevices ? " — full" : "";
          return `<option value="${escapeHtml(w.cluster.clusterId)}"${sel}>${escapeHtml(w.cluster.displayName || w.cluster.slug)} (${escapeHtml(w.cluster.slug)}) · ${w.activeDevices}/${w.maxDevices} devices${full}</option>`;
        })
        .join("");
      workspaceFieldHtml = `<div class="field">
        <label for="clusterId">Workspace</label>
        <select id="clusterId" name="clusterId">${options}</select>
      </div>`;
    }

    const switchHref = `/portal/login?next=${encodeURIComponent(`/enroll/desktop/approve?req=${reqId}`)}`;
    const disableAllow = activeWorkspaces.length === 0 || !hasAvailableSlot ? " disabled" : "";
    const { styleNonce } = mintCspNonces();
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="icon" type="image/x-icon" href="/favicon.ico" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>Connect Computer — Nomsod Mini</title>
<style nonce="${escapeHtml(styleNonce)}">${APPROVE_STYLES}</style>
</head>
<body>
<main class="card">
  <div class="brand">Nomsod Mini · ${escapeHtml(platformLabel(pending.platform))}</div>
  <h1>Connect this computer?</h1>
  <p class="sub">Approve only if you just clicked <strong>Sign in with Google</strong> on this device.</p>
  <div class="account-box">
    <!--email_off--><span class="account-email">${escapeHtml(user.email)}</span><!--/email_off-->
    <a class="switch-link" href="${escapeHtml(switchHref)}">Switch account</a>
  </div>
  ${warnHtml}
  <form method="POST" action="/enroll/desktop/approve">
    <input type="hidden" name="req" value="${escapeHtml(reqId)}" />
    <input type="hidden" name="csrf" value="${escapeHtml(pending.csrfToken)}" />
    <div class="field">
      <label for="deviceName">Computer Name</label>
      <input id="deviceName" name="deviceName" type="text" required maxlength="80" value="${escapeHtml(pending.deviceName)}" />
    </div>
    ${workspaceFieldHtml}
    <p class="note">Connected computers can be disconnected or switched between <code>managed</code>, <code>on-demand</code>, and <code>disabled</code> admin access anytime in the <a href="/portal" target="_blank" rel="noopener noreferrer">Web Portal</a>.</p>
    <div class="actions">
      <button type="submit" name="decision" value="deny">Cancel</button>
      <button type="submit" name="decision" value="allow" class="btn-primary"${disableAllow}>Allow This Computer</button>
    </div>
  </form>
</main>
</body>
</html>`;
    const loopbackOrigin = new URL(pending.redirectUri).origin;
    const approveCsp = buildDashboardCsp(undefined, styleNonce).replace(
      "form-action 'self'",
      `form-action 'self' ${loopbackOrigin}`
    );
    sendStrictMiniHtml(res, 200, html, { styleNonce }, { "content-security-policy": approveCsp });
  }

  private async handleApprovePost(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ): Promise<void> {
    if (!isValidFormPostOrigin(req, url, ctx.miniPublicUrl)) {
      this.sendErrorPage(res, 403, "Request blocked", "Cross-origin approval submissions are not permitted.");
      return;
    }
    const rawCt = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (rawCt !== "application/x-www-form-urlencoded") {
      this.sendErrorPage(res, 415, "Unsupported format", "Expected standard form submission.");
      return;
    }
    let rawBody: string;
    try {
      rawBody = await readBoundedText(req, MAX_FORM_BYTES);
    } catch {
      this.sendErrorPage(res, 413, "Request too large", "Approval payload exceeded allowed size.");
      return;
    }

    const params = new URLSearchParams(rawBody);
    const nowMs = this.now();
    const reqId = (params.get("req") ?? "").trim();
    const csrf = (params.get("csrf") ?? "").trim();
    const pending = this.lookupBoundRequest(req, reqId, nowMs);
    if (!pending || !csrf || !constantTimeStringEqual(csrf, pending.csrfToken)) {
      this.sendErrorPage(
        res,
        400,
        "Sign-in session expired",
        "Please click Sign in with Google from the Nomsod Mini tray icon to start again."
      );
      return;
    }

    const auth = ctx.oauth.authenticatePortalSession(req);
    if (!auth.ok) {
      const approvePath = `/enroll/desktop/approve?req=${encodeURIComponent(reqId)}`;
      applyMiniSecurityHeaders(res);
      res.writeHead(302, {
        location: `/portal/login?next=${encodeURIComponent(approvePath)}`
      });
      res.end();
      return;
    }

    const clearBind = buildHostCookie(DESKTOP_BIND_COOKIE, "", 0);
    const decision = (params.get("decision") ?? "allow").trim();
    if (decision === "deny") {
      this.pendingRequests.delete(reqId);
      const dest = new URL(pending.redirectUri);
      dest.searchParams.set("error", "access_denied");
      dest.searchParams.set("state", pending.state);
      applyMiniSecurityHeaders(res);
      res.writeHead(302, { location: dest.toString(), "set-cookie": clearBind });
      res.end();
      return;
    }

    const user = auth.user;
    const clusterId = (params.get("clusterId") ?? "").trim();
    if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
      this.sendErrorPage(res, 400, "Invalid workspace", "Select a valid active workspace.");
      return;
    }
    const snap = ctx.registry.getSnapshot();
    const cluster = snap.clusters.find(
      c => c.clusterId === clusterId && c.ownerUserId === user.userId
    );
    if (!cluster || computeEffectiveClusterStatus(cluster, user, nowMs) !== "active") {
      this.sendErrorPage(res, 403, "Workspace unavailable", "Selected workspace is not active.");
      return;
    }
    const activeCount = snap.devices.filter(
      d => d.clusterId === cluster.clusterId && d.status === "active"
    ).length;
    if (activeCount >= cluster.quotas.maxDevices) {
      applyMiniSecurityHeaders(res);
      res.writeHead(302, {
        location: `/enroll/desktop/approve?req=${encodeURIComponent(reqId)}&err=max_devices`
      });
      res.end();
      return;
    }

    this.pendingRequests.delete(reqId);
    const displayName = sanitizeDeviceName(params.get("deviceName"), pending.deviceName);
    const innerDeviceId = makeInnerDeviceId(displayName, pending.platform);

    if (this.exchangeCodes.size >= MAX_EXCHANGE_CODES) {
      const oldest = this.exchangeCodes.keys().next().value;
      if (oldest) this.exchangeCodes.delete(oldest);
    }
    const code = `nmdc_${randomBytes(24).toString("base64url")}`;
    this.exchangeCodes.set(code, {
      code,
      userId: user.userId,
      userEmail: user.email,
      clusterId: cluster.clusterId,
      innerDeviceId,
      displayName,
      platform: pending.platform,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      expiresAtMs: nowMs + CODE_TTL_MS
    });

    await ctx.audit.authEvents.append({
      event: "desktop_enroll_approved",
      outcome: "ok",
      actorId: user.userId as MiniActorId,
      targetUserId: user.userId,
      clusterId: cluster.clusterId,
      innerDeviceId
    });

    const dest = new URL(pending.redirectUri);
    dest.searchParams.set("code", code);
    dest.searchParams.set("state", pending.state);
    applyMiniSecurityHeaders(res);
    res.writeHead(302, {
      location: dest.toString(),
      "set-cookie": clearBind
    });
    res.end();
  }

  private async handleExchange(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: MiniServerContext
  ): Promise<void> {
    const nowMs = this.now();
    if (!this.ipLimiter.allow(getClientIp(req), nowMs)) {
      sendMiniJson(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonLimited(req, MAX_JSON_BYTES);
    } catch (err) {
      const tooLarge = err instanceof Error && err.message === "payload_too_large";
      sendMiniJson(res, tooLarge ? 413 : 400, { error: tooLarge ? "payload_too_large" : "invalid_json" });
      return;
    }
    const parsed = ExchangeBodySchema.safeParse(body);
    if (!parsed.success) {
      sendMiniJson(res, 400, { error: "invalid_request" });
      return;
    }

    this.prune(nowMs);
    const entry = this.exchangeCodes.get(parsed.data.code);
    if (entry) {
      this.exchangeCodes.delete(parsed.data.code);
    }
    if (
      !entry ||
      nowMs > entry.expiresAtMs ||
      !constantTimeStringEqual(entry.redirectUri, parsed.data.redirectUri) ||
      !constantTimeStringEqual(pkceS256(parsed.data.codeVerifier), entry.codeChallenge)
    ) {
      await ctx.audit.authEvents.append({
        event: "device_enroll_denied",
        outcome: "denied",
        reason: "invalid_desktop_grant"
      });
      sendMiniJson(res, 403, { error: "invalid_grant" });
      return;
    }

    try {
      const issued = await ctx.registry.createEnrollToken({
        userId: entry.userId,
        clusterId: entry.clusterId,
        actorId: entry.userId as MiniActorId,
        label: entry.displayName,
        ttlMs: 60_000,
        nowMs
      });
      const redeemed = await ctx.registry.redeemEnrollToken({
        plaintextToken: issued.plaintextToken,
        innerDeviceId: entry.innerDeviceId,
        displayName: entry.displayName,
        platform: entry.platform,
        nowMs
      });
      await ctx.audit.authEvents.append({
        event: "device_enrolled",
        outcome: "ok",
        actorId: entry.userId as MiniActorId,
        targetUserId: entry.userId,
        clusterId: redeemed.cluster.clusterId,
        innerDeviceId: redeemed.device.innerDeviceId
      });
      const miniBaseUrl = ctx.miniPublicUrl.replace(/\/+$/, "");
      sendMiniJson(res, 200, {
        clusterId: redeemed.cluster.clusterId,
        clusterSlug: redeemed.cluster.slug,
        clusterName: redeemed.cluster.displayName,
        innerDeviceId: redeemed.device.innerDeviceId,
        displayName: redeemed.device.displayName,
        wireDeviceId: redeemed.wireDeviceId,
        deviceToken: redeemed.deviceToken,
        gatewayUrl: this.wsUrl.replace(/^ws:/, "wss:"),
        accessMode: redeemed.cluster.accessMode,
        minAgentVersion: ctx.minAgentVersion,
        miniBaseUrl,
        mcpUrl: `${miniBaseUrl}/c/${redeemed.cluster.clusterId}/mcp`,
        portalUrl: `${miniBaseUrl}/portal/c/${redeemed.cluster.clusterId}`,
        userEmail: entry.userEmail
      });
    } catch (err) {
      const status = err instanceof MiniRegistryError ? err.httpStatus : 403;
      const code = err instanceof MiniRegistryError ? err.code : "enroll_failed";
      await ctx.audit.authEvents.append({
        event: "device_enroll_denied",
        outcome: "denied",
        targetUserId: entry.userId,
        clusterId: entry.clusterId,
        reason: code
      });
      sendMiniJson(res, status, { error: code });
    }
  }
}

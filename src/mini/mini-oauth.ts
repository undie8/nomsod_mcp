import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import {
  computeEffectiveClusterStatus,
  normalizeMiniEmail,
  type MiniClusterRecord,
  type MiniMembershipRole,
  type MiniUserRecord
} from "../shared/mini-types.js";
import type { MiniAuditHub } from "./audit-log.js";
import { verifyGoogleIdToken, type JwksKeySource } from "./jwt-jwks.js";
import {
  EXPLICIT_MCP_PATH_RE,
  applyMiniSecurityHeaders,
  buildAuthorizationServerMetadata,
  buildHostCookie,
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  parseCanonicalMcpResource,
  parseStrictSingleCookie,
  readBoundedText,
  sendOAuthJson as sendJson,
  validateSafeNextPath,
  verifyClientSecret
} from "./mini-oauth-helpers.js";
import {
  ADMIN_SESSION_ABS_MS,
  MiniOAuthStore,
  OAUTH_CONSENT_TTL_MS,
  OIDC_STATE_TTL_MS,
  PORTAL_SESSION_ABS_MS,
  computePkceS256,
  isAllowedRedirectUri,
  signAdminSessionCookie,
  verifyAdminSessionCookie,
  type MiniAccessTokenRecord,
  type MiniBrowserSessionRecord
} from "./mini-oauth-store.js";
import { constantTimeStringEqual, verifyLiveCredential } from "./mini-policy.js";
import { MiniRegistryError, type TenantRegistry } from "./tenant-registry.js";

const ALLOWED_OAUTH_SCOPES = new Set(["mcp", "offline_access"]);

function validateRequestedScopes(rawScope: string | null): { ok: true; scope: string } | { ok: false } {
  const trimmed = (rawScope ?? "").trim();
  if (!trimmed) return { ok: true, scope: "mcp" };
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return { ok: false };
  const unique: string[] = [];
  for (const token of tokens) {
    if (!ALLOWED_OAUTH_SCOPES.has(token)) return { ok: false };
    if (!unique.includes(token)) unique.push(token);
  }
  return { ok: true, scope: unique.join(" ") };
}

export {
  applyMiniSecurityHeaders,
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  parseCanonicalMcpResource,
  parseStrictSingleCookie,
  validateSafeNextPath
};

export const PORTAL_SESSION_COOKIE = "__Host-nomsod_mini_portal";
export const ADMIN_SESSION_COOKIE = "__Host-nomsod_mini_admin";
export const MINI_BIND_COOKIE = "__Host-nomsod_mini_bind";
export const MINI_CONSENT_COOKIE = "__Host-nomsod_mini_consent";
export const ADMIN_BIND_COOKIE = "__Host-nomsod_admin_bind";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderOAuthConsentHtml(params: {
  consentId: string;
  csrf: string;
  clientName: string;
  redirectOrigin: string;
  userEmail: string;
  clusterDisplayName: string;
  clusterId: string;
  scope: string;
  styleNonce: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Authorize MCP Access — Nomsod Mini</title>
<link rel="icon" type="image/png" href="/favicon.png" />
<style nonce="${escapeHtml(params.styleNonce)}">
  body { margin:0; font-family: system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:#0f1115; color:#eef2f7; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:20px; }
  .card { width:100%; max-width:440px; background:#171a21; border:1px solid #2a303c; border-radius:14px; padding:26px; box-shadow:0 18px 40px rgba(0,0,0,.45); }
  .eyebrow { font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:#f472b6; font-weight:600; margin-bottom:6px; }
  h1 { margin:0 0 8px; font-size:20px; }
  p { margin:0 0 16px; color:#9aa4b2; font-size:14px; line-height:1.5; }
  .box { background:#101318; border:1px solid #262c38; border-radius:10px; padding:12px 14px; margin-bottom:12px; font-size:13px; }
  .label { color:#8b95a5; font-size:11px; text-transform:uppercase; letter-spacing:.05em; margin-bottom:3px; }
  .val { color:#eef2f7; word-break:break-all; font-weight:500; }
  .actions { display:flex; gap:10px; margin-top:18px; }
  button { flex:1; border:0; border-radius:9px; padding:11px 14px; font-size:14px; font-weight:600; cursor:pointer; }
  .deny { background:#232833; color:#d5dce6; }
  .allow { background:#ec4899; color:#fff; }
</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow">Nomsod Mini · OAuth Consent</div>
    <h1>Allow MCP client access?</h1>
    <p>Confirm that you want to grant this client access to your Nomsod Mini workspace.</p>
    <div class="box"><div class="label">Application</div><div class="val">${escapeHtml(params.clientName)}</div></div>
    <div class="box"><div class="label">Redirect Target</div><div class="val">${escapeHtml(params.redirectOrigin)}</div></div>
    <div class="box"><div class="label">Account</div><div class="val">${escapeHtml(params.userEmail)}</div></div>
    <div class="box"><div class="label">Workspace</div><div class="val">${escapeHtml(params.clusterDisplayName)} (${escapeHtml(params.clusterId)})</div></div>
    <div class="box"><div class="label">Scope</div><div class="val">${escapeHtml(params.scope)}</div></div>
    <form method="POST" action="/oauth/consent">
      <input type="hidden" name="consent_id" value="${escapeHtml(params.consentId)}" />
      <input type="hidden" name="csrf" value="${escapeHtml(params.csrf)}" />
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="deny">Cancel</button>
        <button type="submit" name="decision" value="approve" class="allow">Allow Access</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const MAX_OAUTH_BODY_BYTES = 32 * 1024;

export interface MiniOAuthServiceOptions {
  miniBaseUrl: string;
  adminMiniBaseUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  googleJwks: JwksKeySource;
  adminEmails: Iterable<string>;
  adminSessionSecret: string;
  registry: TenantRegistry;
  store: MiniOAuthStore;
  audit: MiniAuditHub;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export type BearerAuthResult =
  | {
      ok: true;
      token: MiniAccessTokenRecord;
      user: MiniUserRecord;
      owner: MiniUserRecord;
      cluster: MiniClusterRecord;
      role: MiniMembershipRole;
      canonicalResource: string;
    }
  | {
      ok: false;
      httpStatus: 401 | 403 | 404 | 409;
      code: string;
      wwwAuthenticate?: string;
    };

export class MiniOAuthService {
  private readonly miniOrigin: string;
  private readonly adminOrigin: string;
  private readonly googleClientId: string;
  private readonly googleClientSecret: string;
  private readonly googleJwks: JwksKeySource;
  private readonly adminEmails: Set<string>;
  private readonly adminSessionSecret: string;
  private readonly registry: TenantRegistry;
  private readonly store: MiniOAuthStore;
  private readonly audit: MiniAuditHub;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: MiniOAuthServiceOptions) {
    if (options.adminSessionSecret.length < 32) {
      throw new Error("adminSessionSecret must be at least 32 characters");
    }
    this.miniOrigin = new URL(options.miniBaseUrl).origin;
    this.adminOrigin = new URL(options.adminMiniBaseUrl).origin;
    this.googleClientId = options.googleClientId;
    this.googleClientSecret = options.googleClientSecret;
    this.googleJwks = options.googleJwks;
    this.adminEmails = new Set<string>();
    for (const raw of options.adminEmails) {
      const trimmed = raw.trim();
      if (trimmed) this.adminEmails.add(normalizeMiniEmail(trimmed));
    }
    this.adminSessionSecret = options.adminSessionSecret;
    this.registry = options.registry;
    this.store = options.store;
    this.audit = options.audit;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  isAllowedAdminEmail(email: string): boolean {
    try {
      return this.adminEmails.has(normalizeMiniEmail(email));
    } catch {
      return false;
    }
  }

  async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw: string;
    try {
      raw = await readBoundedText(req, MAX_OAUTH_BODY_BYTES);
    } catch {
      sendJson(res, 413, { error: "payload_too_large" });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "invalid_client_metadata" });
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJson(res, 400, { error: "invalid_client_metadata" });
      return;
    }
    const obj = body as Record<string, unknown>;
    const rawUris = obj.redirect_uris;
    if (
      !Array.isArray(rawUris) ||
      rawUris.length === 0 ||
      rawUris.length > 16 ||
      !rawUris.every(u => typeof u === "string" && isAllowedRedirectUri(u))
    ) {
      sendJson(res, 400, { error: "invalid_redirect_uri" });
      return;
    }
    const clientName = typeof obj.client_name === "string" ? obj.client_name : "MCP Client";
    const authMethod =
      typeof obj.token_endpoint_auth_method === "string" ? obj.token_endpoint_auth_method : "none";
    const confidential =
      authMethod === "client_secret_basic" || authMethod === "client_secret_post";
    const { client, clientSecret } = await this.store.registerClient({
      clientName,
      redirectUris: rawUris as string[],
      confidential
    });
    sendJson(res, 201, {
      client_id: client.clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: confidential ? authMethod : "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"]
    });
  }

  startOAuthAuthorize(req: IncomingMessage, res: ServerResponse, url: URL): void {
    void req;
    if (url.searchParams.has("cluster")) {
      sendJson(res, 400, { error: "invalid_cluster_selector" });
      return;
    }
    const responseType = url.searchParams.get("response_type") ?? "";
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const clientState = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    const parsedScope = validateRequestedScopes(url.searchParams.get("scope"));
    if (!parsedScope.ok) {
      sendJson(res, 400, { error: "invalid_scope" });
      return;
    }
    const scope = parsedScope.scope;
    const rawResource = url.searchParams.get("resource") ?? `${this.miniOrigin}/mcp`;

    const client = this.store.getClient(clientId);
    if (!client || !client.redirectUris.includes(redirectUri)) {
      sendJson(res, 400, { error: "invalid_request", reason: "unknown_client_or_redirect" });
      return;
    }
    this.store.touchClientUsed(client.clientId);
    if (responseType !== "code" || codeChallengeMethod !== "S256" || codeChallenge.length < 43) {
      sendJson(res, 400, { error: "invalid_request", reason: "pkce_s256_required" });
      return;
    }
    const parsedResource = parseCanonicalMcpResource(rawResource, this.miniOrigin);
    if (!parsedResource) {
      sendJson(res, 400, { error: "invalid_target" });
      return;
    }

    const { state, browserBind, codeChallenge: googleChallenge, nonce } = this.store.issueOidcState({
      flow: "mcp",
      surface: "mini",
      mcpRequest: {
        clientId,
        redirectUri,
        clientState,
        codeChallenge,
        resource: parsedResource.canonicalResource,
        ...(parsedResource.explicitClusterId
          ? { explicitClusterId: parsedResource.explicitClusterId }
          : {}),
        scope
      }
    });
    this.redirectToGoogle(res, {
      redirectUri: `${this.miniOrigin}/oauth/google/callback`,
      state,
      nonce,
      codeChallenge: googleChallenge,
      bindCookieName: MINI_BIND_COOKIE,
      browserBind
    });
  }

  startPortalLogin(res: ServerResponse, rawNext?: string | null): void {
    const nextPath = validateSafeNextPath(rawNext, "mini-portal");
    const { state, browserBind, codeChallenge, nonce } = this.store.issueOidcState({
      flow: "portal",
      surface: "mini",
      nextPath
    });
    this.redirectToGoogle(res, {
      redirectUri: `${this.miniOrigin}/oauth/google/callback`,
      state,
      nonce,
      codeChallenge,
      bindCookieName: MINI_BIND_COOKIE,
      browserBind
    });
  }

  startAdminLogin(res: ServerResponse, rawNext?: string | null): void {
    const nextPath = validateSafeNextPath(rawNext, "mini-admin");
    const { state, browserBind, codeChallenge, nonce } = this.store.issueOidcState({
      flow: "admin",
      surface: "admin",
      nextPath
    });
    this.redirectToGoogle(res, {
      redirectUri: `${this.adminOrigin}/admin/google/callback`,
      state,
      nonce,
      codeChallenge,
      bindCookieName: ADMIN_BIND_COOKIE,
      browserBind
    });
  }

  async handleGoogleCallback(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    surface: "mini" | "admin",
    verifiedCfAccessEmail?: string
  ): Promise<void> {
    const bindCookieName = surface === "admin" ? ADMIN_BIND_COOKIE : MINI_BIND_COOKIE;
    const clearBind = buildHostCookie(bindCookieName, "", 0);
    const cookieRes = parseStrictSingleCookie(req, bindCookieName);
    if (!cookieRes.ok || !cookieRes.value) {
      await this.audit.authEvents.append({
        event: "oidc_callback",
        outcome: "denied",
        reason: cookieRes.ok ? "missing_bind_cookie" : cookieRes.reason
      });
      sendJson(res, 403, { error: cookieRes.ok ? "invalid_state" : "duplicate_cookie" }, { "set-cookie": clearBind });
      return;
    }
    const stateParam = url.searchParams.get("state") ?? "";
    const codeParam = url.searchParams.get("code") ?? "";
    const errorParam = url.searchParams.get("error") ?? "";
    const pending = this.store.consumeOidcState(stateParam, cookieRes.value, surface);
    if (!pending) {
      sendJson(res, 403, { error: "invalid_state" }, { "set-cookie": clearBind });
      return;
    }
    if (errorParam || !codeParam) {
      sendJson(res, 401, { error: "provider_error" }, { "set-cookie": clearBind });
      return;
    }

    const callbackUri =
      surface === "admin"
        ? `${this.adminOrigin}/admin/google/callback`
        : `${this.miniOrigin}/oauth/google/callback`;

    let idToken = "";
    try {
      const tokenResp = await this.fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: codeParam,
          client_id: this.googleClientId,
          client_secret: this.googleClientSecret,
          redirect_uri: callbackUri,
          code_verifier: pending.codeVerifier,
          grant_type: "authorization_code"
        }).toString(),
        signal: AbortSignal.timeout(10_000)
      });
      if (tokenResp.ok) {
        const jsonBody = (await tokenResp.json()) as { id_token?: unknown };
        if (typeof jsonBody.id_token === "string") idToken = jsonBody.id_token;
      }
    } catch {
      idToken = "";
    }
    if (!idToken) {
      sendJson(res, 502, { error: "oidc_token_exchange_failed" }, { "set-cookie": clearBind });
      return;
    }

    const nowMs = this.now();
    const verified = await verifyGoogleIdToken({
      idToken,
      expectedClientId: this.googleClientId,
      expectedNonce: pending.nonce,
      jwks: this.googleJwks,
      nowSec: Math.floor(nowMs / 1000)
    });
    if (!verified.ok) {
      await this.audit.authEvents.append({
        event: "oidc_id_token_rejected",
        outcome: "denied",
        reason: verified.reason
      });
      sendJson(res, 403, { error: verified.reason }, { "set-cookie": clearBind });
      return;
    }

    if (surface === "admin") {
      if (
        !verifiedCfAccessEmail ||
        !constantTimeStringEqual(verifiedCfAccessEmail, verified.email) ||
        !this.isAllowedAdminEmail(verified.email)
      ) {
        await this.audit.authEvents.append({
          event: "admin_oidc_denied",
          outcome: "denied",
          claimedActorEmail: verified.email,
          reason: "admin_email_mismatch_or_unlisted"
        });
        sendJson(res, 403, { error: "access_denied" }, { "set-cookie": clearBind });
        return;
      }
      const pin = await this.store.verifyAndPinAdminSub(verified.email, verified.googleSub);
      if (!pin.ok) {
        await this.audit.authEvents.append({
          event: "admin_oidc_denied",
          outcome: "denied",
          claimedActorEmail: verified.email,
          reason: "identity_mismatch"
        });
        sendJson(res, 403, { error: "identity_mismatch" }, { "set-cookie": clearBind });
        return;
      }
      const { sessionToken } = await this.store.createSession({
        surface: "mini-admin",
        email: verified.email,
        googleSub: verified.googleSub,
        issuedAtSeq: this.registry.getSnapshot().revocationSeq
      });
      const signed = signAdminSessionCookie(sessionToken, this.adminSessionSecret);
      const sessionCookie = buildHostCookie(
        ADMIN_SESSION_COOKIE,
        signed,
        Math.floor(ADMIN_SESSION_ABS_MS / 1000)
      );
      await this.audit.authEvents.append({
        event: "admin_login",
        outcome: "ok",
        authChannel: "mini-admin-cf",
        claimedActorEmail: verified.email
      });
      applyMiniSecurityHeaders(res);
      res.writeHead(302, {
        location: validateSafeNextPath(pending.nextPath, "mini-admin"),
        "set-cookie": [clearBind, sessionCookie]
      });
      res.end();
      return;
    }

    let loginResult: { user: MiniUserRecord; firstActivation: boolean };
    try {
      loginResult = await this.registry.completeVerifiedGoogleLogin({
        email: verified.email,
        googleSub: verified.googleSub,
        emailVerified: verified.emailVerified,
        nowMs
      });
    } catch (err) {
      const status = err instanceof MiniRegistryError ? err.httpStatus : 403;
      const code = err instanceof MiniRegistryError ? err.code : "access_denied";
      await this.audit.authEvents.append({
        event: "user_oidc_denied",
        outcome: "denied",
        claimedActorEmail: verified.email,
        reason: code
      });
      sendJson(res, status, { error: code }, { "set-cookie": clearBind });
      return;
    }

    const snap = this.registry.getSnapshot();
    const liveUser = snap.users.find(u => u.userId === loginResult.user.userId);
    if (!liveUser || liveUser.status !== "active" || liveUser.googleSub === null) {
      sendJson(res, 403, { error: "user_not_active" }, { "set-cookie": clearBind });
      return;
    }

    if (pending.flow === "portal") {
      const { sessionToken } = await this.store.createSession({
        surface: "mini-portal",
        email: liveUser.email,
        googleSub: liveUser.googleSub,
        userId: liveUser.userId,
        userTokenVersion: liveUser.userTokenVersion,
        issuedAtSeq: snap.revocationSeq
      });
      const sessionCookie = buildHostCookie(
        PORTAL_SESSION_COOKIE,
        sessionToken,
        Math.floor(PORTAL_SESSION_ABS_MS / 1000)
      );
      await this.audit.authEvents.append({
        event: "portal_login",
        outcome: "ok",
        actorId: liveUser.userId as `usr_${string}`,
        targetUserId: liveUser.userId
      });
      applyMiniSecurityHeaders(res);
      res.writeHead(302, {
        location: validateSafeNextPath(pending.nextPath, "mini-portal"),
        "set-cookie": [clearBind, sessionCookie]
      });
      res.end();
      return;
    }

    const mcpReq = pending.mcpRequest;
    if (!mcpReq) {
      sendJson(res, 400, { error: "invalid_state" }, { "set-cookie": clearBind });
      return;
    }
    const targetClusterId = mcpReq.explicitClusterId ?? liveUser.defaultClusterId;
    if (!targetClusterId) {
      sendJson(res, 409, { error: "default_cluster_unset" }, { "set-cookie": clearBind });
      return;
    }
    const cluster = snap.clusters.find(c => c.clusterId === targetClusterId);
    const owner = cluster ? snap.users.find(u => u.userId === cluster.ownerUserId) : undefined;
    const membership = cluster
      ? snap.memberships.find(
          m => m.userId === liveUser.userId && m.clusterId === cluster.clusterId && m.status === "active"
        )
      : undefined;
    if (!cluster || !owner || !membership || cluster.ownerUserId !== liveUser.userId) {
      sendJson(res, 403, { error: "access_denied" }, { "set-cookie": clearBind });
      return;
    }
    const effective = computeEffectiveClusterStatus(cluster, owner, nowMs);
    if (effective !== "active") {
      sendJson(res, 403, { error: `cluster_${effective}` }, { "set-cookie": clearBind });
      return;
    }

    const client = this.store.getClient(mcpReq.clientId);
    if (!client || !client.redirectUris.includes(mcpReq.redirectUri)) {
      sendJson(res, 400, { error: "invalid_client" }, { "set-cookie": clearBind });
      return;
    }
    this.store.touchClientUsed(client.clientId);

    const consent = this.store.issuePendingConsent({
      clientId: mcpReq.clientId,
      clientName: client.clientName,
      redirectUri: mcpReq.redirectUri,
      clientState: mcpReq.clientState,
      codeChallenge: mcpReq.codeChallenge,
      resource: mcpReq.resource,
      scope: mcpReq.scope,
      userId: liveUser.userId,
      userEmail: liveUser.email,
      googleSub: liveUser.googleSub,
      boundClusterId: cluster.clusterId,
      clusterDisplayName: cluster.displayName,
      userTokenVersion: liveUser.userTokenVersion,
      clusterTokenVersion: cluster.clusterTokenVersion,
      membershipTokenVersion: membership.membershipTokenVersion,
      issuedAtSeq: snap.revocationSeq
    });
    const consentCookie = buildHostCookie(
      MINI_CONSENT_COOKIE,
      consent.browserBind,
      Math.floor(OAUTH_CONSENT_TTL_MS / 1000)
    );
    const redirectOrigin = new URL(mcpReq.redirectUri).origin;
    const styleNonce = randomBytes(16).toString("base64");
    const html = renderOAuthConsentHtml({
      consentId: consent.consentId,
      csrf: consent.csrf,
      clientName: client.clientName,
      redirectOrigin,
      userEmail: liveUser.email,
      clusterDisplayName: cluster.displayName,
      clusterId: cluster.clusterId,
      scope: mcpReq.scope,
      styleNonce
    });
    const csp = [
      "default-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "img-src 'self' data:",
      "script-src 'none'",
      `style-src 'nonce-${styleNonce}'`
    ].join("; ");
    applyMiniSecurityHeaders(res);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "set-cookie": [clearBind, consentCookie]
    });
    res.end(html);
  }

  async handleConsentDecision(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clearConsent = buildHostCookie(MINI_CONSENT_COOKIE, "", 0);
    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (!origin || origin !== this.miniOrigin) {
      sendJson(res, 403, { error: "invalid_origin" }, { "set-cookie": clearConsent });
      return;
    }
    const cookieRes = parseStrictSingleCookie(req, MINI_CONSENT_COOKIE);
    if (!cookieRes.ok || !cookieRes.value) {
      sendJson(res, 403, { error: cookieRes.ok ? "missing_consent_cookie" : "duplicate_cookie" }, { "set-cookie": clearConsent });
      return;
    }
    let raw: string;
    try {
      raw = await readBoundedText(req, MAX_OAUTH_BODY_BYTES);
    } catch {
      sendJson(res, 413, { error: "payload_too_large" }, { "set-cookie": clearConsent });
      return;
    }
    const form = new URLSearchParams(raw);
    const consentId = form.get("consent_id") ?? "";
    const csrf = form.get("csrf") ?? "";
    const decision = form.get("decision") ?? "";
    const pending = this.store.consumePendingConsent(consentId, cookieRes.value, csrf);
    if (!pending) {
      sendJson(res, 403, { error: "invalid_consent_state" }, { "set-cookie": clearConsent });
      return;
    }

    const dest = new URL(pending.redirectUri);
    if (decision !== "approve") {
      await this.audit.authEvents.append({
        event: "oauth_consent_denied",
        outcome: "denied",
        actorId: pending.userId as `usr_${string}`,
        targetUserId: pending.userId,
        clusterId: pending.boundClusterId
      });
      dest.searchParams.set("error", "access_denied");
      if (pending.clientState) dest.searchParams.set("state", pending.clientState);
      applyMiniSecurityHeaders(res);
      res.writeHead(302, { location: dest.toString(), "set-cookie": clearConsent });
      res.end();
      return;
    }

    const nowMs = this.now();
    const snap = this.registry.getSnapshot();
    const check = verifyLiveCredential(
      snap,
      pending.boundClusterId,
      {
        tokenId: "oauth_consent",
        userId: pending.userId,
        googleSub: pending.googleSub,
        issuedAtSeq: pending.issuedAtSeq,
        userTokenVersion: pending.userTokenVersion,
        boundClusterId: pending.boundClusterId,
        clusterTokenVersion: pending.clusterTokenVersion,
        membershipTokenVersion: pending.membershipTokenVersion
      },
      nowMs
    );
    if (!check.ok) {
      sendJson(res, check.httpStatus, { error: check.code }, { "set-cookie": clearConsent });
      return;
    }

    this.store.touchClientUsed(pending.clientId);
    const authCode = await this.store.issueAuthCode({
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: "S256",
      userId: pending.userId,
      googleSub: pending.googleSub,
      boundClusterId: pending.boundClusterId,
      resource: pending.resource,
      scope: pending.scope,
      userTokenVersion: pending.userTokenVersion,
      clusterTokenVersion: pending.clusterTokenVersion,
      membershipTokenVersion: pending.membershipTokenVersion,
      issuedAtSeq: pending.issuedAtSeq
    });

    await this.audit.authEvents.append({
      event: "oauth_code_issued",
      outcome: "ok",
      actorId: pending.userId as `usr_${string}`,
      targetUserId: pending.userId,
      clusterId: pending.boundClusterId
    });
    dest.searchParams.set("code", authCode);
    if (pending.clientState) dest.searchParams.set("state", pending.clientState);
    applyMiniSecurityHeaders(res);
    res.writeHead(302, { location: dest.toString(), "set-cookie": clearConsent });
    res.end();
  }

  async handleToken(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (url.searchParams.has("cluster")) {
      sendJson(res, 400, { error: "invalid_cluster_selector" });
      return;
    }
    let raw: string;
    try {
      raw = await readBoundedText(req, MAX_OAUTH_BODY_BYTES);
    } catch {
      sendJson(res, 413, { error: "payload_too_large" });
      return;
    }
    const params = new URLSearchParams(raw);
    if (params.has("cluster")) {
      sendJson(res, 400, { error: "invalid_cluster_selector" });
      return;
    }
    const grantType = params.get("grant_type") ?? "";

    if (grantType === "authorization_code") {
      const code = params.get("code") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";
      const requestedResource = params.get("resource");
      const exchanged = await this.store.exchangeAuthCode(code, (record, nowMs) => {
        const client = this.store.getClient(record.clientId);
        if (!client || !verifyClientSecret(req, params, client)) {
          return { ok: false, code: "invalid_client", httpStatus: 401 };
        }
        this.store.touchClientUsed(client.clientId);
        if (record.redirectUri !== redirectUri) {
          return { ok: false, code: "invalid_grant", httpStatus: 400 };
        }
        if (
          codeVerifier.length < 43 ||
          codeVerifier.length > 128 ||
          !constantTimeStringEqual(computePkceS256(codeVerifier), record.codeChallenge)
        ) {
          return { ok: false, code: "invalid_grant", httpStatus: 400 };
        }
        if (requestedResource !== null && requestedResource !== record.resource) {
          return { ok: false, code: "invalid_target", httpStatus: 400 };
        }
        const snap = this.registry.getSnapshot();
        const check = verifyLiveCredential(
          snap,
          record.boundClusterId,
          {
            tokenId: "auth_code",
            userId: record.userId,
            googleSub: record.googleSub,
            issuedAtSeq: record.issuedAtSeq,
            userTokenVersion: record.userTokenVersion,
            boundClusterId: record.boundClusterId,
            clusterTokenVersion: record.clusterTokenVersion,
            membershipTokenVersion: record.membershipTokenVersion
          },
          nowMs
        );
        if (!check.ok) {
          return { ok: false, code: check.code, httpStatus: check.httpStatus };
        }
        const membership = snap.memberships.find(
          m => m.userId === check.user.userId && m.clusterId === check.cluster.clusterId
        )!;
        return {
          ok: true,
          issuedAtSeq: snap.revocationSeq,
          userTokenVersion: check.user.userTokenVersion,
          clusterTokenVersion: check.cluster.clusterTokenVersion,
          membershipTokenVersion: membership.membershipTokenVersion
        };
      });
      if (!exchanged.ok) {
        sendJson(res, exchanged.httpStatus, { error: exchanged.code });
        return;
      }
      sendJson(res, 200, {
        token_type: "Bearer",
        access_token: exchanged.accessToken,
        refresh_token: exchanged.refreshToken,
        expires_in: exchanged.expiresInSec,
        scope: exchanged.scope
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token") ?? "";
      const requestedResource = params.get("resource");
      const rotated = await this.store.rotateRefreshToken(refreshToken, (record, nowMs) => {
        const client = this.store.getClient(record.clientId);
        if (!client || !verifyClientSecret(req, params, client)) {
          return { ok: false, code: "invalid_client", httpStatus: 401 };
        }
        this.store.touchClientUsed(client.clientId);
        if (requestedResource !== null && requestedResource !== record.resource) {
          return { ok: false, code: "invalid_target", httpStatus: 400 };
        }
        const snap = this.registry.getSnapshot();
        const check = verifyLiveCredential(
          snap,
          record.boundClusterId,
          {
            tokenId: "refresh_token",
            userId: record.userId,
            googleSub: record.googleSub,
            issuedAtSeq: record.issuedAtSeq,
            userTokenVersion: record.userTokenVersion,
            boundClusterId: record.boundClusterId,
            clusterTokenVersion: record.clusterTokenVersion,
            membershipTokenVersion: record.membershipTokenVersion
          },
          nowMs
        );
        if (!check.ok) {
          return { ok: false, code: check.code, httpStatus: check.httpStatus };
        }
        const membership = snap.memberships.find(
          m => m.userId === check.user.userId && m.clusterId === check.cluster.clusterId
        )!;
        return {
          ok: true,
          issuedAtSeq: snap.revocationSeq,
          userTokenVersion: check.user.userTokenVersion,
          clusterTokenVersion: check.cluster.clusterTokenVersion,
          membershipTokenVersion: membership.membershipTokenVersion
        };
      });
      if (!rotated.ok) {
        if (rotated.familyRevoked) {
          await this.audit.authEvents.append({
            event: "refresh_token_reuse_detected",
            outcome: "denied",
            targetUserId: rotated.userId,
            clusterId: rotated.clusterId,
            reason: "token_family_revoked"
          });
        }
        sendJson(res, rotated.httpStatus, { error: rotated.code });
        return;
      }
      sendJson(res, 200, {
        token_type: "Bearer",
        access_token: rotated.accessToken,
        refresh_token: rotated.refreshToken,
        expires_in: rotated.expiresInSec,
        scope: rotated.scope
      });
      return;
    }

    sendJson(res, 400, { error: "unsupported_grant_type" });
  }

  authenticateBearerForMcp(req: IncomingMessage, resourcePath: string): BearerAuthResult {
    const authHeader = req.headers.authorization;
    const challenge401 = buildWwwAuthenticateHeader(this.miniOrigin, resourcePath);
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      return { ok: false, httpStatus: 401, code: "missing_bearer_token", wwwAuthenticate: challenge401 };
    }
    const rawToken = authHeader.slice(7).trim();
    const record = this.store.findAccessToken(rawToken);
    if (!record) {
      return {
        ok: false,
        httpStatus: 401,
        code: "invalid_token",
        wwwAuthenticate: buildWwwAuthenticateHeader(this.miniOrigin, resourcePath, { error: "invalid_token" })
      };
    }

    const canonicalResource = `${this.miniOrigin}${resourcePath}`;
    if (!constantTimeStringEqual(record.resource, canonicalResource)) {
      return {
        ok: false,
        httpStatus: 403,
        code: "audience_mismatch",
        wwwAuthenticate: buildWwwAuthenticateHeader(this.miniOrigin, resourcePath, {
          error: "insufficient_scope"
        })
      };
    }

    const snap = this.registry.getSnapshot();
    const explicitMatch = EXPLICIT_MCP_PATH_RE.exec(resourcePath);
    let targetClusterId: string;
    if (explicitMatch && explicitMatch[1]) {
      targetClusterId = explicitMatch[1];
    } else {
      const user = snap.users.find(u => u.userId === record.userId);
      if (!user) {
        return { ok: false, httpStatus: 401, code: "user_not_found", wwwAuthenticate: challenge401 };
      }
      if (user.defaultClusterId === null) {
        return { ok: false, httpStatus: 409, code: "default_cluster_unset" };
      }
      targetClusterId = user.defaultClusterId;
    }

    const verified = verifyLiveCredential(
      snap,
      targetClusterId,
      {
        tokenId: record.tokenId,
        userId: record.userId,
        googleSub: record.googleSub,
        issuedAtSeq: record.issuedAtSeq,
        userTokenVersion: record.userTokenVersion,
        boundClusterId: record.boundClusterId,
        clusterTokenVersion: record.clusterTokenVersion,
        membershipTokenVersion: record.membershipTokenVersion
      },
      this.now()
    );
    if (!verified.ok) {
      return {
        ok: false,
        httpStatus: verified.httpStatus,
        code: verified.code,
        ...(verified.httpStatus === 401
          ? { wwwAuthenticate: challenge401 }
          : verified.httpStatus === 403
            ? {
                wwwAuthenticate: buildWwwAuthenticateHeader(this.miniOrigin, resourcePath, {
                  error: "insufficient_scope"
                })
              }
            : {})
      };
    }
    return {
      ok: true,
      token: record,
      user: verified.user,
      owner: verified.owner,
      cluster: verified.cluster,
      role: verified.role,
      canonicalResource
    };
  }

  authenticatePortalSession(
    req: IncomingMessage
  ): { ok: true; session: MiniBrowserSessionRecord; user: MiniUserRecord } | { ok: false; code: string } {
    const cookie = parseStrictSingleCookie(req, PORTAL_SESSION_COOKIE);
    if (!cookie.ok) return { ok: false, code: cookie.reason };
    if (!cookie.value) return { ok: false, code: "unauthenticated" };
    const session = this.store.lookupAndTouchSession(cookie.value, "mini-portal");
    if (!session || !session.userId) return { ok: false, code: "session_expired" };
    const user = this.registry.findUserById(session.userId);
    if (!user || user.status !== "active" || user.googleSub === null) {
      return { ok: false, code: "user_not_active" };
    }
    if (!constantTimeStringEqual(session.googleSub, user.googleSub)) {
      return { ok: false, code: "identity_mismatch" };
    }
    if (session.userTokenVersion !== user.userTokenVersion || session.issuedAtSeq < user.minTokenSeq) {
      return { ok: false, code: "session_revoked" };
    }
    return { ok: true, session, user };
  }

  authenticateAdminSession(
    req: IncomingMessage,
    verifiedCfAccessEmail: string
  ): { ok: true; session: MiniBrowserSessionRecord } | { ok: false; code: string } {
    const cookie = parseStrictSingleCookie(req, ADMIN_SESSION_COOKIE);
    if (!cookie.ok) return { ok: false, code: cookie.reason };
    if (!cookie.value) return { ok: false, code: "unauthenticated" };
    const rawToken = verifyAdminSessionCookie(cookie.value, this.adminSessionSecret);
    if (!rawToken) return { ok: false, code: "invalid_session_signature" };
    const session = this.store.lookupAndTouchSession(rawToken, "mini-admin");
    if (!session) return { ok: false, code: "session_expired" };
    if (
      !constantTimeStringEqual(session.email, verifiedCfAccessEmail) ||
      !this.isAllowedAdminEmail(session.email)
    ) {
      return { ok: false, code: "admin_identity_mismatch" };
    }
    return { ok: true, session };
  }

  async handleLogout(
    req: IncomingMessage,
    res: ServerResponse,
    surface: "mini-portal" | "mini-admin"
  ): Promise<void> {
    const cookieName = surface === "mini-admin" ? ADMIN_SESSION_COOKIE : PORTAL_SESSION_COOKIE;
    const cookie = parseStrictSingleCookie(req, cookieName);
    if (cookie.ok && cookie.value) {
      const rawToken =
        surface === "mini-admin"
          ? verifyAdminSessionCookie(cookie.value, this.adminSessionSecret)
          : cookie.value;
      if (rawToken) {
        await this.store.revokeSession(rawToken, surface);
      }
    }
    const clear = buildHostCookie(cookieName, "", 0);
    applyMiniSecurityHeaders(res);
    res.writeHead(302, {
      location: surface === "mini-admin" ? "/cdn-cgi/access/logout" : "/portal/login",
      "set-cookie": clear
    });
    res.end();
  }

  private redirectToGoogle(
    res: ServerResponse,
    params: {
      redirectUri: string;
      state: string;
      nonce: string;
      codeChallenge: string;
      bindCookieName: string;
      browserBind: string;
    }
  ): void {
    const target = new URL(GOOGLE_AUTH_ENDPOINT);
    target.searchParams.set("client_id", this.googleClientId);
    target.searchParams.set("redirect_uri", params.redirectUri);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("scope", "openid email");
    target.searchParams.set("state", params.state);
    target.searchParams.set("nonce", params.nonce);
    target.searchParams.set("code_challenge", params.codeChallenge);
    target.searchParams.set("code_challenge_method", "S256");
    target.searchParams.set("prompt", "select_account");
    const bindCookie = buildHostCookie(
      params.bindCookieName,
      params.browserBind,
      Math.floor(OIDC_STATE_TTL_MS / 1000)
    );
    applyMiniSecurityHeaders(res);
    res.writeHead(302, { location: target.toString(), "set-cookie": bindCookie });
    res.end();
  }
}

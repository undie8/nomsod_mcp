import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { resolveClusterKey, verifyClusterToken } from "../shared/cluster-token.js";
import { OAuthStore } from "./oauth-store.js";
import {
  AUTH_RATE_LIMIT_MAX_FAILURES,
  AUTH_RATE_LIMIT_WINDOW_MS,
  type ConsentPageOptions,
  type GoogleAuthConfig,
  type OAuthServiceOptions,
  REGISTER_RATE_LIMIT_MAX_REQUESTS,
  REGISTER_RATE_LIMIT_WINDOW_MS,
  buildCsrfBindCookie,
  buildGoogleBindCookie,
  extractClientIp,
  isClientRedirectAllowed,
  isSameOriginPost,
  json,
  normalizeOAuthResource,
  parseStrictSingleCookie,
  readBody,
  resolveGoogleAuthConfig,
  resolveOwnerEmails,
  resolveSingleOwnerEmail,
  safeSecretEqual,
  sendConsentHtmlError,
  sendConsentPage,
  trustedLegacyChatGptClient,
  validRedirectUri
} from "./oauth-helpers.js";
import {
  type GoogleOAuthHandlerContext,
  handleGoogleCallback,
  handleGoogleStart
} from "./oauth-google.js";
import { handleTokenRequest } from "./oauth-token.js";

export {
  type GoogleAuthConfig,
  type OAuthServiceOptions,
  resolveGoogleAuthConfig,
  resolveOwnerEmails,
  resolveSingleOwnerEmail,
  normalizeOAuthResource,
  extractClientIp
};

const TOKEN_RATE_LIMIT_WINDOW_MS = 60_000;
const TOKEN_RATE_LIMIT_MAX_REQUESTS = 60;

export class OAuthService {
  private readonly failedAuthByIp = new Map<string, number[]>();
  private readonly registerByIp = new Map<string, number[]>();
  private readonly tokenByIp = new Map<string, number[]>();
  private readonly revokedDashboardTokens = new Map<string, number>();
  private googleAuth?: GoogleAuthConfig;
  private readonly ownerEmails?: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly onTokenRevoked?: (tokenKey: string, expiresAtMs: number) => void | Promise<void>;

  constructor(
    private readonly publicBase: string,
    private readonly ownerKey: string,
    private readonly store = new OAuthStore(),
    options: OAuthServiceOptions = {}
  ) {
    this.googleAuth = options.googleAuth;
    this.ownerEmails = options.ownerEmails;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onTokenRevoked = options.onTokenRevoked;
  }

  private checkAndRecordTokenRateLimit(ip: string, now = Date.now()): boolean {
    const cutoff = now - TOKEN_RATE_LIMIT_WINDOW_MS;
    const recent = (this.tokenByIp.get(ip) || []).filter(ts => ts > cutoff);
    if (recent.length >= TOKEN_RATE_LIMIT_MAX_REQUESTS) {
      this.tokenByIp.set(ip, recent);
      return true;
    }
    recent.push(now);
    if (this.tokenByIp.size >= 4096 && !this.tokenByIp.has(ip)) {
      const oldest = this.tokenByIp.keys().next().value;
      if (oldest) this.tokenByIp.delete(oldest);
    }
    this.tokenByIp.set(ip, recent);
    return false;
  }

  private checkAndRecordRegisterRateLimit(ip: string, now = Date.now()): boolean {
    const cutoff = now - REGISTER_RATE_LIMIT_WINDOW_MS;
    const recent = (this.registerByIp.get(ip) || []).filter(ts => ts > cutoff);
    if (recent.length >= REGISTER_RATE_LIMIT_MAX_REQUESTS) {
      this.registerByIp.set(ip, recent);
      return true;
    }
    recent.push(now);
    if (this.registerByIp.size >= 4096 && !this.registerByIp.has(ip)) {
      const oldest = this.registerByIp.keys().next().value;
      if (oldest) this.registerByIp.delete(oldest);
    }
    this.registerByIp.set(ip, recent);
    return false;
  }

  private issueBoundCsrf(opts: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    scope: string;
    resource: string;
  }): { csrfToken: string; setCookie: string } {
    const browserBind = randomBytes(16).toString("base64url");
    const csrfToken = this.store.issueCsrfToken(opts.clientId, opts.redirectUri, 1800, {
      browserBind,
      codeChallenge: opts.codeChallenge,
      scope: opts.scope,
      resource: opts.resource,
      state: opts.state
    });
    const setCookie = buildCsrfBindCookie(browserBind, this.publicBase.startsWith("https://"), 1800);
    return { csrfToken, setCookie };
  }

  private isIpRateLimited(ip: string, now = Date.now()): boolean {
    const cutoff = now - AUTH_RATE_LIMIT_WINDOW_MS;
    const recent = (this.failedAuthByIp.get(ip) || []).filter(ts => ts > cutoff);
    if (recent.length === 0) {
      this.failedAuthByIp.delete(ip);
      return false;
    }
    this.failedAuthByIp.set(ip, recent);
    return recent.length >= AUTH_RATE_LIMIT_MAX_FAILURES;
  }

  private recordAuthFailure(ip: string, now = Date.now()): void {
    const cutoff = now - AUTH_RATE_LIMIT_WINDOW_MS;
    const recent = (this.failedAuthByIp.get(ip) || []).filter(ts => ts > cutoff);
    recent.push(now);
    if (this.failedAuthByIp.size >= 4096 && !this.failedAuthByIp.has(ip)) {
      const oldest = this.failedAuthByIp.keys().next().value;
      if (oldest) this.failedAuthByIp.delete(oldest);
    }
    this.failedAuthByIp.set(ip, recent);
  }

  private clearAuthFailures(ip: string): void {
    this.failedAuthByIp.delete(ip);
  }

  private getSingleOwnerFallbackEmail(): string | undefined {
    return resolveSingleOwnerEmail(this.googleAuth?.allowedEmails ?? this.ownerEmails);
  }

  private renderConsentPage(res: ServerResponse, statusCode: number, opts: ConsentPageOptions): void {
    sendConsentPage(
      res,
      statusCode,
      {
        ...opts,
        singleOwnerEmailFallback: opts.singleOwnerEmailFallback ?? Boolean(this.getSingleOwnerFallbackEmail())
      },
      Boolean(this.googleAuth)
    );
  }

  private async issueCodeAndRedirect(
    res: ServerResponse,
    opts: {
      clientId: string;
      redirectUri: string;
      state: string;
      codeChallenge: string;
      scope: string;
      resource: string;
      email?: string;
      extraHeaders?: Record<string, string | string[]>;
    }
  ): Promise<void> {
    let client = await this.store.getClient(opts.clientId);
    if (!client && trustedLegacyChatGptClient(opts.clientId, opts.redirectUri)) {
      client = await this.store.adoptLegacyClient(opts.clientId, opts.redirectUri);
    }
    const isConfidential = Boolean(client && client.clientSecret);
    if (!client || !isClientRedirectAllowed(client, opts.clientId, opts.redirectUri)) {
      json(res, 400, { error: "invalid_request" });
      return;
    }
    if (!opts.codeChallenge && !isConfidential) {
      json(res, 400, { error: "invalid_request" });
      return;
    }
    const normalizedResource = normalizeOAuthResource(opts.resource, `${this.publicBase}/mcp`);
    if (normalizedResource !== `${this.publicBase}/mcp` || !opts.scope.split(/\s+/).includes("mcp")) {
      json(res, 400, { error: "invalid_target" });
      return;
    }

    const code = await this.store.issueAuthorizationCode({
      clientId: opts.clientId,
      redirectUri: opts.redirectUri,
      codeChallenge: opts.codeChallenge || undefined,
      scope: opts.scope,
      resource: normalizedResource,
      ...(opts.email ? { email: opts.email } : {}),
      expiresAt: Date.now() + 5 * 60_000
    });

    const callback = new URL(opts.redirectUri);
    callback.searchParams.set("code", code);
    if (opts.state) callback.searchParams.set("state", opts.state);
    callback.searchParams.set("iss", this.publicBase);
    res.writeHead(302, {
      location: callback.toString(),
      "cache-control": "no-store",
      ...(opts.extraHeaders || {})
    });
    res.end();
  }

  private googleHandlerContext(): GoogleOAuthHandlerContext {
    return {
      publicBase: this.publicBase,
      googleAuth: this.googleAuth,
      store: this.store,
      fetchImpl: this.fetchImpl,
      issueBoundCsrf: opts => this.issueBoundCsrf(opts),
      renderConsentPage: (res, statusCode, opts) => this.renderConsentPage(res, statusCode, opts),
      issueCodeAndRedirect: (res, opts) => this.issueCodeAndRedirect(res, opts),
      isIpRateLimited: ip => this.isIpRateLimited(ip),
      recordAuthFailure: ip => this.recordAuthFailure(ip),
      clearAuthFailures: ip => this.clearAuthFailures(ip),
      dashboardSigningKey: () => this.dashboardSigningKey(),
      buildDashboardCookie: (value, maxAgeSeconds) => this.buildDashboardCookie(value, maxAgeSeconds)
    };
  }

  isGoogleAuthEnabled(): boolean {
    return Boolean(this.googleAuth);
  }

  getGoogleAuthConfig(): GoogleAuthConfig | undefined {
    return this.googleAuth;
  }

  setGoogleAuth(googleAuth?: GoogleAuthConfig): void {
    this.googleAuth = googleAuth;
  }

  private dashboardSigningKey(): string {
    return (resolveClusterKey() || this.ownerKey || "").trim();
  }

  private buildDashboardCookie(value: string, maxAgeSeconds: number): string {
    const isHttps = this.publicBase.startsWith("https://");
    return `nomsod_dash=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${
      isHttps ? "; Secure" : ""
    }`;
  }

  clearDashboardCookieHeader(): string {
    return this.buildDashboardCookie("", 0);
  }

  revokeDashboardSession(req: IncomingMessage): Promise<void> {
    const cookieRes = parseStrictSingleCookie(req, "nomsod_dash");
    if (!cookieRes.ok || !cookieRes.value) return Promise.resolve();
    const token = cookieRes.value;
    const now = Date.now();
    const expiresAt = now + 30 * 24 * 60 * 60_000;
    const tokenHash = createHash("sha256").update(token).digest("hex");
    if (this.revokedDashboardTokens.size >= 1024) {
      for (const [k, exp] of this.revokedDashboardTokens.entries()) {
        if (exp <= now) this.revokedDashboardTokens.delete(k);
      }
      if (this.revokedDashboardTokens.size >= 1024) {
        const oldest = this.revokedDashboardTokens.keys().next().value;
        if (oldest) this.revokedDashboardTokens.delete(oldest);
      }
    }
    this.revokedDashboardTokens.set(tokenHash, expiresAt);
    const key = `dash:${tokenHash}`;
    if (this.onTokenRevoked) {
      void Promise.resolve(this.onTokenRevoked(key, expiresAt)).catch(() => {});
    }
    return this.store.revokeTokenKey(key, expiresAt).catch(() => {});
  }

  exportRevokedTokens(): Record<string, number> {
    return this.store.exportRevokedTokens();
  }

  mergeRevokedTokens(entries: unknown): Promise<number> {
    return this.store.mergeRevokedTokens(entries);
  }

  verifyDashboardSession(req: IncomingMessage): { email: string } | null {
    if (!this.googleAuth) return null;
    const key = this.dashboardSigningKey();
    if (!key) return null;
    const cookieRes = parseStrictSingleCookie(req, "nomsod_dash");
    if (!cookieRes.ok || !cookieRes.value) return null;
    const token = cookieRes.value;
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const revokedUntil = this.revokedDashboardTokens.get(tokenHash);
    if (revokedUntil !== undefined) {
      if (revokedUntil > Date.now()) return null;
      this.revokedDashboardTokens.delete(tokenHash);
    }
    if (this.store.isRevokedTokenSync(`dash:${tokenHash}`)) {
      return null;
    }
    const payload = verifyClusterToken<{ email?: string }>(token, "ndsh1", key);
    const email = typeof payload?.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!email || !this.googleAuth.allowedEmails.includes(email)) {
      return null;
    }
    return { email };
  }

  startDashboardGoogleLogin(res: ServerResponse, nextPath?: string): void {
    if (!this.googleAuth) {
      res.writeHead(503, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end("Google Email Sign-In is not configured on this node.");
      return;
    }
    const oidcNonce = randomBytes(16).toString("base64url");
    const browserBind = randomBytes(16).toString("base64url");
    const googleCodeVerifier = randomBytes(32).toString("base64url");
    const googleCodeChallenge = createHash("sha256").update(googleCodeVerifier).digest("base64url");
    const safeNext =
      typeof nextPath === "string" &&
      nextPath.startsWith("/") &&
      !nextPath.startsWith("//") &&
      !nextPath.includes("\\") &&
      !/[\u0000-\u001f\u007f]/.test(nextPath) &&
      /^\/(?:main|dashboard|mini(?:\/.*)?|workers(?:\/.*)?)(?:\?.*)?$/.test(nextPath) &&
      nextPath.length <= 512
        ? nextPath
        : "";
    const gState = this.store.issueGoogleAuthState({
      flow: "dashboard",
      clientId: "nomsod-dashboard",
      redirectUri: `${this.publicBase}/`,
      state: safeNext,
      codeChallenge: "",
      scope: "dashboard",
      resource: `${this.publicBase}/`,
      oidcNonce,
      browserBind,
      googleCodeVerifier
    });
    const isHttps = this.publicBase.startsWith("https://");
    const bindCookie = buildGoogleBindCookie(browserBind, isHttps, 600);
    const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    googleUrl.searchParams.set("client_id", this.googleAuth.clientId);
    googleUrl.searchParams.set("redirect_uri", `${this.publicBase}/oauth/google/callback`);
    googleUrl.searchParams.set("response_type", "code");
    googleUrl.searchParams.set("scope", "openid email");
    googleUrl.searchParams.set("state", gState);
    googleUrl.searchParams.set("nonce", oidcNonce);
    googleUrl.searchParams.set("code_challenge", googleCodeChallenge);
    googleUrl.searchParams.set("code_challenge_method", "S256");
    googleUrl.searchParams.set("prompt", "select_account");
    res.writeHead(302, {
      location: googleUrl.toString(),
      "cache-control": "no-store",
      "set-cookie": bindCookie
    });
    res.end();
  }

  async initialize(): Promise<void> {
    await this.store.load();
  }

  getOAuthClientCredentials(): { clientId: string; clientSecret: string } {
    return this.store.getOAuthClientCredentials();
  }

  getGeminiCredentials(): { clientId: string; clientSecret: string } {
    return this.getOAuthClientCredentials();
  }

  challenge(res: ServerResponse): void {
    const metadataUrl = `${this.publicBase}/.well-known/oauth-protected-resource`;
    res.writeHead(401, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "www-authenticate": `Bearer resource_metadata="${metadataUrl}", scope="mcp"`
    });
    res.end(JSON.stringify({ error: "unauthorized" }));
  }

  async verifyBearerRequest(
    req: IncomingMessage
  ): Promise<{ email?: string; tokenKey: string } | null> {
    const auth = req.headers.authorization || "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    const rawToken = match[1].trim();
    const record = await this.store.verifyAccessToken(
      rawToken,
      `${this.publicBase}/mcp`,
      ["mcp"]
    );
    if (!record) return null;
    const tokenKey = createHash("sha256").update(rawToken).digest("hex").slice(0, 16);
    return {
      ...(record.email ? { email: record.email } : {}),
      tokenKey
    };
  }

  async isAuthorized(req: IncomingMessage): Promise<boolean> {
    return (await this.verifyBearerRequest(req)) !== null;
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      json(res, 200, {
        resource: `${this.publicBase}/mcp`,
        authorization_servers: [this.publicBase],
        scopes_supported: ["mcp", "offline_access"],
        bearer_methods_supported: ["header"]
      });
      return true;
    }

    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/openid-configuration"
    ) {
      json(res, 200, {
        issuer: this.publicBase,
        authorization_endpoint: `${this.publicBase}/oauth/authorize`,
        token_endpoint: `${this.publicBase}/oauth/token`,
        registration_endpoint: `${this.publicBase}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        scopes_supported: ["mcp", "offline_access"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/oauth/register") {
      return this.handleRegister(req, res);
    }

    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      return this.handleAuthorizeGet(res, url);
    }

    if (req.method === "POST" && url.pathname === "/oauth/authorize") {
      return this.handleAuthorizePost(req, res);
    }

    if (req.method === "POST" && url.pathname === "/oauth/google/start") {
      return handleGoogleStart(req, res, this.googleHandlerContext());
    }

    if (req.method === "GET" && url.pathname === "/oauth/google/callback") {
      return handleGoogleCallback(req, res, url, this.googleHandlerContext());
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const clientIp = extractClientIp(req);
      if (this.checkAndRecordTokenRateLimit(clientIp)) {
        res.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": String(Math.ceil(TOKEN_RATE_LIMIT_WINDOW_MS / 1000))
        });
        res.end(JSON.stringify({ error: "too_many_requests" }));
        return true;
      }
      return handleTokenRequest(req, res, {
        publicBase: this.publicBase,
        store: this.store
      });
    }

    return false;
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const clientIp = extractClientIp(req);
    if (this.checkAndRecordRegisterRateLimit(clientIp)) {
      res.writeHead(429, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(Math.ceil(REGISTER_RATE_LIMIT_WINDOW_MS / 1000))
      });
      res.end(JSON.stringify({ error: "too_many_requests" }));
      return true;
    }
    let rawBody: unknown;
    try {
      rawBody = JSON.parse(await readBody(req));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      json(res, msg.includes("too large") ? 413 : 400, { error: "invalid_client_metadata" });
      return true;
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      json(res, 400, { error: "invalid_client_metadata" });
      return true;
    }
    const body = rawBody as Record<string, unknown>;

    const rawRedirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (rawRedirectUris.length === 0 || rawRedirectUris.length > 16) {
      json(res, 400, { error: "invalid_client_metadata" });
      return true;
    }
    const redirectUris = rawRedirectUris.filter(
      (value: unknown): value is string =>
        typeof value === "string" && value.length <= 2048 && validRedirectUri(value)
    );
    if (redirectUris.length === 0 || redirectUris.length !== rawRedirectUris.length) {
      json(res, 400, { error: "invalid_redirect_uri" });
      return true;
    }
    if (
      body.client_name !== undefined &&
      (typeof body.client_name !== "string" || body.client_name.length > 128)
    ) {
      json(res, 400, { error: "invalid_client_metadata" });
      return true;
    }

    const client = await this.store.registerClient({
      redirectUris,
      clientName: typeof body.client_name === "string" ? body.client_name.trim() || undefined : undefined
    });

    json(res, 201, {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    });
    return true;
  }

  private async handleAuthorizeGet(res: ServerResponse, url: URL): Promise<boolean> {
    const clientId = url.searchParams.get("client_id") || "";
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const state = url.searchParams.get("state") || "";
    const codeChallenge = url.searchParams.get("code_challenge") || "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
    const scope = url.searchParams.get("scope") || "mcp offline_access";
    const resource = normalizeOAuthResource(url.searchParams.get("resource"), `${this.publicBase}/mcp`);

    const client = await this.store.getClient(clientId);
    if (!isClientRedirectAllowed(client, clientId, redirectUri)) {
      json(res, 400, { error: "invalid_request", error_description: "Unknown client or redirect URI" });
      return true;
    }
    const isConfidential = Boolean(client && client.clientSecret);
    if (codeChallenge) {
      if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
        json(res, 400, { error: "invalid_request", error_description: "PKCE S256 is required" });
        return true;
      }
    } else if (!isConfidential) {
      json(res, 400, { error: "invalid_request", error_description: "PKCE S256 is required for public clients" });
      return true;
    }
    if (resource !== `${this.publicBase}/mcp`) {
      json(res, 400, { error: "invalid_target", error_description: "Unknown OAuth resource" });
      return true;
    }
    if (!scope.split(/\s+/).includes("mcp")) {
      json(res, 400, { error: "invalid_scope", error_description: "The mcp scope is required" });
      return true;
    }

    const clientDisplayName = client?.clientName || "MCP";
    const { csrfToken, setCookie: csrfCookie } = this.issueBoundCsrf({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scope,
      resource
    });
    this.renderConsentPage(res, 200, {
      clientDisplayName,
      csrfToken,
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scope,
      resource,
      extraHeaders: { "set-cookie": csrfCookie }
    });
    return true;
  }

  private async handleAuthorizePost(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!isSameOriginPost(req, this.publicBase)) {
      sendConsentHtmlError(res, 403, "<h3>Cross-origin authorization request rejected.</h3>");
      return true;
    }
    let rawAuthorizeBody: string;
    try {
      rawAuthorizeBody = await readBody(req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      json(res, msg.includes("too large") ? 413 : 400, { error: "invalid_request" });
      return true;
    }
    const params = new URLSearchParams(rawAuthorizeBody);
    const csrfToken = params.get("csrf_token") || "";
    const decision = (params.get("decision") || "approve").toLowerCase();
    const ownerKey = (params.get("owner_key") || "").trim();
    const clientId = params.get("client_id") || "";
    const redirectUri = params.get("redirect_uri") || "";
    const state = params.get("state") || "";
    const codeChallenge = params.get("code_challenge") || "";
    const scope = params.get("scope") || "mcp offline_access";
    const resource = normalizeOAuthResource(params.get("resource"), `${this.publicBase}/mcp`);

    const preClient = await this.store.getClient(clientId);
    const canRetryForm = isClientRedirectAllowed(preClient, clientId, redirectUri);

    const csrfCookieRes = parseStrictSingleCookie(req, "nomsod_csrf");
    const csrfCookieVal = csrfCookieRes.ok ? csrfCookieRes.value || "" : "";
    const csrfResult = csrfCookieRes.ok
      ? this.store.consumeCsrfTokenDetailed(csrfToken, clientId, redirectUri, {
          browserBind: csrfCookieVal,
          codeChallenge,
          scope,
          resource,
          state
        })
      : ({ ok: false as const, reason: "cookie_mismatch" as const });
    if (!csrfResult.ok) {
      console.warn("[oauth] authorize rejected: invalid_or_expired_csrf", {
        clientId,
        reason: csrfResult.reason,
        hasToken: Boolean(csrfToken)
      });
      if (canRetryForm) {
        const { csrfToken: freshCsrf, setCookie: freshCsrfCookie } = this.issueBoundCsrf({
          clientId,
          redirectUri,
          state,
          codeChallenge,
          scope,
          resource
        });
        this.renderConsentPage(res, 403, {
          clientDisplayName: preClient?.clientName || "MCP",
          csrfToken: freshCsrf,
          clientId,
          redirectUri,
          state,
          codeChallenge,
          scope,
          resource,
          errorMessage: "Session expired or form already submitted. Please enter your Owner key to try again.",
          extraHeaders: { "set-cookie": freshCsrfCookie }
        });
        return true;
      }
      sendConsentHtmlError(res, 403, "<h3>Session expired or invalid CSRF token. Please go back and try again.</h3>");
      return true;
    }

    if (decision === "deny") {
      if (!canRetryForm) {
        json(res, 400, { error: "invalid_request" });
        return true;
      }
      const callback = new URL(redirectUri);
      callback.searchParams.set("error", "access_denied");
      if (state) callback.searchParams.set("state", state);
      callback.searchParams.set("iss", this.publicBase);
      res.writeHead(302, { location: callback.toString(), "cache-control": "no-store" });
      res.end();
      return true;
    }

    const clientIp = extractClientIp(req);
    if (this.isIpRateLimited(clientIp)) {
      console.warn("[oauth] authorize rejected: ip_rate_limited", { clientId });
      res.writeHead(429, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(Math.ceil(AUTH_RATE_LIMIT_WINDOW_MS / 1000))
      });
      res.end("<h3>Too many failed authorization attempts. Please wait 5 minutes and try again.</h3>");
      return true;
    }

    if (!this.ownerKey || !safeSecretEqual(ownerKey, this.ownerKey)) {
      this.recordAuthFailure(clientIp);
      console.warn("[oauth] authorize rejected: invalid_owner_key", {
        clientId,
        ownerKeyConfigured: Boolean(this.ownerKey)
      });
      if (canRetryForm && !this.isIpRateLimited(clientIp)) {
        const { csrfToken: freshCsrf, setCookie: freshCsrfCookie } = this.issueBoundCsrf({
          clientId,
          redirectUri,
          state,
          codeChallenge,
          scope,
          resource
        });
        this.renderConsentPage(res, 401, {
          clientDisplayName: preClient?.clientName || "MCP",
          csrfToken: freshCsrf,
          clientId,
          redirectUri,
          state,
          codeChallenge,
          scope,
          resource,
          errorMessage: "Authorization denied. Owner key is incorrect — please try again.",
          expandOwnerKey: true,
          extraHeaders: { "set-cookie": freshCsrfCookie }
        });
        return true;
      }
      sendConsentHtmlError(res, 401, "<h3>Authorization denied.</h3>");
      return true;
    }
    this.clearAuthFailures(clientIp);
    const fallbackEmail = this.getSingleOwnerFallbackEmail();
    if (fallbackEmail) {
      console.info("[oauth] authorize approved via owner_key with single-owner email fallback", { clientId });
    }

    await this.issueCodeAndRedirect(res, {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scope,
      resource,
      ...(fallbackEmail ? { email: fallbackEmail } : {})
    });
    return true;
  }
}

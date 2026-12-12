import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { resolveClusterKey, signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";
import { OAuthStore } from "./oauth-store.js";

export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
  allowedEmails: string[];
}

export interface OAuthServiceOptions {
  googleAuth?: GoogleAuthConfig;
  fetchImpl?: typeof fetch;
}

export function resolveGoogleAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  fallbackEnv?: Record<string, string>
): GoogleAuthConfig | undefined {
  const readVal = (key: string): string =>
    (env[key] || fallbackEnv?.[key] || "").trim();
  const clientId = readVal("NOMSOD_GOOGLE_AUTH_CLIENT_ID");
  const clientSecret = readVal("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET");
  const allowedEmails = readVal("NOMSOD_OWNER_EMAILS")
    .split(",")
    .map(v => v.trim().toLowerCase())
    .filter(v => v.length > 0 && v.includes("@"));
  if (!clientId || !clientSecret || allowedEmails.length === 0) return undefined;
  return {
    clientId,
    clientSecret,
    allowedEmails: [...new Set(allowedEmails)]
  };
}

export function normalizeOAuthResource(raw: string | null | undefined, fallback: string): string {
  const stripped = (raw || "").trim().replace(/\/+$/, "");
  return stripped || fallback.trim().replace(/\/+$/, "");
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie || "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function buildGoogleBindCookie(value: string, secure: boolean, maxAgeSeconds: number): string {
  return `nomsod_gauth=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/oauth/google/callback; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

function parseJwtPayload(idToken: string): Record<string, unknown> | undefined {
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}


function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

function safeSecretEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
}

function validRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function trustedLegacyChatGptClient(clientId: string, redirectUri: string): boolean {
  if (!clientId.startsWith("nmc_")) return false;

  try {
    const url = new URL(redirectUri);
    if (url.protocol !== "https:") return false;

    const host = url.hostname.toLowerCase();
    return host === "chatgpt.com" || host.endsWith(".chatgpt.com");
  } catch {
    return false;
  }
}

const TRUSTED_AI_EXACT_HOSTS = [
  "oauth-redirect.googleusercontent.com"
];

const TRUSTED_AI_CLIENT_HOSTS = [
  "google.com",
  "google.dev",
  "chatgpt.com",
  "openai.com",
  "claude.ai",
  "anthropic.com"
];

function isTrustedAiClientRedirect(redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    const host = url.hostname.toLowerCase();
    if (url.protocol === "http:") {
      return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    }
    if (url.protocol !== "https:") return false;
    if (TRUSTED_AI_EXACT_HOSTS.includes(host)) return true;
    return TRUSTED_AI_CLIENT_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function isClientRedirectAllowed(
  client: { redirectUris: string[]; clientSecret?: string } | undefined,
  clientId: string,
  redirectUri: string
): boolean {
  if (!client && trustedLegacyChatGptClient(clientId, redirectUri)) return true;
  if (!client) return false;
  if (client.redirectUris.includes(redirectUri)) return true;
  if (Boolean(client.clientSecret) && isTrustedAiClientRedirect(redirectUri)) return true;
  return false;
}
const CONSENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'";
const AUTH_RATE_LIMIT_MAX_FAILURES = 6;
const AUTH_RATE_LIMIT_WINDOW_MS = 5 * 60_000;

export function extractClientIp(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const remote = req.socket?.remoteAddress || "unknown";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (isLoopback) {
    const trustCfRaw = (env.NOMSOD_TRUST_CF_HEADERS || "").trim().toLowerCase();
    const trustCf = trustCfRaw !== "false" && trustCfRaw !== "0" && trustCfRaw !== "no" && trustCfRaw !== "off";
    if (trustCf) {
      const cf = req.headers["cf-connecting-ip"];
      if (typeof cf === "string" && cf.trim()) return cf.trim();
    }
    const trustProxyRaw = (env.NOMSOD_TRUST_PROXY_HEADERS || "").trim().toLowerCase();
    const trustProxy =
      trustProxyRaw !== "false" && trustProxyRaw !== "0" && trustProxyRaw !== "no" && trustProxyRaw !== "off";
    if (trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string" && xff.trim()) {
        const parts = xff.split(",").map(p => p.trim()).filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1];
      }
    }
  }
  return remote;
}

const REGISTER_RATE_LIMIT_WINDOW_MS = 5 * 60_000;
const REGISTER_RATE_LIMIT_MAX_REQUESTS = 20;

function buildCsrfBindCookie(value: string, secure: boolean, maxAgeSeconds: number): string {
  return `nomsod_csrf=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

function isSameOriginPost(req: IncomingMessage, publicBase: string): boolean {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(publicBase).origin;
  } catch {
    return true;
  }
  const originHeader = String(req.headers["origin"] || "").trim();
  if (originHeader) {
    return originHeader === expectedOrigin;
  }
  const refererHeader = String(req.headers["referer"] || "").trim();
  if (refererHeader) {
    try {
      return new URL(refererHeader).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  return true;
}

export class OAuthService {
  private readonly failedAuthByIp = new Map<string, number[]>();
  private readonly registerByIp = new Map<string, number[]>();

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


  private renderConsentPage(
    res: ServerResponse,
    statusCode: number,
    opts: {
      clientDisplayName: string;
      csrfToken: string;
      clientId: string;
      redirectUri: string;
      state: string;
      codeChallenge: string;
      scope: string;
      resource: string;
      errorMessage?: string;
      expandOwnerKey?: boolean;
      extraHeaders?: Record<string, string | string[]>;
    }
  ): void {
    const hiddenInputs = `<input type="hidden" name="csrf_token" value="${htmlEscape(opts.csrfToken)}">
<input type="hidden" name="client_id" value="${htmlEscape(opts.clientId)}">
<input type="hidden" name="redirect_uri" value="${htmlEscape(opts.redirectUri)}">
<input type="hidden" name="state" value="${htmlEscape(opts.state)}">
<input type="hidden" name="code_challenge" value="${htmlEscape(opts.codeChallenge)}">
<input type="hidden" name="scope" value="${htmlEscape(opts.scope)}">
<input type="hidden" name="resource" value="${htmlEscape(opts.resource)}">`;

    const ownerKeyForm = `<form method="post" action="/oauth/authorize">
${hiddenInputs}
<label>Owner key</label>
<input type="password" name="owner_key" autocomplete="off" data-lpignore="true" data-1p-ignore="true" autofocus>
<div class="actions">
<button type="submit" name="decision" value="approve">Authorize ${htmlEscape(opts.clientDisplayName)}</button>
<button type="submit" name="decision" value="deny" class="deny">Deny</button>
</div>
</form>`;

    const authControls = this.googleAuth
      ? `<form method="post" action="/oauth/google/start">
${hiddenInputs}
<button type="submit" class="google">Continue with Google</button>
</form>
<details class="fallback"${opts.expandOwnerKey ? " open" : ""}>
<summary>Or use Owner key / Deny</summary>
${ownerKeyForm}
</details>`
      : ownerKeyForm;

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Nomsod MCP</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;min-height:100vh;display:grid;place-items:center}
main{width:min(440px,calc(100% - 32px));background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;box-sizing:border-box}
h1{font-size:22px;margin:0 0 12px}p{color:#94a3b8;line-height:1.5}label{display:block;margin-top:16px;font-weight:600}
input{width:100%;box-sizing:border-box;margin-top:8px;padding:12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:white}
.error{background:#450a0a;border:1px solid #dc2626;color:#fecaca;border-radius:8px;padding:10px 12px;margin:14px 0 0;font-size:14px;line-height:1.4}
.actions{display:flex;flex-direction:row-reverse;gap:10px;margin-top:18px}
button{flex:1;width:100%;padding:12px;border:0;border-radius:8px;background:#2563eb;color:white;font-weight:700;cursor:pointer}
button.google{background:#ffffff;color:#0f172a;margin-top:18px;font-size:15px}
button.deny{background:transparent;border:1px solid #475569;color:#cbd5e1}
details.fallback{margin-top:18px;border-top:1px solid #334155;padding-top:14px}
details.fallback summary{color:#94a3b8;cursor:pointer;font-size:14px;user-select:none}
</style>
</head>
<body><main>
<h1>Authorize Nomsod MCP</h1>
<p>Allow this ${htmlEscape(opts.clientDisplayName)} client to access computers connected to your Nomsod Gateway.</p>
${opts.errorMessage ? `<div class="error">${htmlEscape(opts.errorMessage)}</div>` : ""}
${authControls}
</main></body></html>`;

    res.writeHead(statusCode, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": CONSENT_CSP,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      ...(opts.extraHeaders || {})
    });
    res.end(html);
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

  private googleAuth?: GoogleAuthConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly publicBase: string,
    private readonly ownerKey: string,
    private readonly store = new OAuthStore(),
    options: OAuthServiceOptions = {}
  ) {
    this.googleAuth = options.googleAuth;
    this.fetchImpl = options.fetchImpl ?? fetch;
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

  verifyDashboardSession(req: IncomingMessage): { email: string } | null {
    if (!this.googleAuth) return null;
    const key = this.dashboardSigningKey();
    if (!key) return null;
    const cookies = parseCookies(req);
    const token = cookies.nomsod_dash;
    if (!token) return null;
    const payload = verifyClusterToken<{ email?: string }>(token, "ndsh1", key);
    const email = typeof payload?.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!email || !this.googleAuth.allowedEmails.includes(email)) {
      return null;
    }
    return { email };
  }

  startDashboardGoogleLogin(res: ServerResponse): void {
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
    const gState = this.store.issueGoogleAuthState({
      flow: "dashboard",
      clientId: "nomsod-dashboard",
      redirectUri: `${this.publicBase}/`,
      state: "",
      codeChallenge: "",
      scope: "dashboard",
      resource: `${this.publicBase}/`,
      oidcNonce,
      browserBind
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

    if (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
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
      let body: any;
      try { body = JSON.parse(await readBody(req)); }
      catch (err) {
        const msg = err instanceof Error ? err.message : "";
        json(res, msg.includes("too large") ? 413 : 400, { error: "invalid_client_metadata" });
        return true;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        json(res, 400, { error: "invalid_client_metadata" });
        return true;
      }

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

    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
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
        if (codeChallengeMethod !== "S256") {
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

    if (req.method === "POST" && url.pathname === "/oauth/authorize") {
      if (!isSameOriginPost(req, this.publicBase)) {
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff"
        });
        res.end("<h3>Cross-origin authorization request rejected.</h3>");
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

      const csrfCookieVal = parseCookies(req)["nomsod_csrf"] || "";
      const csrfResult = this.store.consumeCsrfTokenDetailed(csrfToken, clientId, redirectUri, {
        browserBind: csrfCookieVal,
        codeChallenge,
        scope,
        resource,
        state
      });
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
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff"
        });
        res.end("<h3>Session expired or invalid CSRF token. Please go back and try again.</h3>");
        return true;
      }

      if (decision === "deny") {
        const denyClient = preClient;
        if (!isClientRedirectAllowed(denyClient, clientId, redirectUri)) {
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
        res.writeHead(401, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff"
        });
        res.end("<h3>Authorization denied.</h3>");
        return true;
      }
      this.clearAuthFailures(clientIp);

      await this.issueCodeAndRedirect(res, {
        clientId,
        redirectUri,
        state,
        codeChallenge,
        scope,
        resource
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/oauth/google/start") {
      if (!this.googleAuth) {
        json(res, 404, { error: "google_auth_disabled" });
        return true;
      }
      if (!isSameOriginPost(req, this.publicBase)) {
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff"
        });
        res.end("<h3>Cross-origin sign-in request rejected.</h3>");
        return true;
      }

      let rawGoogleStartBody: string;
      try {
        rawGoogleStartBody = await readBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        json(res, msg.includes("too large") ? 413 : 400, { error: "invalid_request" });
        return true;
      }
      const params = new URLSearchParams(rawGoogleStartBody);
      const csrfToken = params.get("csrf_token") || "";
      const clientId = params.get("client_id") || "";
      const redirectUri = params.get("redirect_uri") || "";
      const state = params.get("state") || "";
      const codeChallenge = params.get("code_challenge") || "";
      const scope = params.get("scope") || "mcp offline_access";
      const resource = normalizeOAuthResource(params.get("resource"), `${this.publicBase}/mcp`);

      const preClient = await this.store.getClient(clientId);
      const canRetryForm = isClientRedirectAllowed(preClient, clientId, redirectUri);

      const csrfCookieVal = parseCookies(req)["nomsod_csrf"] || "";
      const csrfResult = this.store.consumeCsrfTokenDetailed(csrfToken, clientId, redirectUri, {
        browserBind: csrfCookieVal,
        codeChallenge,
        scope,
        resource,
        state
      });
      if (!csrfResult.ok) {
        console.warn("[oauth] google_start rejected: invalid_or_expired_csrf", {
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
            errorMessage: "Session expired or form already submitted. Please try signing in again.",
            extraHeaders: { "set-cookie": freshCsrfCookie }
          });
          return true;
        }
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff"
        });
        res.end("<h3>Session expired or invalid CSRF token. Please go back and try again.</h3>");
        return true;
      }

      const clientIp = extractClientIp(req);
      if (this.isIpRateLimited(clientIp)) {
        console.warn("[oauth] google_start rejected: ip_rate_limited", { clientId });
        res.writeHead(429, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": String(Math.ceil(AUTH_RATE_LIMIT_WINDOW_MS / 1000))
        });
        res.end("<h3>Too many failed authorization attempts. Please wait 5 minutes and try again.</h3>");
        return true;
      }

      if (!canRetryForm) {
        json(res, 400, { error: "invalid_request" });
        return true;
      }
      const isConfidential = Boolean(preClient && preClient.clientSecret);
      if (!codeChallenge && !isConfidential) {
        json(res, 400, { error: "invalid_request" });
        return true;
      }
      if (resource !== `${this.publicBase}/mcp` || !scope.split(/\s+/).includes("mcp")) {
        json(res, 400, { error: "invalid_target" });
        return true;
      }

      const oidcNonce = randomBytes(16).toString("base64url");
      const browserBind = randomBytes(16).toString("base64url");
      const googleState = this.store.issueGoogleAuthState(
        {
          clientId,
          redirectUri,
          state,
          codeChallenge,
          scope,
          resource,
          oidcNonce,
          browserBind
        },
        600
      );

      const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      googleUrl.searchParams.set("client_id", this.googleAuth.clientId);
      googleUrl.searchParams.set("redirect_uri", `${this.publicBase}/oauth/google/callback`);
      googleUrl.searchParams.set("response_type", "code");
      googleUrl.searchParams.set("scope", "openid email");
      googleUrl.searchParams.set("state", googleState);
      googleUrl.searchParams.set("nonce", oidcNonce);
      googleUrl.searchParams.set("prompt", "select_account");
      if (this.googleAuth.allowedEmails.length === 1) {
        googleUrl.searchParams.set("login_hint", this.googleAuth.allowedEmails[0]);
      }

      res.writeHead(302, {
        location: googleUrl.toString(),
        "cache-control": "no-store",
        "set-cookie": buildGoogleBindCookie(browserBind, this.publicBase.startsWith("https://"), 600)
      });
      res.end();
      return true;
    }

    if (req.method === "GET" && url.pathname === "/oauth/google/callback") {
      if (!this.googleAuth) {
        json(res, 404, { error: "google_auth_disabled" });
        return true;
      }

      const secureCookie = this.publicBase.startsWith("https://");
      const clearCookie = buildGoogleBindCookie("", secureCookie, 0);
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      const errorParam = url.searchParams.get("error") || "";
      const cookieBind = parseCookies(req)["nomsod_gauth"] || "";

      const stateRecord = this.store.consumeGoogleAuthState(state);
      if (!stateRecord || !cookieBind || !safeSecretEqual(cookieBind, stateRecord.browserBind)) {
        console.warn("[oauth] google_callback rejected: invalid_state_or_cookie", {
          hasState: Boolean(state),
          stateValid: Boolean(stateRecord),
          hasCookie: Boolean(cookieBind)
        });
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "set-cookie": clearCookie
        });
        res.end("<h3>Google sign-in session expired or invalid. Please restart authorization from your AI client.</h3>");
        return true;
      }

      const preClient = await this.store.getClient(stateRecord.clientId);
      const canRetryForm = isClientRedirectAllowed(preClient, stateRecord.clientId, stateRecord.redirectUri);
      const renderRetryOrHtml = (statusCode: number, message: string) => {
        if (canRetryForm) {
          const { csrfToken: freshCsrf, setCookie: freshCsrfCookie } = this.issueBoundCsrf({
            clientId: stateRecord.clientId,
            redirectUri: stateRecord.redirectUri,
            state: stateRecord.state,
            codeChallenge: stateRecord.codeChallenge,
            scope: stateRecord.scope,
            resource: stateRecord.resource
          });
          this.renderConsentPage(res, statusCode, {
            clientDisplayName: preClient?.clientName || "MCP",
            csrfToken: freshCsrf,
            clientId: stateRecord.clientId,
            redirectUri: stateRecord.redirectUri,
            state: stateRecord.state,
            codeChallenge: stateRecord.codeChallenge,
            scope: stateRecord.scope,
            resource: stateRecord.resource,
            errorMessage: message,
            extraHeaders: { "set-cookie": [clearCookie, freshCsrfCookie] }
          });
          return;
        }
        res.writeHead(statusCode, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "set-cookie": clearCookie
        });
        res.end(`<h3>${htmlEscape(message)}</h3>`);
      };

      if (errorParam) {
        console.warn("[oauth] google_callback rejected: provider_error", {
          clientId: stateRecord.clientId,
          error: errorParam
        });
        renderRetryOrHtml(401, "Google sign-in was cancelled or denied. Please try again or use Owner key.");
        return true;
      }

      if (!code) {
        renderRetryOrHtml(400, "Google sign-in did not return an authorization code. Please try again.");
        return true;
      }

      const clientIp = extractClientIp(req);
      if (this.isIpRateLimited(clientIp)) {
        console.warn("[oauth] google_callback rejected: ip_rate_limited", { clientId: stateRecord.clientId });
        res.writeHead(429, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": String(Math.ceil(AUTH_RATE_LIMIT_WINDOW_MS / 1000)),
          "set-cookie": clearCookie
        });
        res.end("<h3>Too many failed authorization attempts. Please wait 5 minutes and try again.</h3>");
        return true;
      }

      let idToken = "";
      let exchangeStatus: number | undefined;
      try {
        const tokenResp = await this.fetchImpl("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code,
            client_id: this.googleAuth.clientId,
            client_secret: this.googleAuth.clientSecret,
            redirect_uri: `${this.publicBase}/oauth/google/callback`,
            grant_type: "authorization_code"
          }).toString(),
          signal: AbortSignal.timeout(10_000)
        });
        exchangeStatus = tokenResp.status;
        if (tokenResp.ok) {
          const tokenJson = (await tokenResp.json()) as { id_token?: unknown };
          if (typeof tokenJson?.id_token === "string") {
            idToken = tokenJson.id_token;
          }
        }
      } catch {
        exchangeStatus = undefined;
      }

      if (!idToken) {
        console.warn("[oauth] google_callback rejected: token_exchange_failed", {
          clientId: stateRecord.clientId,
          status: exchangeStatus
        });
        renderRetryOrHtml(502, "Could not verify sign-in with Google. Please try again or use Owner key.");
        return true;
      }

      const claims = parseJwtPayload(idToken);
      const iss = claims?.iss;
      const aud = claims?.aud;
      const exp = claims?.exp;
      const nonce = claims?.nonce;
      const emailVerified = claims?.email_verified;
      const email = claims?.email;

      let claimFailure: string | undefined;
      if (!claims) {
        claimFailure = "malformed_id_token";
      } else if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
        claimFailure = "invalid_issuer";
      } else if (aud !== this.googleAuth.clientId) {
        claimFailure = "invalid_audience";
      } else if (typeof exp !== "number" || exp <= Math.floor(Date.now() / 1000)) {
        claimFailure = "expired_token";
      } else if (typeof nonce !== "string" || !safeSecretEqual(nonce, stateRecord.oidcNonce)) {
        claimFailure = "nonce_mismatch";
      } else if (emailVerified !== true) {
        claimFailure = "email_unverified";
      } else if (
        typeof email !== "string" ||
        !this.googleAuth.allowedEmails.includes(email.trim().toLowerCase())
      ) {
        claimFailure = "email_not_allowed";
      }

      if (claimFailure) {
        this.recordAuthFailure(clientIp);
        console.warn("[oauth] google_callback rejected: unauthorized_email_or_claims", {
          clientId: stateRecord.clientId,
          reason: claimFailure
        });
        if (!this.isIpRateLimited(clientIp)) {
          renderRetryOrHtml(
            403,
            "This Google account is not authorized. Please sign in with your owner email or use Owner key."
          );
          return true;
        }
        res.writeHead(403, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": CONSENT_CSP,
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "set-cookie": clearCookie
        });
        res.end("<h3>Authorization denied.</h3>");
        return true;
      }

      this.clearAuthFailures(clientIp);
      if (stateRecord.flow === "dashboard") {
        const key = this.dashboardSigningKey();
        if (!key) {
          json(res, 503, { error: "dashboard_signing_key_unavailable" });
          return true;
        }
        const normalizedEmail = String(email).trim().toLowerCase();
        const dashToken = signClusterToken(
          "ndsh1",
          { email: normalizedEmail },
          key,
          12 * 3600
        );
        const dashCookie = this.buildDashboardCookie(dashToken, 12 * 3600);
        res.writeHead(302, {
          location: "/",
          "cache-control": "no-store",
          "set-cookie": [clearCookie, dashCookie]
        });
        res.end();
        return true;
      }

      const normalizedEmail = String(email).trim().toLowerCase();
      await this.issueCodeAndRedirect(res, {
        clientId: stateRecord.clientId,
        redirectUri: stateRecord.redirectUri,
        state: stateRecord.state,
        codeChallenge: stateRecord.codeChallenge,
        scope: stateRecord.scope,
        resource: stateRecord.resource,
        email: normalizedEmail,
        extraHeaders: { "set-cookie": clearCookie }
      });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      let raw: string;
      try {
        raw = await readBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        json(res, msg.includes("too large") ? 413 : 400, { error: "invalid_request" });
        return true;
      }
      let params: URLSearchParams;
      try {
        if ((req.headers["content-type"] || "").includes("application/json")) {
          const parsed = JSON.parse(raw);
          params = new URLSearchParams(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
        } else {
          params = new URLSearchParams(raw);
        }
      } catch {
        json(res, 400, { error: "invalid_request" });
        return true;
      }

      const grantType = params.get("grant_type") || "";
      let clientId = params.get("client_id") || "";
      let clientSecret = params.get("client_secret") || "";

      const authHeader = req.headers.authorization || "";
      if (authHeader.startsWith("Basic ") || authHeader.startsWith("basic ")) {
        try {
          const credentials = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
          const colonIndex = credentials.indexOf(":");
          if (colonIndex !== -1) {
            clientId = decodeURIComponent(credentials.slice(0, colonIndex));
            clientSecret = decodeURIComponent(credentials.slice(colonIndex + 1));
          }
        } catch {}
      }

      const client = await this.store.getClient(clientId);
      if (client?.clientSecret) {
        if (!clientSecret || !safeSecretEqual(clientSecret, client.clientSecret)) {
          console.warn("[oauth] token rejected: invalid_client_secret", { clientId, grantType });
          json(res, 401, { error: "invalid_client", error_description: "Invalid client credentials" });
          return true;
        }
      }

      const resource = normalizeOAuthResource(params.get("resource"), `${this.publicBase}/mcp`);

      if (resource !== `${this.publicBase}/mcp`) {
        json(res, 400, { error: "invalid_target" });
        return true;
      }

      if (grantType === "refresh_token") {
        const refreshToken = params.get("refresh_token") || "";
        const tokenClientId = await this.store.peekRefreshTokenClientId(refreshToken);
        const tokenClient = tokenClientId ? await this.store.getClient(tokenClientId) : undefined;
        if (tokenClient?.clientSecret) {
          if (
            !clientId ||
            clientId !== tokenClient.clientId ||
            !clientSecret ||
            !safeSecretEqual(clientSecret, tokenClient.clientSecret)
          ) {
            console.warn("[oauth] refresh_token rejected: invalid_client_secret", {
              clientId: clientId || "(omitted)",
              grantType
            });
            json(res, 401, { error: "invalid_client", error_description: "Invalid client credentials" });
            return true;
          }
        }
        const rotated = await this.store.rotateRefreshToken(
          refreshToken,
          clientId || undefined,
          resource
        );
        if (!rotated) {
          json(res, 400, { error: "invalid_grant" });
          return true;
        }
        json(res, 200, {
          access_token: rotated.accessToken,
          token_type: "Bearer",
          expires_in: rotated.expiresIn,
          refresh_token: rotated.refreshToken,
          scope: rotated.scope
        });
        return true;
      }

      if (grantType !== "authorization_code") {
        json(res, 400, { error: "unsupported_grant_type" });
        return true;
      }

      const code = params.get("code") || "";
      const redirectUri = params.get("redirect_uri") || "";
      const verifier = params.get("code_verifier") || "";
      let validationError: string | undefined;
      const record = await this.store.consumeAuthorizationCode(code, candidate => {
        if (
          candidate.clientId !== clientId ||
          candidate.redirectUri !== redirectUri ||
          candidate.resource !== resource
        ) {
          return false;
        }
        if (candidate.codeChallenge) {
          if (!verifier) {
            validationError = "code_verifier required";
            return false;
          }
          const expected = createHash("sha256").update(verifier).digest("base64url");
          if (!safeSecretEqual(expected, candidate.codeChallenge)) {
            validationError = "PKCE verification failed";
            return false;
          }
        } else if (!client?.clientSecret) {
          return false;
        }
        return true;
      });
      if (!record) {
        json(res, 400, {
          error: "invalid_grant",
          ...(validationError ? { error_description: validationError } : {})
        });
        return true;
      }

      const tokens = await this.store.issueTokens(
        record.clientId,
        record.scope,
        record.resource,
        record.email
      );
      json(res, 200, {
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        scope: record.scope
      });
      return true;
    }

    return false;
  }
}

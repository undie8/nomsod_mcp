import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";

export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
  allowedEmails: string[];
}

export interface OAuthServiceOptions {
  googleAuth?: GoogleAuthConfig;
  ownerEmails?: string[];
  fetchImpl?: typeof fetch;
  onTokenRevoked?: (tokenKey: string, expiresAtMs: number) => void | Promise<void>;
}

export const CONSENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'";
export const AUTH_RATE_LIMIT_MAX_FAILURES = 6;
export const AUTH_RATE_LIMIT_WINDOW_MS = 5 * 60_000;
export const REGISTER_RATE_LIMIT_WINDOW_MS = 5 * 60_000;
export const REGISTER_RATE_LIMIT_MAX_REQUESTS = 20;

export function resolveOwnerEmails(
  env: NodeJS.ProcessEnv = process.env,
  fallbackEnv?: Record<string, string>
): string[] {
  const raw = (env.NOMSOD_OWNER_EMAILS || fallbackEnv?.NOMSOD_OWNER_EMAILS || "").trim();
  if (!raw) return [];
  const emails = raw
    .split(",")
    .map(v => v.trim().toLowerCase())
    .filter(v => v.length > 0 && v.includes("@"));
  return [...new Set(emails)];
}

export function resolveSingleOwnerEmail(emails?: readonly string[]): string | undefined {
  if (!emails || emails.length === 0) return undefined;
  const unique = [...new Set(emails.map(v => v.trim().toLowerCase()).filter(v => v.length > 0))];
  if (unique.length !== 1) return undefined;
  return unique[0].includes("@") ? unique[0] : undefined;
}

export function resolveGoogleAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  fallbackEnv?: Record<string, string>
): GoogleAuthConfig | undefined {
  const readVal = (key: string): string =>
    (env[key] || fallbackEnv?.[key] || "").trim();
  const clientId = readVal("NOMSOD_GOOGLE_AUTH_CLIENT_ID");
  const clientSecret = readVal("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET");
  const allowedEmails = resolveOwnerEmails(env, fallbackEnv);
  if (!clientId || !clientSecret || allowedEmails.length === 0) return undefined;
  return {
    clientId,
    clientSecret,
    allowedEmails
  };
}

export function normalizeOAuthResource(raw: string | null | undefined, fallback: string): string {
  const stripped = (raw || "").trim().replace(/\/+$/, "");
  return stripped || fallback.trim().replace(/\/+$/, "");
}

export function parseCookies(req: IncomingMessage): Record<string, string> {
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

/**
 * Parses `name` across ALL raw `Cookie` headers and repeated semicolon-separated pairs,
 * rejecting duplicate occurrences fail-closed (guards against cookie-tossing/shadowing).
 */
export function parseStrictSingleCookie(
  req: Pick<IncomingMessage, "rawHeaders" | "headers">,
  name: string
): { ok: true; value: string | null } | { ok: false; reason: "duplicate_cookie" } {
  const headerValues: string[] = [];
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === "cookie") {
        headerValues.push(req.rawHeaders[i + 1] ?? "");
      }
    }
  } else if (Array.isArray(req.headers.cookie)) {
    for (const item of req.headers.cookie) {
      if (typeof item === "string") headerValues.push(item);
    }
  } else if (typeof req.headers.cookie === "string") {
    headerValues.push(req.headers.cookie);
  }

  let found: string | null = null;
  let count = 0;
  for (const header of headerValues) {
    for (const part of header.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (key === name) {
        count += 1;
        if (count > 1) {
          return { ok: false, reason: "duplicate_cookie" };
        }
        const raw = trimmed.slice(eq + 1).trim();
        try {
          found = decodeURIComponent(raw);
        } catch {
          found = raw;
        }
      }
    }
  }
  return { ok: true, value: found };
}

export function buildGoogleBindCookie(value: string, secure: boolean, maxAgeSeconds: number): string {
  return `nomsod_gauth=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/oauth/google/callback; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

export function buildCsrfBindCookie(value: string, secure: boolean, maxAgeSeconds: number): string {
  return `nomsod_csrf=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

export function parseJwtPayload(idToken: string): Record<string, unknown> | undefined {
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

export function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<string> {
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

export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

export function safeSecretEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
}

export function validRedirectUri(value: string): boolean {
  if (value.includes("#")) return false;
  try {
    const url = new URL(value);
    if (url.hash !== "") return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function trustedLegacyChatGptClient(clientId: string, redirectUri: string): boolean {
  if (!clientId.startsWith("nmc_")) return false;
  if (redirectUri.includes("#")) return false;

  try {
    const url = new URL(redirectUri);
    if (url.hash !== "" || url.protocol !== "https:") return false;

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

export function isTrustedAiClientRedirect(redirectUri: string): boolean {
  if (redirectUri.includes("#")) return false;
  try {
    const url = new URL(redirectUri);
    if (url.hash !== "") return false;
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

export function isClientRedirectAllowed(
  client: { redirectUris: string[]; clientSecret?: string } | undefined,
  clientId: string,
  redirectUri: string
): boolean {
  if (!validRedirectUri(redirectUri)) return false;
  if (!client && trustedLegacyChatGptClient(clientId, redirectUri)) return true;
  if (!client) return false;
  if (client.redirectUris.includes(redirectUri)) return true;
  if (Boolean(client.clientSecret) && client.redirectUris.length === 0 && isTrustedAiClientRedirect(redirectUri)) {
    return true;
  }
  return false;
}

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

export function isSameOriginPost(req: IncomingMessage, publicBase: string): boolean {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(publicBase).origin;
  } catch {
    return false;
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
  return secFetchSite === "same-origin";
}

export interface ConsentPageOptions {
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
  singleOwnerEmailFallback?: boolean;
  extraHeaders?: Record<string, string | string[]>;
}

export function renderConsentPageHtml(opts: ConsentPageOptions, googleAuthEnabled: boolean): string {
  const hiddenInputs = `<input type="hidden" name="csrf_token" value="${htmlEscape(opts.csrfToken)}">
<input type="hidden" name="client_id" value="${htmlEscape(opts.clientId)}">
<input type="hidden" name="redirect_uri" value="${htmlEscape(opts.redirectUri)}">
<input type="hidden" name="state" value="${htmlEscape(opts.state)}">
<input type="hidden" name="code_challenge" value="${htmlEscape(opts.codeChallenge)}">
<input type="hidden" name="scope" value="${htmlEscape(opts.scope)}">
<input type="hidden" name="resource" value="${htmlEscape(opts.resource)}">`;

  const ownerKeyHint = opts.singleOwnerEmailFallback
    ? googleAuthEnabled
      ? "Warning: Owner key sign-in skips Google verification and assigns the single configured owner email to this token. Prefer Continue with Google when available."
      : "Note: Owner key sign-in assigns the single configured owner email to this token without per-user verification."
    : googleAuthEnabled
      ? "Warning: Owner key tokens do not attach an account email automatically. Prefer Continue with Google for per-account tracking."
      : "Warning: Owner key tokens do not attach an account email automatically because no single owner email is configured.";

  const ownerKeyForm = `<form method="post" action="/oauth/authorize">
${hiddenInputs}
<label>Owner key</label>
<input type="password" name="owner_key" autocomplete="off" data-lpignore="true" data-1p-ignore="true" autofocus>
<p class="hint">${ownerKeyHint}</p>
<div class="actions">
<button type="submit" name="decision" value="approve">Authorize ${htmlEscape(opts.clientDisplayName)}</button>
<button type="submit" name="decision" value="deny" class="deny">Deny</button>
</div>
</form>`;

  const authControls = googleAuthEnabled
    ? `<form method="post" action="/oauth/google/start">
${hiddenInputs}
<button type="submit" class="google">Continue with Google</button>
</form>
<details class="fallback"${opts.expandOwnerKey ? " open" : ""}>
<summary>Or use Owner key / Deny</summary>
${ownerKeyForm}
</details>`
    : ownerKeyForm;

  return `<!doctype html>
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
.hint{font-size:12px;color:#cbd5e1;background:#0f172a;border:1px solid #334155;border-radius:8px;padding:8px 10px;margin:10px 0 0;line-height:1.4}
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
}

export function sendConsentPage(
  res: ServerResponse,
  statusCode: number,
  opts: ConsentPageOptions,
  googleAuthEnabled: boolean
): void {
  res.writeHead(statusCode, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": CONSENT_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    ...(opts.extraHeaders || {})
  });
  res.end(renderConsentPageHtml(opts, googleAuthEnabled));
}

export function sendConsentHtmlError(
  res: ServerResponse,
  statusCode: number,
  bodyHtml: string,
  extraHeaders?: Record<string, string | string[]>
): void {
  res.writeHead(statusCode, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": CONSENT_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    ...(extraHeaders || {})
  });
  res.end(bodyHtml);
}

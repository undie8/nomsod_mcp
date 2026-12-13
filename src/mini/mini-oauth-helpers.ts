import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { MINI_CLUSTER_ID_HEX_RE } from "../shared/mini-types.js";
import type { MiniOAuthClientRecord } from "./mini-oauth-store.js";
import { constantTimeStringEqual } from "./mini-policy.js";
import { sha256Hex } from "./tenant-registry-store.js";

export const EXPLICIT_MCP_PATH_RE = /^\/c\/(mini_[a-f0-9]{12})\/mcp$/;
export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export function buildGoogleAuthRedirectUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const target = new URL(GOOGLE_AUTH_ENDPOINT);
  target.searchParams.set("client_id", params.clientId);
  target.searchParams.set("redirect_uri", params.redirectUri);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("scope", "openid email");
  target.searchParams.set("state", params.state);
  target.searchParams.set("nonce", params.nonce);
  target.searchParams.set("code_challenge", params.codeChallenge);
  target.searchParams.set("code_challenge_method", "S256");
  target.searchParams.set("prompt", "select_account");
  return target.toString();
}

export function buildOAuthConsentCsp(styleNonce: string): string {
  return [
    "default-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "img-src 'self' data:",
    "script-src 'none'",
    `style-src 'nonce-${styleNonce}'`
  ].join("; ");
}

export function applyMiniSecurityHeaders(res: ServerResponse): void {
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("pragma", "no-cache");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
}

export function sendOAuthJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string | string[]>
): void {
  applyMiniSecurityHeaders(res);
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

export function buildHostCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.max(0, Math.trunc(maxAgeSec))}`;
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
        found = trimmed.slice(eq + 1).trim();
      }
    }
  }
  return { ok: true, value: found };
}

export function validateSafeNextPath(
  rawNext: string | null | undefined,
  surface: "mini-portal" | "mini-admin"
): string {
  const fallback = surface === "mini-admin" ? "/" : "/portal";
  if (!rawNext) return fallback;
  const trimmed = rawNext.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.length > 512
  ) {
    return fallback;
  }
  let pathname: string;
  try {
    const parsed = new URL(trimmed, "https://placeholder.local");
    if (parsed.origin !== "https://placeholder.local") return fallback;
    pathname = parsed.pathname;
  } catch {
    return fallback;
  }
  if (surface === "mini-portal") {
    if (pathname === "/portal/login" || pathname === "/portal/logout") return fallback;
    if (
      pathname !== "/portal" &&
      !pathname.startsWith("/portal/") &&
      pathname !== "/enroll/desktop/approve"
    ) {
      return fallback;
    }
  } else {
    if (
      pathname === "/admin/login" ||
      pathname === "/admin/logout" ||
      pathname === "/admin/google/callback"
    ) {
      return fallback;
    }
  }
  return trimmed;
}

export function parseCanonicalMcpResource(
  rawResource: string,
  miniBaseUrl: string
): { canonicalResource: string; resourcePath: string; explicitClusterId?: string } | null {
  const base = miniBaseUrl.replace(/\/+$/, "");
  let parsed: URL;
  let baseUrl: URL;
  try {
    parsed = new URL(rawResource.trim());
    baseUrl = new URL(base);
  } catch {
    return null;
  }
  if (parsed.origin !== baseUrl.origin || parsed.search !== "" || parsed.hash !== "") {
    return null;
  }
  if (parsed.pathname === "/mcp") {
    return { canonicalResource: `${baseUrl.origin}/mcp`, resourcePath: "/mcp" };
  }
  const match = EXPLICIT_MCP_PATH_RE.exec(parsed.pathname);
  if (match && match[1] && MINI_CLUSTER_ID_HEX_RE.test(match[1])) {
    return {
      canonicalResource: `${baseUrl.origin}/c/${match[1]}/mcp`,
      resourcePath: `/c/${match[1]}/mcp`,
      explicitClusterId: match[1]
    };
  }
  return null;
}

export function buildAuthorizationServerMetadata(miniBaseUrl: string): Record<string, unknown> {
  const issuer = new URL(miniBaseUrl).origin;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    scopes_supported: ["mcp", "offline_access"],
    service_documentation: `${issuer}/download`
  };
}

export function buildProtectedResourceMetadata(
  miniBaseUrl: string,
  resourcePath: string
): Record<string, unknown> {
  const issuer = new URL(miniBaseUrl).origin;
  return {
    resource: `${issuer}${resourcePath}`,
    resource_name: "Nomsod Mini",
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp", "offline_access"],
    service_documentation: `${issuer}/download`
  };
}

export function buildWwwAuthenticateHeader(
  miniBaseUrl: string,
  resourcePath: string,
  options?: { error?: "insufficient_scope" | "invalid_token"; scope?: string }
): string {
  const issuer = new URL(miniBaseUrl).origin;
  const metaUrl = `${issuer}/.well-known/oauth-protected-resource${resourcePath}`;
  const scope = options?.scope ?? "mcp";
  const parts: string[] = [];
  if (options?.error) {
    parts.push(`error="${options.error}"`);
  }
  parts.push(`resource_metadata="${metaUrl}"`);
  parts.push(`scope="${scope}"`);
  return `Bearer ${parts.join(", ")}`;
}

export async function readBoundedText(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("body_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function verifyClientSecret(
  req: IncomingMessage,
  params: URLSearchParams,
  client: MiniOAuthClientRecord
): boolean {
  let providedId = params.get("client_id") ?? "";
  let providedSecret = params.get("client_secret") ?? "";
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep > 0) {
        providedId = decodeURIComponent(decoded.slice(0, sep));
        providedSecret = decodeURIComponent(decoded.slice(sep + 1));
      }
    } catch {
      return false;
    }
  }
  if (providedId !== client.clientId) return false;
  if (!client.clientSecretHash) return true;
  if (!providedSecret) return false;
  return constantTimeStringEqual(client.clientSecretHash, sha256Hex(providedSecret));
}

const ALLOWED_OAUTH_SCOPES = new Set(["mcp", "offline_access"]);

export function validateRequestedScopes(rawScope: string | null): { ok: true; scope: string } | { ok: false } {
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

function escapeOAuthHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderOAuthConsentHtml(params: {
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
<style nonce="${escapeOAuthHtml(params.styleNonce)}">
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
    <div class="box"><div class="label">Application</div><div class="val">${escapeOAuthHtml(params.clientName)}</div></div>
    <div class="box"><div class="label">Redirect Target</div><div class="val">${escapeOAuthHtml(params.redirectOrigin)}</div></div>
    <div class="box"><div class="label">Account</div><div class="val">${escapeOAuthHtml(params.userEmail)}</div></div>
    <div class="box"><div class="label">Workspace</div><div class="val">${escapeOAuthHtml(params.clusterDisplayName)} (${escapeOAuthHtml(params.clusterId)})</div></div>
    <div class="box"><div class="label">Scope</div><div class="val">${escapeOAuthHtml(params.scope)}</div></div>
    <form method="POST" action="/oauth/consent">
      <input type="hidden" name="consent_id" value="${escapeOAuthHtml(params.consentId)}" />
      <input type="hidden" name="csrf" value="${escapeOAuthHtml(params.csrf)}" />
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="deny">Cancel</button>
        <button type="submit" name="decision" value="approve" class="allow">Allow Access</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

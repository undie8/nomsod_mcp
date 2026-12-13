import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { signClusterToken } from "../shared/cluster-token.js";
import type { OAuthStore } from "./oauth-store.js";
import {
  AUTH_RATE_LIMIT_WINDOW_MS,
  type ConsentPageOptions,
  type GoogleAuthConfig,
  buildGoogleBindCookie,
  extractClientIp,
  htmlEscape,
  isClientRedirectAllowed,
  isSameOriginPost,
  json,
  normalizeOAuthResource,
  parseJwtPayload,
  parseStrictSingleCookie,
  readBody,
  safeSecretEqual,
  sendConsentHtmlError
} from "./oauth-helpers.js";

export interface GoogleOAuthHandlerContext {
  publicBase: string;
  googleAuth?: GoogleAuthConfig;
  store: OAuthStore;
  fetchImpl: typeof fetch;
  issueBoundCsrf(opts: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    scope: string;
    resource: string;
  }): { csrfToken: string; setCookie: string };
  renderConsentPage(res: ServerResponse, statusCode: number, opts: ConsentPageOptions): void;
  issueCodeAndRedirect(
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
  ): Promise<void>;
  isIpRateLimited(ip: string): boolean;
  recordAuthFailure(ip: string): void;
  clearAuthFailures(ip: string): void;
  dashboardSigningKey(): string;
  buildDashboardCookie(value: string, maxAgeSeconds: number): string;
}

export function validateGoogleIdTokenClaims(
  idToken: string,
  expectedClientId: string,
  expectedNonce: string,
  allowedEmails: string[],
  nowSec = Math.floor(Date.now() / 1000)
): { ok: true; email: string } | { ok: false; reason: string } {
  const claims = parseJwtPayload(idToken);
  const iss = claims?.iss;
  const aud = claims?.aud;
  const exp = claims?.exp;
  const nonce = claims?.nonce;
  const emailVerified = claims?.email_verified;
  const email = claims?.email;

  if (!claims) {
    return { ok: false, reason: "malformed_id_token" };
  }
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
    return { ok: false, reason: "invalid_issuer" };
  }
  if (aud !== expectedClientId) {
    return { ok: false, reason: "invalid_audience" };
  }
  if (typeof exp !== "number" || exp <= nowSec) {
    return { ok: false, reason: "expired_token" };
  }
  if (typeof nonce !== "string" || !safeSecretEqual(nonce, expectedNonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (emailVerified !== true) {
    return { ok: false, reason: "email_unverified" };
  }
  if (typeof email !== "string" || !allowedEmails.includes(email.trim().toLowerCase())) {
    return { ok: false, reason: "email_not_allowed" };
  }
  return { ok: true, email: email.trim().toLowerCase() };
}

export async function handleGoogleStart(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: GoogleOAuthHandlerContext
): Promise<boolean> {
  if (!ctx.googleAuth) {
    json(res, 404, { error: "google_auth_disabled" });
    return true;
  }
  if (!isSameOriginPost(req, ctx.publicBase)) {
    sendConsentHtmlError(res, 403, "<h3>Cross-origin sign-in request rejected.</h3>");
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
  const resource = normalizeOAuthResource(params.get("resource"), `${ctx.publicBase}/mcp`);

  const preClient = await ctx.store.getClient(clientId);
  const canRetryForm = isClientRedirectAllowed(preClient, clientId, redirectUri);

  const csrfCookieRes = parseStrictSingleCookie(req, "nomsod_csrf");
  const csrfCookieVal = csrfCookieRes.ok ? csrfCookieRes.value || "" : "";
  const csrfResult = csrfCookieRes.ok
    ? ctx.store.consumeCsrfTokenDetailed(csrfToken, clientId, redirectUri, {
        browserBind: csrfCookieVal,
        codeChallenge,
        scope,
        resource,
        state
      })
    : ({ ok: false as const, reason: "cookie_mismatch" as const });
  if (!csrfResult.ok) {
    console.warn("[oauth] google_start rejected: invalid_or_expired_csrf", {
      clientId,
      reason: csrfResult.reason,
      hasToken: Boolean(csrfToken)
    });
    if (canRetryForm) {
      const { csrfToken: freshCsrf, setCookie: freshCsrfCookie } = ctx.issueBoundCsrf({
        clientId,
        redirectUri,
        state,
        codeChallenge,
        scope,
        resource
      });
      ctx.renderConsentPage(res, 403, {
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
    sendConsentHtmlError(res, 403, "<h3>Session expired or invalid CSRF token. Please go back and try again.</h3>");
    return true;
  }

  const clientIp = extractClientIp(req);
  if (ctx.isIpRateLimited(clientIp)) {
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
  if (resource !== `${ctx.publicBase}/mcp` || !scope.split(/\s+/).includes("mcp")) {
    json(res, 400, { error: "invalid_target" });
    return true;
  }

  const oidcNonce = randomBytes(16).toString("base64url");
  const browserBind = randomBytes(16).toString("base64url");
  const googleCodeVerifier = randomBytes(32).toString("base64url");
  const googleCodeChallenge = createHash("sha256").update(googleCodeVerifier).digest("base64url");
  const googleState = ctx.store.issueGoogleAuthState(
    {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scope,
      resource,
      oidcNonce,
      browserBind,
      googleCodeVerifier
    },
    600
  );

  const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  googleUrl.searchParams.set("client_id", ctx.googleAuth.clientId);
  googleUrl.searchParams.set("redirect_uri", `${ctx.publicBase}/oauth/google/callback`);
  googleUrl.searchParams.set("response_type", "code");
  googleUrl.searchParams.set("scope", "openid email");
  googleUrl.searchParams.set("state", googleState);
  googleUrl.searchParams.set("nonce", oidcNonce);
  googleUrl.searchParams.set("code_challenge", googleCodeChallenge);
  googleUrl.searchParams.set("code_challenge_method", "S256");
  googleUrl.searchParams.set("prompt", "select_account");
  if (ctx.googleAuth.allowedEmails.length === 1) {
    googleUrl.searchParams.set("login_hint", ctx.googleAuth.allowedEmails[0]);
  }

  res.writeHead(302, {
    location: googleUrl.toString(),
    "cache-control": "no-store",
    "set-cookie": buildGoogleBindCookie(browserBind, ctx.publicBase.startsWith("https://"), 600)
  });
  res.end();
  return true;
}

export async function handleGoogleCallback(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: GoogleOAuthHandlerContext
): Promise<boolean> {
  if (!ctx.googleAuth) {
    json(res, 404, { error: "google_auth_disabled" });
    return true;
  }

  const secureCookie = ctx.publicBase.startsWith("https://");
  const clearCookie = buildGoogleBindCookie("", secureCookie, 0);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const errorParam = url.searchParams.get("error") || "";
  const cookieBindRes = parseStrictSingleCookie(req, "nomsod_gauth");
  const cookieBind = cookieBindRes.ok ? cookieBindRes.value || "" : "";

  const stateRecord = ctx.store.consumeGoogleAuthState(state);
  if (!cookieBindRes.ok || !stateRecord || !cookieBind || !safeSecretEqual(cookieBind, stateRecord.browserBind)) {
    console.warn("[oauth] google_callback rejected: invalid_state_or_cookie", {
      hasState: Boolean(state),
      stateValid: Boolean(stateRecord),
      hasCookie: Boolean(cookieBind)
    });
    sendConsentHtmlError(
      res,
      403,
      "<h3>Google sign-in session expired or invalid. Please restart authorization from your AI client.</h3>",
      { "set-cookie": clearCookie }
    );
    return true;
  }

  const preClient = await ctx.store.getClient(stateRecord.clientId);
  const canRetryForm = isClientRedirectAllowed(preClient, stateRecord.clientId, stateRecord.redirectUri);
  const renderRetryOrHtml = (statusCode: number, message: string) => {
    if (canRetryForm) {
      const { csrfToken: freshCsrf, setCookie: freshCsrfCookie } = ctx.issueBoundCsrf({
        clientId: stateRecord.clientId,
        redirectUri: stateRecord.redirectUri,
        state: stateRecord.state,
        codeChallenge: stateRecord.codeChallenge,
        scope: stateRecord.scope,
        resource: stateRecord.resource
      });
      ctx.renderConsentPage(res, statusCode, {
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
    sendConsentHtmlError(res, statusCode, `<h3>${htmlEscape(message)}</h3>`, { "set-cookie": clearCookie });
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
  if (ctx.isIpRateLimited(clientIp)) {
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
    const tokenParams = new URLSearchParams({
      code,
      client_id: ctx.googleAuth.clientId,
      client_secret: ctx.googleAuth.clientSecret,
      redirect_uri: `${ctx.publicBase}/oauth/google/callback`,
      grant_type: "authorization_code"
    });
    if (stateRecord.googleCodeVerifier) {
      tokenParams.set("code_verifier", stateRecord.googleCodeVerifier);
    }
    const tokenResp = await ctx.fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tokenParams.toString(),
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

  const claimResult = validateGoogleIdTokenClaims(
    idToken,
    ctx.googleAuth.clientId,
    stateRecord.oidcNonce,
    ctx.googleAuth.allowedEmails
  );
  if (!claimResult.ok) {
    ctx.recordAuthFailure(clientIp);
    console.warn("[oauth] google_callback rejected: unauthorized_email_or_claims", {
      clientId: stateRecord.clientId,
      reason: claimResult.reason
    });
    if (!ctx.isIpRateLimited(clientIp)) {
      renderRetryOrHtml(
        403,
        "This Google account is not authorized. Please sign in with your owner email or use Owner key."
      );
      return true;
    }
    sendConsentHtmlError(res, 403, "<h3>Authorization denied.</h3>", { "set-cookie": clearCookie });
    return true;
  }

  ctx.clearAuthFailures(clientIp);
  if (stateRecord.flow === "dashboard") {
    const key = ctx.dashboardSigningKey();
    if (!key) {
      json(res, 503, { error: "dashboard_signing_key_unavailable" });
      return true;
    }
    const dashToken = signClusterToken("ndsh1", { email: claimResult.email }, key, 12 * 3600);
    const dashCookie = ctx.buildDashboardCookie(dashToken, 12 * 3600);
    const rawNext = typeof stateRecord.state === "string" ? stateRecord.state : "";
    const redirectLocation =
      rawNext.startsWith("/") &&
      !rawNext.startsWith("//") &&
      !rawNext.includes("\\") &&
      !/[\u0000-\u001f\u007f]/.test(rawNext) &&
      /^\/(?:main|dashboard|mini(?:\/.*)?|workers(?:\/.*)?)(?:\?.*)?$/.test(rawNext) &&
      rawNext.length <= 512
        ? rawNext
        : "/";
    res.writeHead(302, {
      location: redirectLocation,
      "cache-control": "no-store",
      "set-cookie": [clearCookie, dashCookie]
    });
    res.end();
    return true;
  }

  await ctx.issueCodeAndRedirect(res, {
    clientId: stateRecord.clientId,
    redirectUri: stateRecord.redirectUri,
    state: stateRecord.state,
    codeChallenge: stateRecord.codeChallenge,
    scope: stateRecord.scope,
    resource: stateRecord.resource,
    email: claimResult.email,
    extraHeaders: { "set-cookie": clearCookie }
  });
  return true;
}

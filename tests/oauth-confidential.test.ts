import { describe, expect, it } from "vitest";
import http from "node:http";
import { URL } from "node:url";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { OAuthService, resolveGoogleAuthConfig } from "../src/gateway/oauth.js";
import { DEFAULT_ACCESS_TOKEN_TTL_SECONDS, OAuthStore, resolveAccessTokenTtlSeconds } from "../src/gateway/oauth-store.js";

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = "";

  writeHead(statusCode: number, headers: Record<string, string> = {}) {
    this.statusCode = statusCode;
    Object.assign(this.headers, headers);
    return this;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit("finish");
    return this;
  }
}

function createMockReq(options: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = Readable.from(options.body ? [Buffer.from(options.body)] : []);
  const req = stream as any;
  req.method = options.method || "GET";
  req.url = options.url;
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (
    req.method === "POST" &&
    !("origin" in headers) &&
    !("referer" in headers) &&
    !("sec-fetch-site" in headers)
  ) {
    headers.origin = "https://mcp.nomsod.net";
  }
  req.headers = headers;
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

function extractCsrfCookie(headers: Record<string, string | string[]>): string {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const item of list) {
    const pair = String(item).split(";")[0]?.trim();
    if (pair && pair.startsWith("nomsod_csrf=")) {
      return pair;
    }
  }
  return "";
}

async function fetchCsrfToken(
  service: OAuthService,
  publicBase: string,
  clientId: string,
  redirectUri: string,
  state = "state-123"
): Promise<{ csrfToken: string; cookie: string; headers: Record<string, string> }> {
  const getReq = createMockReq({
    method: "GET",
    url: `/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(
      redirectUri
    )}&state=${encodeURIComponent(state)}&scope=mcp`
  });
  const getRes = new MockResponse();
  await service.handle(getReq, getRes as any, new URL(getReq.url!, publicBase));
  expect(getRes.statusCode).toBe(200);
  const match = getRes.body.match(/name="csrf_token" value="([^"]+)"/);
  expect(match?.[1]).toBeTruthy();
  const cookie = extractCsrfCookie(getRes.headers);
  expect(cookie).toContain("nomsod_csrf=");
  return { csrfToken: match![1], cookie, headers: getRes.headers };
}

describe("OAuth 2.0 Confidential Client (Gemini Enterprise)", () => {
  const publicBase = "https://mcp.nomsod.net";
  const ownerKey = "test-owner-key-12345";

  it("provides durable default Nomsod MCP OAuth credentials", async () => {
    const store = new OAuthStore(undefined, "test-cluster-key");
    await store.load();

    const creds = store.getOAuthClientCredentials();
    expect(creds.clientId).toBe("nomsod-mcp");
    expect(creds.clientSecret).toMatch(/^ngs_/);
    expect(store.getGeminiCredentials()).toEqual(creds);

    const client = await store.getClient("nomsod-mcp");
    expect(client).toBeDefined();
    expect(client?.clientId).toBe("nomsod-mcp");
    expect(client?.clientSecret).toBe(creds.clientSecret);
    expect(client?.clientName).toBe("Nomsod MCP");
  });

  it("allows authorization without PKCE to trusted redirects and disables password autofill", async () => {
    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();

    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/my-gemini-app";
    const req = createMockReq({
      method: "GET",
      url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=${encodeURIComponent(
        redirectUri
      )}&state=xyz123&scope=mcp`
    });
    const res = new MockResponse();

    const handled = await service.handle(req, res as any, new URL(req.url!, publicBase));
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Authorize Nomsod MCP");
    expect(res.body).toContain('autocomplete="off"');
  });

  it("rejects unauthorized redirect URIs for nomsod-mcp", async () => {
    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();

    const req = createMockReq({
      method: "GET",
      url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=https://attacker.example.com/callback&state=xyz123&scope=mcp`
    });
    const res = new MockResponse();

    const handled = await service.handle(req, res as any, new URL(req.url!, publicBase));
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("Unknown client or redirect URI");
  });

  it("completes full code exchange with client_secret in request body", async () => {
    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();
    const creds = service.getGeminiCredentials();

    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-app";

    // 1. GET consent form to obtain CSRF token, then POST /oauth/authorize (owner approves)
    const { csrfToken, cookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri);
    const authBody = new URLSearchParams({
      csrf_token: csrfToken,
      owner_key: ownerKey,
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      state: "state-123",
      scope: "mcp"
    }).toString();

    const authReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: authBody
    });
    const authRes = new MockResponse();
    await service.handle(authReq, authRes as any, new URL(authReq.url!, publicBase));

    expect(authRes.statusCode).toBe(302);
    const location = new URL(authRes.headers["location"]);
    const code = location.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect(location.searchParams.get("state")).toBe("state-123");

    // 2. POST /oauth/token with wrong client_secret -> 401
    const badTokenReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: creds.clientId,
        client_secret: "wrong-secret",
        redirect_uri: redirectUri
      }).toString()
    });
    const badTokenRes = new MockResponse();
    await service.handle(badTokenReq, badTokenRes as any, new URL(badTokenReq.url!, publicBase));
    expect(badTokenRes.statusCode).toBe(401);

    // 3. POST /oauth/token with correct client_secret -> 200 with tokens
    const goodTokenReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: redirectUri
      }).toString()
    });
    const goodTokenRes = new MockResponse();
    await service.handle(goodTokenReq, goodTokenRes as any, new URL(goodTokenReq.url!, publicBase));

    expect(goodTokenRes.statusCode).toBe(200);
    const tokenData = JSON.parse(goodTokenRes.body);
    expect(tokenData.token_type).toBe("Bearer");
    expect(tokenData.access_token).toBeTruthy();
    expect(tokenData.refresh_token).toBeTruthy();

    // 4. Verify access token authorizes protected requests
    const verifyReq = createMockReq({
      url: "/mcp",
      headers: { authorization: `Bearer ${tokenData.access_token}` }
    });
    const isAuth = await service.isAuthorized(verifyReq);
    expect(isAuth).toBe(true);

    // 5. Rotate refresh token with client_secret
    const refreshReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenData.refresh_token,
        client_id: creds.clientId,
        client_secret: creds.clientSecret
      }).toString()
    });
    const refreshRes = new MockResponse();
    await service.handle(refreshReq, refreshRes as any, new URL(refreshReq.url!, publicBase));
    expect(refreshRes.statusCode).toBe(200);
    const refreshed = JSON.parse(refreshRes.body);
    expect(refreshed.access_token).toBeTruthy();
  });

  it("supports Basic HTTP authentication for client credentials", async () => {
    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();
    const creds = service.getGeminiCredentials();

    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-app";

    // Issue auth code
    const { csrfToken, cookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri, "");
    const authBody = new URLSearchParams({
      csrf_token: csrfToken,
      owner_key: ownerKey,
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      scope: "mcp"
    }).toString();
    const authReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: authBody
    });
    const authRes = new MockResponse();
    await service.handle(authReq, authRes as any, new URL(authReq.url!, publicBase));
    const location = new URL(authRes.headers["location"]);
    const code = location.searchParams.get("code")!;

    // POST /oauth/token using Authorization: Basic
    const basicAuth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
    const tokenReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: {
        authorization: `Basic ${basicAuth}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri
      }).toString()
    });
    const tokenRes = new MockResponse();
    await service.handle(tokenReq, tokenRes as any, new URL(tokenReq.url!, publicBase));

    expect(tokenRes.statusCode).toBe(200);
    const tokenData = JSON.parse(tokenRes.body);
    expect(tokenData.access_token).toBeTruthy();
  });

  it("serves RFC 9728 protected-resource metadata on /mcp suffix too", async () => {
    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();

    const req = createMockReq({ url: "/.well-known/oauth-protected-resource/mcp" });
    const res = new MockResponse();
    const handled = await service.handle(req, res as any, new URL(req.url!, publicBase));
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).resource).toBe(`${publicBase}/mcp`);
  });

  it("enforces CSRF, CSP frame-ancestors, Deny redirect, failed-login rate limit, and single-use nac2 codes", async () => {
    const store = new OAuthStore(undefined, "test-cluster-key-replay");
    const service = new OAuthService(publicBase, ownerKey, store);
    await service.initialize();
    const creds = service.getGeminiCredentials();
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-app";

    // Missing CSRF -> 403
    const noCsrfReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        scope: "mcp"
      }).toString()
    });
    const noCsrfRes = new MockResponse();
    await service.handle(noCsrfReq, noCsrfRes as any, new URL(noCsrfReq.url!, publicBase));
    expect(noCsrfRes.statusCode).toBe(403);

    // GET consent carries CSP + X-Frame-Options
    const { csrfToken: denyCsrf, cookie: denyCookie, headers } = await fetchCsrfToken(
      service,
      publicBase,
      creds.clientId,
      redirectUri,
      "st-deny"
    );
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(headers["content-security-policy"]).toContain("form-action 'self' https:");
    expect(headers["content-security-policy"]).not.toContain("form-action 'self';");
    expect(headers["x-frame-options"]).toBe("DENY");

    // Deny redirects with access_denied
    const denyReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: denyCookie },
      body: new URLSearchParams({
        csrf_token: denyCsrf,
        decision: "deny",
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-deny",
        scope: "mcp"
      }).toString()
    });
    const denyRes = new MockResponse();
    await service.handle(denyReq, denyRes as any, new URL(denyReq.url!, publicBase));
    expect(denyRes.statusCode).toBe(302);
    expect(denyRes.headers["location"]).toContain("error=access_denied");

    // 6 failed owner keys -> 7th returns 429
    for (let i = 0; i < 6; i++) {
      const { csrfToken, cookie: badCookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri, "");
      const badReq = createMockReq({
        method: "POST",
        url: "/oauth/authorize",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "203.0.113.9",
          cookie: badCookie
        },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          owner_key: "wrong-key",
          client_id: creds.clientId,
          redirect_uri: redirectUri,
          scope: "mcp"
        }).toString()
      });
      const badRes = new MockResponse();
      await service.handle(badReq, badRes as any, new URL(badReq.url!, publicBase));
      expect(badRes.statusCode).toBe(401);
    }
    const { csrfToken: blockedCsrf, cookie: blockedCookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri, "");
    const blockedReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "203.0.113.9",
        cookie: blockedCookie
      },
      body: new URLSearchParams({
        csrf_token: blockedCsrf,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        scope: "mcp"
      }).toString()
    });
    const blockedRes = new MockResponse();
    await service.handle(blockedReq, blockedRes as any, new URL(blockedReq.url!, publicBase));
    expect(blockedRes.statusCode).toBe(429);

    // Different IP can approve and nac2 code is strictly single-use
    const { csrfToken: okCsrf, cookie: okCookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri, "");
    const okReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.2",
        cookie: okCookie
      },
      body: new URLSearchParams({
        csrf_token: okCsrf,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        scope: "mcp"
      }).toString()
    });
    const okRes = new MockResponse();
    await service.handle(okReq, okRes as any, new URL(okReq.url!, publicBase));
    expect(okRes.statusCode).toBe(302);
    const code = new URL(okRes.headers["location"]).searchParams.get("code")!;
    expect(code.startsWith("nac2.")).toBe(true);

    const first = await store.consumeAuthorizationCode(code);
    const second = await store.consumeAuthorizationCode(code);
    expect(first).toBeDefined();
    expect(second).toBeUndefined();
  });

  it("derives identical Gemini client_secret across cluster nodes and defaults access_token TTL to 7 days", async () => {
    const sharedKey = "shared-cluster-key-for-failover";
    const nodeA = new OAuthStore(undefined, sharedKey, "/tmp/node-a");
    const nodeB = new OAuthStore(undefined, sharedKey, "/tmp/node-b");

    const credsA = nodeA.getGeminiCredentials();
    const credsB = nodeB.getGeminiCredentials();
    expect(credsA.clientSecret).toMatch(/^ngs_/);
    expect(credsA.clientSecret).toBe(credsB.clientSecret);

    const issued = await nodeA.issueTokens(credsA.clientId, "mcp", `${publicBase}/mcp`);
    expect(issued.expiresIn).toBe(DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
    expect(issued.expiresIn).toBe(7 * 24 * 3600);

    // Node B accepts access token and rotates refresh token seamlessly during failover
    const verifiedOnB = await nodeB.verifyAccessToken(issued.accessToken, `${publicBase}/mcp`);
    expect(verifiedOnB?.clientId).toBe(credsA.clientId);

    const rotatedOnB = await nodeB.rotateRefreshToken(issued.refreshToken, credsB.clientId, `${publicBase}/mcp`);
    expect(rotatedOnB?.accessToken).toBeTruthy();
    expect(rotatedOnB?.expiresIn).toBe(DEFAULT_ACCESS_TOKEN_TTL_SECONDS);

    expect(resolveAccessTokenTtlSeconds({ NOMSOD_OAUTH_ACCESS_TOKEN_TTL_SECONDS: "86400" })).toBe(86400);
    expect(resolveAccessTokenTtlSeconds({ NOMSOD_OAUTH_ACCESS_TOKEN_TTL_SECONDS: "60" })).toBe(300);
  });

  it("places Approve button before Deny in DOM, trims owner_key, and renders retryable 401/403 forms with fresh CSRF tokens", async () => {
    const store = new OAuthStore(undefined, "test-cluster-key-retry");
    const service = new OAuthService(publicBase, ownerKey, store);
    await service.initialize();
    const creds = service.getGeminiCredentials();
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-app";

    // 1. GET consent form places approve before deny so Enter submits approve
    const getReq = createMockReq({
      method: "GET",
      url: `/oauth/authorize?client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent(
        redirectUri
      )}&state=st-enter&scope=mcp`
    });
    const getRes = new MockResponse();
    await service.handle(getReq, getRes as any, new URL(getReq.url!, publicBase));
    expect(getRes.statusCode).toBe(200);
    const approveIdx = getRes.body.indexOf('value="approve"');
    const denyIdx = getRes.body.indexOf('value="deny"');
    expect(approveIdx).toBeGreaterThan(-1);
    expect(denyIdx).toBeGreaterThan(approveIdx);
    const firstCsrf = getRes.body.match(/name="csrf_token" value="([^"]+)"/)?.[1];
    const firstCookie = extractCsrfCookie(getRes.headers);
    expect(firstCsrf).toBeTruthy();
    expect(firstCookie).toContain("nomsod_csrf=");

    // 2. Wrong owner_key returns 401 with a fresh retryable csrf_token; retrying with valid owner_key succeeds
    const wrongKeyReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.44",
        cookie: firstCookie
      },
      body: new URLSearchParams({
        csrf_token: firstCsrf!,
        owner_key: "wrong-key",
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-enter",
        scope: "mcp"
      }).toString()
    });
    const wrongKeyRes = new MockResponse();
    await service.handle(wrongKeyReq, wrongKeyRes as any, new URL(wrongKeyReq.url!, publicBase));
    expect(wrongKeyRes.statusCode).toBe(401);
    expect(wrongKeyRes.headers["location"]).toBeUndefined();
    const retryCsrfAfter401 = wrongKeyRes.body.match(/name="csrf_token" value="([^"]+)"/)?.[1];
    expect(retryCsrfAfter401).toBeTruthy();
    expect(retryCsrfAfter401).not.toBe(firstCsrf);

    // 3. Re-submitting already-consumed firstCsrf returns 403 with fresh csrf_token (and no redirect)
    const staleCsrfReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.44",
        cookie: firstCookie
      },
      body: new URLSearchParams({
        csrf_token: firstCsrf!,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-enter",
        scope: "mcp"
      }).toString()
    });
    const staleCsrfRes = new MockResponse();
    await service.handle(staleCsrfReq, staleCsrfRes as any, new URL(staleCsrfReq.url!, publicBase));
    expect(staleCsrfRes.statusCode).toBe(403);
    expect(staleCsrfRes.headers["location"]).toBeUndefined();
    const retryCsrfAfter403 = staleCsrfRes.body.match(/name="csrf_token" value="([^"]+)"/)?.[1];
    const retryCookieAfter403 = extractCsrfCookie(staleCsrfRes.headers);
    expect(retryCsrfAfter403).toBeTruthy();
    expect(retryCsrfAfter403).not.toBe(firstCsrf);

    // 4. Retrying with retryCsrfAfter403 and whitespace-padded owner_key succeeds with 302 + auth code
    const trimmedOkReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": "198.51.100.44",
        cookie: retryCookieAfter403
      },
      body: new URLSearchParams({
        csrf_token: retryCsrfAfter403!,
        owner_key: `  ${ownerKey}\r\n`,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-enter",
        scope: "mcp"
      }).toString()
    });
    const trimmedOkRes = new MockResponse();
    await service.handle(trimmedOkReq, trimmedOkRes as any, new URL(trimmedOkReq.url!, publicBase));
    expect(trimmedOkRes.statusCode).toBe(302);
    const okLocation = new URL(trimmedOkRes.headers["location"]);
    expect(okLocation.searchParams.get("code")).toMatch(/^nac2\./);
    expect(okLocation.searchParams.get("state")).toBe("st-enter");

    // 5. Invalid client_id with bad CSRF returns 403 dead-end without embedding a csrf_token
    const invalidClientReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf_token: "bad-token",
        owner_key: ownerKey,
        client_id: "unknown-client",
        redirect_uri: "https://attacker.example.com/cb",
        scope: "mcp"
      }).toString()
    });
    const invalidClientRes = new MockResponse();
    await service.handle(invalidClientReq, invalidClientRes as any, new URL(invalidClientReq.url!, publicBase));
    expect(invalidClientRes.statusCode).toBe(403);
    expect(invalidClientRes.body).not.toContain('name="csrf_token"');
  });

  it("supports legacy gemini-enterprise alias using the same cluster-derived clientSecret", async () => {
    const store = new OAuthStore(undefined, "test-cluster-key-legacy");
    const service = new OAuthService(publicBase, ownerKey, store);
    await service.initialize();
    const creds = service.getOAuthClientCredentials();
    expect(creds.clientId).toBe("nomsod-mcp");

    const legacyClient = await store.getClient("gemini-enterprise");
    expect(legacyClient?.clientId).toBe("gemini-enterprise");
    expect(legacyClient?.clientSecret).toBe(creds.clientSecret);

    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/legacy-app";
    const { csrfToken, cookie: legacyCookie } = await fetchCsrfToken(service, publicBase, "gemini-enterprise", redirectUri, "st-legacy");
    const authReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: legacyCookie },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        owner_key: ownerKey,
        client_id: "gemini-enterprise",
        redirect_uri: redirectUri,
        state: "st-legacy",
        scope: "mcp"
      }).toString()
    });
    const authRes = new MockResponse();
    await service.handle(authReq, authRes as any, new URL(authReq.url!, publicBase));
    expect(authRes.statusCode).toBe(302);
    const code = new URL(authRes.headers["location"]).searchParams.get("code")!;

    const tokenReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: "gemini-enterprise",
        client_secret: creds.clientSecret,
        redirect_uri: redirectUri
      }).toString()
    });
    const tokenRes = new MockResponse();
    await service.handle(tokenReq, tokenRes as any, new URL(tokenReq.url!, publicBase));
    expect(tokenRes.statusCode).toBe(200);
    const tokens = JSON.parse(tokenRes.body);
    expect(tokens.access_token).toBeTruthy();

    const refreshReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: "gemini-enterprise",
        client_secret: creds.clientSecret
      }).toString()
    });
    const refreshRes = new MockResponse();
    await service.handle(refreshReq, refreshRes as any, new URL(refreshReq.url!, publicBase));
    expect(refreshRes.statusCode).toBe(200);
    expect(JSON.parse(refreshRes.body).access_token).toBeTruthy();
  });

  it("allows trusted AI client redirects (Google, Claude, ChatGPT, loopback) and rejects unknown domains", async () => {
    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();

    for (const redirectUri of [
      "https://oauth-redirect.googleusercontent.com/r/gemini",
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "http://127.0.0.1:4321/callback"
    ]) {
      const req = createMockReq({
        method: "GET",
        url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=${encodeURIComponent(redirectUri)}&state=s1&scope=mcp`
      });
      const res = new MockResponse();
      await service.handle(req, res as any, new URL(req.url!, publicBase));
      expect(res.statusCode).toBe(200);
    }

    const badReq = createMockReq({
      method: "GET",
      url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=${encodeURIComponent("https://attacker.example.com/callback")}&state=s1&scope=mcp`
    });
    const badRes = new MockResponse();
    await service.handle(badReq, badRes as any, new URL(badReq.url!, publicBase));
    expect(badRes.statusCode).toBe(400);
  });

  it("reports distinct CsrfConsumeResult failure reasons", () => {
    const store = new OAuthStore(undefined, "test-cluster-key-reasons");
    const redirectA = "https://claude.ai/api/mcp/auth_callback";
    const redirectB = "https://chatgpt.com/connector_platform_oauth_redirect";

    expect(store.consumeCsrfTokenDetailed("", "nomsod-mcp", redirectA)).toEqual({ ok: false, reason: "empty" });

    const tok = store.issueCsrfToken("nomsod-mcp", redirectA);
    expect(store.consumeCsrfTokenDetailed(tok, "other-client", redirectA)).toEqual({
      ok: false,
      reason: "client_mismatch"
    });
    expect(store.consumeCsrfTokenDetailed(tok, "nomsod-mcp", redirectB)).toEqual({
      ok: false,
      reason: "redirect_mismatch"
    });
    expect(store.consumeCsrfTokenDetailed(tok, "nomsod-mcp", redirectA)).toEqual({ ok: true });
    expect(store.consumeCsrfTokenDetailed(tok, "nomsod-mcp", redirectA)).toEqual({
      ok: false,
      reason: "already_used"
    });
  });
});

function encodeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesig`;
}

describe("OAuth Google Email Sign-In", () => {
  const publicBase = "https://mcp.nomsod.net";
  const ownerKey = "test-owner-key-12345";
  const googleAuth = {
    clientId: "google-client-123.apps.googleusercontent.com",
    clientSecret: "google-secret-xyz",
    allowedEmails: ["owner@example.com"]
  };

  it("stays disabled by default and requires all 3 env vars", async () => {
    expect(resolveGoogleAuthConfig({})).toBeUndefined();
    expect(
      resolveGoogleAuthConfig({
        NOMSOD_GOOGLE_AUTH_CLIENT_ID: "cid",
        NOMSOD_GOOGLE_AUTH_CLIENT_SECRET: "csec"
      })
    ).toBeUndefined();
    expect(
      resolveGoogleAuthConfig({
        NOMSOD_GOOGLE_AUTH_CLIENT_ID: " cid ",
        NOMSOD_GOOGLE_AUTH_CLIENT_SECRET: " csec ",
        NOMSOD_OWNER_EMAILS: " Owner@Example.com, second@example.com, owner@example.com "
      })
    ).toEqual({
      clientId: "cid",
      clientSecret: "csec",
      allowedEmails: ["owner@example.com", "second@example.com"]
    });

    const service = new OAuthService(publicBase, ownerKey);
    await service.initialize();
    expect(service.isGoogleAuthEnabled()).toBe(false);

    const { body: consentHtml } = await (async () => {
      const req = createMockReq({
        method: "GET",
        url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=${encodeURIComponent(
          "https://oauth-redirect.googleusercontent.com/r/app"
        )}&state=s0&scope=mcp`
      });
      const res = new MockResponse();
      await service.handle(req, res as any, new URL(req.url!, publicBase));
      return res;
    })();
    expect(consentHtml).not.toContain("/oauth/google/start");

    const startReq = createMockReq({ method: "POST", url: "/oauth/google/start", body: "" });
    const startRes = new MockResponse();
    await service.handle(startReq, startRes as any, new URL(startReq.url!, publicBase));
    expect(startRes.statusCode).toBe(404);

    const cbReq = createMockReq({ method: "GET", url: "/oauth/google/callback?code=abc&state=xyz" });
    const cbRes = new MockResponse();
    await service.handle(cbReq, cbRes as any, new URL(cbReq.url!, publicBase));
    expect(cbRes.statusCode).toBe(404);
  });

  it("completes cross-node Google sign-in flow and exchanges code for /mcp access token", async () => {
    const sharedKey = "shared-cluster-key-google-oidc";
    const storeA = new OAuthStore(undefined, sharedKey, "/tmp/node-a");
    const storeB = new OAuthStore(undefined, sharedKey, "/tmp/node-b");

    let exchangedBody = "";
    const mockFetch = (async (_url: unknown, init?: RequestInit) => {
      exchangedBody = String(init?.body || "");
      const stateParam = new URLSearchParams(exchangedBody).get("code");
      expect(stateParam).toBe("google-auth-code-1");
      const lastUrl = lastGoogleAuthUrl!;
      const nonce = lastUrl.searchParams.get("nonce")!;
      const idToken = encodeFakeJwt({
        iss: "https://accounts.google.com",
        aud: googleAuth.clientId,
        exp: Math.floor(Date.now() / 1000) + 3600,
        nonce,
        email: "Owner@Example.com",
        email_verified: true
      });
      return new Response(JSON.stringify({ id_token: idToken }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const nodeA = new OAuthService(publicBase, ownerKey, storeA, { googleAuth, fetchImpl: mockFetch });
    const nodeB = new OAuthService(publicBase, ownerKey, storeB, { googleAuth, fetchImpl: mockFetch });
    await nodeA.initialize();
    await nodeB.initialize();
    const creds = nodeA.getOAuthClientCredentials();
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-app";

    // 1. GET /oauth/authorize on Node A shows Continue with Google + Owner key fallback
    const getReq = createMockReq({
      method: "GET",
      url: `/oauth/authorize?client_id=${creds.clientId}&redirect_uri=${encodeURIComponent(
        redirectUri
      )}&state=app-state-1&scope=mcp`
    });
    const getRes = new MockResponse();
    await nodeA.handle(getReq, getRes as any, new URL(getReq.url!, publicBase));
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toContain("Continue with Google");
    expect(getRes.body).toContain("Or use Owner key / Deny");
    const csrfToken = getRes.body.match(/name="csrf_token" value="([^"]+)"/)![1];
    const csrfCookie = extractCsrfCookie(getRes.headers);

    // 2. POST /oauth/google/start on Node A sets HttpOnly cookie and redirects to Google OIDC
    const startReq = createMockReq({
      method: "POST",
      url: "/oauth/google/start",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: csrfCookie },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "app-state-1",
        scope: "mcp"
      }).toString()
    });
    const startRes = new MockResponse();
    await nodeA.handle(startReq, startRes as any, new URL(startReq.url!, publicBase));
    expect(startRes.statusCode).toBe(302);
    const setCookie = String(startRes.headers["set-cookie"] || "");
    expect(setCookie).toContain("nomsod_gauth=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");
    const cookiePair = setCookie.split(";")[0];

    const lastGoogleAuthUrl = new URL(startRes.headers["location"]);
    expect(lastGoogleAuthUrl.origin).toBe("https://accounts.google.com");
    expect(lastGoogleAuthUrl.searchParams.get("scope")).toBe("openid email");
    expect(lastGoogleAuthUrl.searchParams.get("prompt")).toBe("select_account");
    expect(lastGoogleAuthUrl.searchParams.get("login_hint")).toBe("owner@example.com");
    const googleState = lastGoogleAuthUrl.searchParams.get("state")!;
    expect(googleState.startsWith("ngo1.")).toBe(true);

    // 3. GET /oauth/google/callback on Node B validates state+cookie, verifies id_token, issues nac2 code
    const cbReq = createMockReq({
      method: "GET",
      url: `/oauth/google/callback?code=google-auth-code-1&state=${encodeURIComponent(googleState)}`,
      headers: { cookie: cookiePair }
    });
    const cbRes = new MockResponse();
    await nodeB.handle(cbReq, cbRes as any, new URL(cbReq.url!, publicBase));
    expect(cbRes.statusCode).toBe(302);
    expect(String(cbRes.headers["set-cookie"] || "")).toContain("Max-Age=0");
    const cbLocation = new URL(cbRes.headers["location"]);
    expect(cbLocation.searchParams.get("state")).toBe("app-state-1");
    const authCode = cbLocation.searchParams.get("code")!;
    expect(authCode.startsWith("nac2.")).toBe(true);

    // 4. Exchange nac2 code for access_token on Node A and authorize /mcp
    const tokenReq = createMockReq({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: redirectUri
      }).toString()
    });
    const tokenRes = new MockResponse();
    await nodeA.handle(tokenReq, tokenRes as any, new URL(tokenReq.url!, publicBase));
    expect(tokenRes.statusCode).toBe(200);
    const { access_token } = JSON.parse(tokenRes.body);
    expect(
      await nodeB.isAuthorized(
        createMockReq({ url: "/mcp", headers: { authorization: `Bearer ${access_token}` } })
      )
    ).toBe(true);

    // 5. Replaying same ngo1 state is rejected with 403
    const replayReq = createMockReq({
      method: "GET",
      url: `/oauth/google/callback?code=google-auth-code-1&state=${encodeURIComponent(googleState)}`,
      headers: { cookie: cookiePair }
    });
    const replayRes = new MockResponse();
    await nodeB.handle(replayReq, replayRes as any, new URL(replayReq.url!, publicBase));
    expect(replayRes.statusCode).toBe(403);
  });

  it("rejects Login-CSRF, unauthorized email, unverified email, bad claims, provider cancel, and keeps Owner key fallback working", async () => {
    const store = new OAuthStore(undefined, "shared-cluster-key-rejections");
    let nextIdTokenClaims: Record<string, unknown> = {};
    const mockFetch = (async () => {
      return new Response(JSON.stringify({ id_token: encodeFakeJwt(nextIdTokenClaims) }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const service = new OAuthService(publicBase, ownerKey, store, { googleAuth, fetchImpl: mockFetch });
    await service.initialize();
    const creds = service.getOAuthClientCredentials();
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";

    async function startGoogleFlow() {
      const { csrfToken, cookie: csrfCookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri, "s-sec");
      const startReq = createMockReq({
        method: "POST",
        url: "/oauth/google/start",
        headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.88", cookie: csrfCookie },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          client_id: creds.clientId,
          redirect_uri: redirectUri,
          state: "s-sec",
          scope: "mcp"
        }).toString()
      });
      const startRes = new MockResponse();
      await service.handle(startReq, startRes as any, new URL(startReq.url!, publicBase));
      const loc = new URL(startRes.headers["location"]);
      const cookiePair = String(startRes.headers["set-cookie"]).split(";")[0];
      return {
        state: loc.searchParams.get("state")!,
        nonce: loc.searchParams.get("nonce")!,
        cookiePair
      };
    }

    // 1. Missing/mismatched cookie (Login-CSRF) -> 403
    const f1 = await startGoogleFlow();
    const noCookieRes = new MockResponse();
    await service.handle(
      createMockReq({ method: "GET", url: `/oauth/google/callback?code=c1&state=${encodeURIComponent(f1.state)}` }),
      noCookieRes as any,
      new URL(`/oauth/google/callback?code=c1&state=${encodeURIComponent(f1.state)}`, publicBase)
    );
    expect(noCookieRes.statusCode).toBe(403);

    // 2. Google error=access_denied -> 401 retryable form
    const f2 = await startGoogleFlow();
    const cancelUrl = `/oauth/google/callback?error=access_denied&state=${encodeURIComponent(f2.state)}`;
    const cancelRes = new MockResponse();
    await service.handle(
      createMockReq({ method: "GET", url: cancelUrl, headers: { cookie: f2.cookiePair } }),
      cancelRes as any,
      new URL(cancelUrl, publicBase)
    );
    expect(cancelRes.statusCode).toBe(401);
    expect(cancelRes.body).toMatch(/name="csrf_token" value="ncs1\./);

    // 3. Reject unauthorized email, unverified email, wrong aud, wrong iss, wrong nonce, expired token
    const badClaimsList: Array<Record<string, unknown>> = [
      { iss: "https://accounts.google.com", aud: googleAuth.clientId, exp: 9999999999, email: "other@example.com", email_verified: true },
      { iss: "https://accounts.google.com", aud: googleAuth.clientId, exp: 9999999999, email: "owner@example.com", email_verified: false },
      { iss: "https://accounts.google.com", aud: "wrong-client", exp: 9999999999, email: "owner@example.com", email_verified: true },
      { iss: "https://evil.example.com", aud: googleAuth.clientId, exp: 9999999999, email: "owner@example.com", email_verified: true },
      { iss: "https://accounts.google.com", aud: googleAuth.clientId, exp: 1, email: "owner@example.com", email_verified: true }
    ];
    for (const bad of badClaimsList) {
      const flow = await startGoogleFlow();
      nextIdTokenClaims = { ...bad, nonce: flow.nonce };
      const url = `/oauth/google/callback?code=c-bad&state=${encodeURIComponent(flow.state)}`;
      const res = new MockResponse();
      await service.handle(
        createMockReq({ method: "GET", url, headers: { cookie: flow.cookiePair, "cf-connecting-ip": "198.51.100.77" } }),
        res as any,
        new URL(url, publicBase)
      );
      expect(res.statusCode).toBe(403);
    }

    // Wrong nonce check
    const nonceFlow = await startGoogleFlow();
    nextIdTokenClaims = {
      iss: "https://accounts.google.com",
      aud: googleAuth.clientId,
      exp: Math.floor(Date.now() / 1000) + 600,
      nonce: "wrong-nonce",
      email: "owner@example.com",
      email_verified: true
    };
    const nonceUrl = `/oauth/google/callback?code=c-nonce&state=${encodeURIComponent(nonceFlow.state)}`;
    const nonceRes = new MockResponse();
    await service.handle(
      createMockReq({ method: "GET", url: nonceUrl, headers: { cookie: nonceFlow.cookiePair, "cf-connecting-ip": "198.51.100.78" } }),
      nonceRes as any,
      new URL(nonceUrl, publicBase)
    );
    expect(nonceRes.statusCode).toBe(403);

    // 4. Owner key fallback still works when Google Auth is enabled
    const { csrfToken: fallbackCsrf, cookie: fallbackCookie } = await fetchCsrfToken(service, publicBase, creds.clientId, redirectUri, "s-fb");
    const fbReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.99", cookie: fallbackCookie },
      body: new URLSearchParams({
        csrf_token: fallbackCsrf,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "s-fb",
        scope: "mcp"
      }).toString()
    });
    const fbRes = new MockResponse();
    await service.handle(fbReq, fbRes as any, new URL(fbReq.url!, publicBase));
    expect(fbRes.statusCode).toBe(302);
    expect(new URL(fbRes.headers["location"]).searchParams.get("code")).toMatch(/^nac2\./);
  });
});

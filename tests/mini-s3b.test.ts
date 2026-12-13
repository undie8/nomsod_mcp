import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_CLIENT_SCRIPT } from "../src/dashboard-ui/client.js";
import { createMiniAdminHandler } from "../src/mini/admin-ui.js";
import {
  MINI_ADMIN_CLUSTER_BAR_SCRIPT,
  MINI_ADMIN_LAUNCHER_SCRIPT
} from "../src/mini/admin-ui-client.js";
import { JwksCache, type JwkKeyEntry } from "../src/mini/jwt-jwks.js";
import {
  ADMIN_BIND_COOKIE,
  ADMIN_SESSION_COOKIE,
  MINI_BIND_COOKIE,
  PORTAL_SESSION_COOKIE
} from "../src/mini/mini-oauth.js";
import { MiniServer } from "../src/mini/server.js";
import { createMiniPortalHandler } from "../src/mini/tenant-portal.js";
import { MINI_PORTAL_CLUSTER_BAR_SCRIPT } from "../src/mini/tenant-portal-client.js";
import { MiniBootConfigSchema } from "../src/shared/mini-contracts.js";

const MINI_ORIGIN = "https://mini.nomsod.net";
const ADMIN_ORIGIN = "https://admin-mini.nomsod.net";
const MINI_HOST = "mini.nomsod.net";
const ADMIN_HOST = "admin-mini.nomsod.net";
const GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
const GOOGLE_CLIENT_SECRET = "test-google-client-secret-value";
const CF_TEAM_DOMAIN = "nomsod-test.cloudflareaccess.com";
const CF_ACCESS_AUD = "cf-access-audience-tag-0123456789abcdef";
const ADMIN_EMAIL = "admin@example.com";
const ADMIN_SESSION_SECRET = "s".repeat(48);

const tempDirs: string[] = [];
const activeServers: MiniServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createRsaSigner(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exported = publicKey.export({ format: "jwk" }) as JwkKeyEntry;
  const jwk: JwkKeyEntry = { ...exported, kid, use: "sig", alg: "RS256" };
  const signJwt = (payload: Record<string, unknown>): string => {
    const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = cryptoSign("RSA-SHA256", Buffer.from(`${h}.${p}`, "ascii"), privateKey).toString("base64url");
    return `${h}.${p}.${sig}`;
  };
  return { jwk, signJwt };
}

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  buffer: Buffer;
  body: string;
  json: <T = Record<string, unknown>>() => T;
}

function rawRequest(params: {
  port: number;
  hostHeader: string;
  method?: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string | string[]> = {
      host: params.hostHeader,
      connection: "close",
      ...params.headers
    };
    if (params.body !== undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(params.body, "utf8"));
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        method: params.method ?? "GET",
        path: params.path,
        headers: reqHeaders,
        agent: false
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const body = buffer.toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            buffer,
            body,
            json: <T = Record<string, unknown>>() => JSON.parse(body) as T
          });
        });
      }
    );
    req.on("error", reject);
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
}

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim() ?? "";
    if (first.startsWith(`${name}=`)) return first;
  }
  throw new Error(`Missing cookie ${name} in ${JSON.stringify(list)}`);
}

function parseTarEntryNames(gz: Buffer): string[] {
  const raw = gunzipSync(gz);
  const names: string[] = [];
  let offset = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    if (name) names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

function extractJsonScript(html: string, id: string): { openTag: string; data: unknown } {
  const re = new RegExp(`(<script[^>]*id="${id}"[^>]*>)([\\s\\S]*?)<\\/script>`);
  const m = re.exec(html);
  if (!m) throw new Error(`Missing JSON script #${id}`);
  return { openTag: m[1]!, data: JSON.parse(m[2]!) as unknown };
}

function assertStrictMiniSecurity(res: RawHttpResult, expectScriptNonce: boolean): {
  styleNonce: string;
  scriptNonce: string | null;
} {
  expect(res.headers["cache-control"]).toBe("private, no-store");
  expect(res.headers["pragma"]).toBe("no-cache");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.headers["x-frame-options"]).toBe("DENY");
  const csp = String(res.headers["content-security-policy"] ?? "");
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("form-action 'self'");
  expect(csp).not.toContain("unsafe-inline");
  const styleMatch = /style-src 'nonce-([^']+)'/.exec(csp);
  expect(styleMatch).not.toBeNull();
  expect(res.body).not.toMatch(/<[a-z][^>]*\sstyle="/i);
  if (expectScriptNonce) {
    const scriptMatch = /script-src 'nonce-([^']+)'/.exec(csp);
    expect(scriptMatch).not.toBeNull();
    return { styleNonce: styleMatch![1]!, scriptNonce: scriptMatch![1]! };
  }
  expect(csp).toContain("script-src 'none'");
  return { styleNonce: styleMatch![1]!, scriptNonce: null };
}

async function createS3bHarness() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mini-s3b-"));
  tempDirs.push(dataDir);
  const googleSigner = createRsaSigner("google-k1");
  const cfSigner = createRsaSigner("cf-k1");
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  let nextGoogleClaims: Record<string, unknown> = {};

  const fetchImpl: typeof fetch = (async () => {
    const idToken = googleSigner.signJwt({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      exp: nowSec + 300,
      email_verified: true,
      ...nextGoogleClaims
    });
    return new Response(JSON.stringify({ id_token: idToken }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;

  const privateLookup = async () => [{ address: "127.0.0.1", family: 4 }];

  const server = await MiniServer.create({
    dataDir,
    bindHost: "127.0.0.1",
    port: 0,
    miniPublicUrl: MINI_ORIGIN,
    adminMiniPublicUrl: ADMIN_ORIGIN,
    googleClientId: GOOGLE_CLIENT_ID,
    googleClientSecret: GOOGLE_CLIENT_SECRET,
    googleJwks: JwksCache.fromStaticKeys([googleSigner.jwk]),
    cfTeamDomain: CF_TEAM_DOMAIN,
    cfAccessAud: CF_ACCESS_AUD,
    cfAccessJwks: JwksCache.fromStaticKeys([cfSigner.jwk]),
    adminEmails: [ADMIN_EMAIL],
    adminSessionSecret: ADMIN_SESSION_SECRET,
    minAgentVersion: "0.4.147",
    pingIntervalMs: 0,
    fetchImpl,
    now: () => nowMs,
    env: { NODE_ENV: "test" },
    onAdminRequest: createMiniAdminHandler({ now: () => nowMs, relayLookupHost: privateLookup }),
    onPortalRequest: createMiniPortalHandler({ now: () => nowMs, relayLookupHost: privateLookup })
  });
  activeServers.push(server);
  const { port } = await server.start();

  const cfJwt = cfSigner.signJwt({
    iss: `https://${CF_TEAM_DOMAIN}`,
    aud: [CF_ACCESS_AUD],
    email: ADMIN_EMAIL,
    exp: nowSec + 300
  });

  async function loginAdmin(): Promise<string> {
    const start = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/admin/login",
      headers: { "cf-access-jwt-assertion": cfJwt }
    });
    expect(start.status).toBe(302);
    const loc = new URL(String(start.headers.location));
    const bindCookie = extractCookie(start.headers["set-cookie"], ADMIN_BIND_COOKIE);
    nextGoogleClaims = {
      email: ADMIN_EMAIL,
      sub: "google-sub-admin-1",
      nonce: loc.searchParams.get("nonce")
    };
    const cb = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: `/admin/google/callback?code=auth-ok&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      headers: {
        "cf-access-jwt-assertion": cfJwt,
        cookie: bindCookie
      }
    });
    expect(cb.status).toBe(302);
    return extractCookie(cb.headers["set-cookie"], ADMIN_SESSION_COOKIE);
  }

  async function loginPortal(email: string, sub: string): Promise<string> {
    const start = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: "/portal/login"
    });
    expect(start.status).toBe(302);
    const loc = new URL(String(start.headers.location));
    const bindCookie = extractCookie(start.headers["set-cookie"], MINI_BIND_COOKIE);
    nextGoogleClaims = {
      email,
      sub,
      nonce: loc.searchParams.get("nonce")
    };
    const cb = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=auth-ok&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      headers: { cookie: bindCookie }
    });
    expect(cb.status).toBe(302);
    return extractCookie(cb.headers["set-cookie"], PORTAL_SESSION_COOKIE);
  }

  return { server, dataDir, port, nowMs, cfJwt, loginAdmin, loginPortal };
}

describe("Slice S3b shared dashboard-ui hygiene", () => {
  it("contains zero hardcoded /dashboard/api/ fetches, zero native confirm/prompt/alert, and valid JS syntax", async () => {
    const clientFiles = [
      "src/dashboard-ui/client-core.ts",
      "src/dashboard-ui/client-modals.ts",
      "src/dashboard-ui/client-activity-and-install.ts",
      "src/dashboard-ui/client-views.ts",
      "src/mini/admin-ui-client.ts",
      "src/mini/tenant-portal-client.ts"
    ];
    for (const rel of clientFiles) {
      const src = await fs.readFile(path.resolve(rel), "utf8");
      expect(src, `${rel} hardcoded api path`).not.toContain("\"/dashboard/api/");
      expect(src, `${rel} native confirm`).not.toMatch(/[^a-zA-Z0-9_.]confirm\(/);
      expect(src, `${rel} native prompt`).not.toMatch(/[^a-zA-Z0-9_.]prompt\(/);
      expect(src, `${rel} native alert`).not.toMatch(/[^a-zA-Z0-9_.]alert\(/);
      expect(src, `${rel} localStorage`).not.toContain("localStorage");
      expect(src, `${rel} sessionStorage`).not.toContain("sessionStorage");
    }
    expect(() => new Function(DASHBOARD_CLIENT_SCRIPT)).not.toThrow();
    expect(() => new Function(MINI_ADMIN_LAUNCHER_SCRIPT)).not.toThrow();
    expect(() => new Function(MINI_ADMIN_CLUSTER_BAR_SCRIPT)).not.toThrow();
    expect(() => new Function(MINI_PORTAL_CLUSTER_BAR_SCRIPT)).not.toThrow();
  });
});

describe("Slice S3b mini-admin & mini-portal end-to-end", () => {
  it("renders strict-CSP login pages, strips unsafe ?next=, and returns 401 for unauthenticated API calls", async () => {
    const { port, cfJwt } = await createS3bHarness();

    const adminLogin1 = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/?next=https://evil.example/steal",
      headers: { "cf-access-jwt-assertion": cfJwt }
    });
    expect(adminLogin1.status).toBe(200);
    const n1 = assertStrictMiniSecurity(adminLogin1, false);
    expect(adminLogin1.body).not.toContain("evil.example");

    const adminLogin2 = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/",
      headers: { "cf-access-jwt-assertion": cfJwt }
    });
    const n2 = assertStrictMiniSecurity(adminLogin2, false);
    expect(n1.styleNonce).not.toBe(n2.styleNonce);

    const portalLogin = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: "/portal?next=//evil.example/p"
    });
    expect(portalLogin.status).toBe(200);
    assertStrictMiniSecurity(portalLogin, false);
    expect(portalLogin.body).not.toContain("evil.example");

    const adminApiUnauth = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/admin/api/users",
      headers: { "cf-access-jwt-assertion": cfJwt }
    });
    expect(adminApiUnauth.status).toBe(401);

    const portalApiUnauth = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: "/portal/api/clusters"
    });
    expect(portalApiUnauth.status).toBe(401);
  });

  it("enforces admin lifecycle, Gmail duplicate hints, safe boot JSON escaping, ownership, and CSRF", async () => {
    const { port, cfJwt, loginAdmin } = await createS3bHarness();
    const adminCookie = await loginAdmin();
    const adminHeaders = {
      "cf-access-jwt-assertion": cfJwt,
      cookie: adminCookie
    };
    const adminPostHeaders = {
      ...adminHeaders,
      origin: ADMIN_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-nomsod-action": "1"
    };

    // CSRF & content-type checks
    const noAction = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: { ...adminHeaders, origin: ADMIN_ORIGIN, "content-type": "application/json" },
      body: "{}"
    });
    expect(noAction.status).toBe(403);

    const wrongOrigin = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: { ...adminPostHeaders, origin: MINI_ORIGIN },
      body: "{}"
    });
    expect(wrongOrigin.status).toBe(403);

    const crossSite = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: { ...adminPostHeaders, "sec-fetch-site": "cross-site" },
      body: "{}"
    });
    expect(crossSite.status).toBe(403);

    const noOrigin = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: { ...adminHeaders, "content-type": "application/json", "x-nomsod-action": "1" },
      body: "{}"
    });
    expect(noOrigin.status).toBe(403);

    const httpDowngrade = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: { ...adminPostHeaders, origin: "http://admin-mini.nomsod.net" },
      body: "{}"
    });
    expect(httpDowngrade.status).toBe(403);

    const wrongCt = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: { ...adminPostHeaders, "content-type": "text/plain" },
      body: "{}"
    });
    expect(wrongCt.status).toBe(415);

    // Invite Alice with XSS payload in displayName to verify serializeSafeBootJson & HTML escaping
    const invA = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: adminPostHeaders,
      body: JSON.stringify({
        email: "alice.demo@gmail.com",
        displayName: "Alice </script><img onerror=alert(1)>",
        initialSlug: "home"
      })
    });
    expect(invA.status).toBe(201);
    const aliceId = invA.json<{ user: { userId: string } }>().user.userId;
    const aliceClusterId = invA.json<{ cluster: { clusterId: string } }>().cluster.clusterId;

    // Invite Gmail dot/plus duplicate -> hint surfaced
    const invDup = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: adminPostHeaders,
      body: JSON.stringify({
        email: "alicedemo+work@gmail.com",
        displayName: "Alice Work",
        initialSlug: "work"
      })
    });
    expect(invDup.status).toBe(201);
    const dupBody = invDup.json<{ user: { userId: string }; gmailDuplicateEmails: string[] }>();
    expect(dupBody.gmailDuplicateEmails).toContain("alice.demo@gmail.com");

    // Delete unverified duplicate invite
    const delDup = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${dupBody.user.userId}/delete-invite`,
      headers: adminPostHeaders,
      body: "{}"
    });
    expect(delDup.status).toBe(200);

    // Create second user Bob and verify cross-owner (aliceId, bobClusterId) returns 404
    const invB = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: "/admin/api/users/invite",
      headers: adminPostHeaders,
      body: JSON.stringify({ email: "bob@example.com", displayName: "Bob", initialSlug: "main" })
    });
    expect(invB.status).toBe(201);
    const bobClusterId = invB.json<{ cluster: { clusterId: string } }>().cluster.clusterId;

    expect(
      (await rawRequest({ port, hostHeader: ADMIN_HOST, path: `/u/${aliceId}/c/${bobClusterId}`, headers: adminHeaders })).status
    ).toBe(404);
    expect(
      (await rawRequest({ port, hostHeader: ADMIN_HOST, path: `/admin/api/users/${aliceId}/clusters/${bobClusterId}/overview`, headers: adminHeaders })).status
    ).toBe(404);

    // Inspect admin cluster HTML: strict nonce CSP, valid MiniBootConfigSchema, no nonce on JSON tag, escaped </script>
    const page = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: `/u/${aliceId}/c/${aliceClusterId}`,
      headers: adminHeaders
    });
    expect(page.status).toBe(200);
    assertStrictMiniSecurity(page, true);
    expect(page.body).not.toContain("<img onerror=alert(1)>");
    expect(page.body).not.toContain("</script><img");
    const bootTag = extractJsonScript(page.body, "nomsodBoot");
    expect(bootTag.openTag).not.toContain("nonce=");
    const boot = MiniBootConfigSchema.parse(bootTag.data);
    expect(boot.surface).toBe("mini-admin");
    expect(boot.apiBase).toBe(`/admin/api/users/${aliceId}/clusters/${aliceClusterId}`);
    expect(boot.capabilities.showWorkers).toBe(false);
    expect(boot.capabilities.canUpgradeAccessMode).toBe(false);
    expect(boot.capabilities.canDowngradeAccessMode).toBe(true);

    // Create second cluster for Alice + update quotas + suspend/resume + reset-sub
    const c2 = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aliceId}/clusters`,
      headers: adminPostHeaders,
      body: JSON.stringify({ slug: "studio", displayName: "Studio" })
    });
    expect(c2.status).toBe(201);

    const quotaRes = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aliceId}/clusters/${aliceClusterId}/quotas`,
      headers: adminPostHeaders,
      body: JSON.stringify({ maxDevices: 8, maxStorageBytes: 268_435_456, maxFiles: 2500 })
    });
    expect(quotaRes.status).toBe(200);
    expect(quotaRes.json<{ quotas: { maxDevices: number } }>().quotas.maxDevices).toBe(8);

    const susp = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aliceId}/status`,
      headers: adminPostHeaders,
      body: JSON.stringify({ status: "suspended", reason: "check" })
    });
    expect(susp.status).toBe(200);

    const reset = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aliceId}/reset-sub`,
      headers: adminPostHeaders,
      body: JSON.stringify({ reason: "phone swap", rebindTtlMinutes: 20 })
    });
    expect(reset.status).toBe(200);
    expect(reset.json<{ rebindExpiresAtMs: number }>().rebindExpiresAtMs).toBeGreaterThan(0);
  });

  it("enforces Decision 3a accessMode, cross-tenant portal isolation, streaming exports, enroll payload, and SSRF/stdio guards", async () => {
    const { server, dataDir, port, cfJwt, loginAdmin, loginPortal } = await createS3bHarness();
    const adminCookie = await loginAdmin();
    const adminHeaders = { "cf-access-jwt-assertion": cfJwt, cookie: adminCookie };
    const adminPost = {
      ...adminHeaders,
      origin: ADMIN_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-nomsod-action": "1"
    };

    const aliceInv = await server.context.registry.inviteUser({
      email: "alice@example.com",
      displayName: "Alice",
      initialSlug: "home",
      actorId: `admin:${ADMIN_EMAIL}`
    });
    const aliceExtra = await server.context.registry.createCluster({
      ownerUserId: aliceInv.user.userId,
      slug: "lab",
      displayName: "Lab",
      actorId: `admin:${ADMIN_EMAIL}`
    });
    const bobInv = await server.context.registry.inviteUser({
      email: "bob@example.com",
      displayName: "Bob",
      initialSlug: "main",
      actorId: `admin:${ADMIN_EMAIL}`
    });

    const aliceCookie = await loginPortal("alice@example.com", "sub-alice-1");
    const bobCookie = await loginPortal("bob@example.com", "sub-bob-1");
    const aliceHeaders = { cookie: aliceCookie };
    const alicePost = {
      ...aliceHeaders,
      origin: MINI_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-nomsod-action": "1"
    };
    const cid = aliceInv.cluster.clusterId;
    const aid = aliceInv.user.userId;

    // Seed tenant files: session, allowed https upstream, forbidden stdio upstream, private relay, and excluded secrets.json
    const tenantRoot = path.join(dataDir, "tenants", cid);
    await fs.mkdir(path.join(tenantRoot, "sessions"), { recursive: true });
    await fs.mkdir(path.join(tenantRoot, "upstreams"), { recursive: true });
    await fs.mkdir(path.join(tenantRoot, "relays"), { recursive: true });
    await fs.writeFile(
      path.join(tenantRoot, "sessions", "sess_1.json"),
      JSON.stringify({ sessionId: "sess_1", title: "Demo Session", status: "active", updatedAtMs: 1_700_000_000_000 })
    );
    await fs.writeFile(
      path.join(tenantRoot, "upstreams", "safe.json"),
      JSON.stringify({
        version: 1,
        id: "safe",
        name: "Safe HTTP",
        description: "",
        transport: "http",
        url: "https://mcp.example.org/rpc",
        enabled: true,
        tags: [],
        originNode: cid,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000
      })
    );
    await fs.writeFile(
      path.join(tenantRoot, "upstreams", "bad-stdio.json"),
      JSON.stringify({ id: "bad-stdio", name: "Local Exec", transport: "stdio", command: "/bin/sh", enabled: true })
    );
    await fs.writeFile(
      path.join(tenantRoot, "relays", "local-hook.json"),
      JSON.stringify({ id: "local-hook", name: "Private Hook", provider: "webhook", url: "https://internal.example.org/hook", botToken: "super-secret-token", enabled: true })
    );
    await fs.writeFile(path.join(tenantRoot, "secrets.json"), JSON.stringify({ secret: "must-not-export" }));

    // Enroll a device via portal and verify payload shape
    const enrollRes = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/portal/api/clusters/${cid}/enroll`,
      headers: alicePost,
      body: JSON.stringify({ label: "Alice Laptop" })
    });
    expect(enrollRes.status, enrollRes.body).toBe(200);
    const enrollJson = enrollRes.json<{ enrollToken: string; wsUrl: string; mcpUrl: string; agentDownloadReady: boolean }>();
    expect(enrollJson.enrollToken.startsWith("nme_")).toBe(true);
    expect(enrollJson.wsUrl).toBe("wss://mini.nomsod.net/agent");
    expect(enrollJson.mcpUrl).toBe(`https://mini.nomsod.net/c/${cid}/mcp`);
    expect(enrollJson.agentDownloadReady).toBe(false);

    await server.context.registry.redeemEnrollToken({
      plaintextToken: enrollJson.enrollToken,
      innerDeviceId: "laptop-1",
      displayName: "Alice Laptop",
      platform: "darwin"
    });

    // Overview excludes stdio upstream and scrubs relay secret
    const overview = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/portal/api/clusters/${cid}/overview`,
      headers: aliceHeaders
    });
    expect(overview.status).toBe(200);
    const ovJson = overview.json<{ upstreamMcps: Array<{ id: string }>; relays: Array<{ id: string; botToken: string }> }>();
    expect(ovJson.upstreamMcps.map(u => u.id)).toEqual(["safe"]);
    expect(ovJson.relays[0]?.botToken).toBe("[REDACTED]");

    // Relay test fails closed on private DNS IP
    const relayTest = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/portal/api/clusters/${cid}/relay/test`,
      headers: alicePost,
      body: JSON.stringify({ id: "local-hook" })
    });
    expect(relayTest.status).toBe(200);
    expect(relayTest.json<{ ok: boolean }>().ok).toBe(false);

    // Cross-tenant portal isolation: Bob gets 404 on Alice's page and API
    expect(
      (await rawRequest({ port, hostHeader: MINI_HOST, path: `/portal/c/${cid}`, headers: { cookie: bobCookie } })).status
    ).toBe(404);
    expect(
      (await rawRequest({ port, hostHeader: MINI_HOST, path: `/portal/api/clusters/${cid}/overview`, headers: { cookie: bobCookie } })).status
    ).toBe(404);
    expect(bobInv.user.userId).not.toBe(aid);

    // Decision 3a: admin downgrades managed -> disabled; cannot upgrade disabled -> managed
    expect(
      (
        await rawRequest({
          port,
          hostHeader: ADMIN_HOST,
          method: "POST",
          path: `/admin/api/users/${aid}/clusters/${cid}/access-mode`,
          headers: adminPost,
          body: JSON.stringify({ accessMode: "disabled" })
        })
      ).status
    ).toBe(200);

    expect(
      (
        await rawRequest({
          port,
          hostHeader: ADMIN_HOST,
          method: "POST",
          path: `/admin/api/users/${aid}/clusters/${cid}/access-mode`,
          headers: adminPost,
          body: JSON.stringify({ accessMode: "managed" })
        })
      ).status
    ).toBe(403);

    // While disabled: admin data-plane routes return 403 access_mode_denied
    for (const reqSpec of [
      { method: "GET", sub: "/overview" },
      { method: "POST", sub: "/enroll", body: "{}" },
      { method: "POST", sub: "/export", body: "{}" }
    ]) {
      const blocked = await rawRequest({
        port,
        hostHeader: ADMIN_HOST,
        method: reqSpec.method,
        path: `/admin/api/users/${aid}/clusters/${cid}${reqSpec.sub}`,
        headers: reqSpec.method === "POST" ? adminPost : adminHeaders,
        body: reqSpec.body
      });
      expect(blocked.status, reqSpec.sub).toBe(403);
      expect(blocked.json().error).toBe("access_mode_denied");
    }

    // While disabled: containment route /device/revoke STILL succeeds
    const revokeRes = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aid}/clusters/${cid}/device/revoke`,
      headers: adminPost,
      body: JSON.stringify({ innerDeviceId: "laptop-1" })
    });
    expect(revokeRes.status).toBe(200);

    // Owner on-demand > 24h rejected 400; disabled -> on-demand (4h) -> managed succeeds
    expect(
      (
        await rawRequest({
          port,
          hostHeader: MINI_HOST,
          method: "POST",
          path: `/portal/api/clusters/${cid}/access-mode`,
          headers: alicePost,
          body: JSON.stringify({ accessMode: "on-demand", ttlHours: 25 })
        })
      ).status
    ).toBe(400);

    expect(
      (
        await rawRequest({
          port,
          hostHeader: MINI_HOST,
          method: "POST",
          path: `/portal/api/clusters/${cid}/access-mode`,
          headers: alicePost,
          body: JSON.stringify({ accessMode: "on-demand", ttlHours: 4 })
        })
      ).status
    ).toBe(200);

    expect(
      (
        await rawRequest({
          port,
          hostHeader: MINI_HOST,
          method: "POST",
          path: `/portal/api/clusters/${cid}/access-mode`,
          headers: alicePost,
          body: JSON.stringify({ accessMode: "managed" })
        })
      ).status
    ).toBe(200);

    // Owner-visible audit shows denied admin overview + revoke_device and never leaks plaintext enrollToken
    const auditRes = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/portal/api/clusters/${cid}/owner-audit`,
      headers: aliceHeaders
    });
    expect(auditRes.status).toBe(200);
    expect(auditRes.body).not.toContain(enrollJson.enrollToken);
    const events = auditRes.json<{ events: Array<{ event: string; outcome: string }> }>().events;
    expect(events.some(e => e.event === "cluster_overview" && e.outcome === "denied")).toBe(true);
    expect(events.some(e => e.event === "revoke_device" && e.outcome === "ok")).toBe(true);

    // Two-step streaming .tar.gz export on mini-portal (with wrong-origin, query-token, cross-surface, and replay rejections)
    const ticketPortal = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/portal/api/clusters/${cid}/export`,
      headers: alicePost,
      body: "{}"
    });
    expect(ticketPortal.status).toBe(200);
    const tp = ticketPortal.json<{ ticketId: string; downloadPath: string }>();
    expect(tp.ticketId.startsWith("nmx_")).toBe(true);

    const queryTokenReject = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `${tp.downloadPath}?ticketId=${encodeURIComponent(tp.ticketId)}`,
      headers: { ...aliceHeaders, origin: MINI_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: `ticketId=${encodeURIComponent(tp.ticketId)}`
    });
    expect(queryTokenReject.status).toBe(400);

    const badOriginDl = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: tp.downloadPath,
      headers: { ...aliceHeaders, origin: ADMIN_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: `ticketId=${encodeURIComponent(tp.ticketId)}`
    });
    expect(badOriginDl.status).toBe(403);

    const crossSurfaceDl = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aid}/clusters/${cid}/export/download`,
      headers: { ...adminHeaders, origin: ADMIN_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: `ticketId=${encodeURIComponent(tp.ticketId)}`
    });
    expect(crossSurfaceDl.status).toBe(403);

    const goodPortalDl = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: tp.downloadPath,
      headers: { ...aliceHeaders, origin: MINI_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: `ticketId=${encodeURIComponent(tp.ticketId)}`
    });
    expect(goodPortalDl.status).toBe(200);
    const entries = parseTarEntryNames(goodPortalDl.buffer);
    expect(entries).toContain("manifest.json");
    expect(entries.some(name => name.endsWith("secrets.json"))).toBe(false);

    const replayDl = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: tp.downloadPath,
      headers: { ...aliceHeaders, origin: MINI_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: `ticketId=${encodeURIComponent(tp.ticketId)}`
    });
    expect(replayDl.status).toBeGreaterThanOrEqual(403);

    // Two-step streaming export on mini-admin succeeds once managed
    const ticketAdmin = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: `/admin/api/users/${aid}/clusters/${cid}/export`,
      headers: adminPost,
      body: "{}"
    });
    expect(ticketAdmin.status).toBe(200);
    const ta = ticketAdmin.json<{ ticketId: string; downloadPath: string }>();
    const goodAdminDl = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      method: "POST",
      path: ta.downloadPath,
      headers: { ...adminHeaders, origin: ADMIN_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: `ticketId=${encodeURIComponent(ta.ticketId)}`
    });
    expect(goodAdminDl.status).toBe(200);
    expect(parseTarEntryNames(goodAdminDl.buffer)).toContain("manifest.json");

    // Default cluster redirect + switching + clean empty state when defaultClusterId === null
    const setDef = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/portal/api/clusters/${aliceExtra.clusterId}/default`,
      headers: alicePost,
      body: "{}"
    });
    expect(setDef.status).toBe(200);
    const portalRoot = await rawRequest({ port, hostHeader: MINI_HOST, path: "/portal", headers: aliceHeaders });
    expect(portalRoot.status).toBe(302);
    expect(portalRoot.headers.location).toBe(`/portal/c/${aliceExtra.clusterId}`);

    await server.context.registry.setDefaultCluster(aid, null);
    const emptyPortal = await rawRequest({ port, hostHeader: MINI_HOST, path: "/portal", headers: aliceHeaders });
    expect(emptyPortal.status).toBe(200);
    assertStrictMiniSecurity(emptyPortal, false);
    expect(emptyPortal.body).toContain("No default workspace selected");
  });
});

import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_CLIENT_SCRIPT } from "../src/dashboard-ui/client.js";
import { createMiniAdminHandler } from "../src/mini/admin-ui.js";
import { createMiniInstallHandler } from "../src/mini/install-handler.js";
import { JwksCache, type JwkKeyEntry } from "../src/mini/jwt-jwks.js";
import { MINI_BIND_COOKIE, PORTAL_SESSION_COOKIE } from "../src/mini/mini-oauth.js";
import { MiniServer } from "../src/mini/server.js";
import { createMiniPortalHandler } from "../src/mini/tenant-portal.js";
import { MAIN_MINI_PROXY_CLIENT_SCRIPT } from "../src/supervisor/dashboard-mini-proxy-client.js";
import type { DashboardDeviceInventoryItem } from "../src/supervisor/dashboard-types.js";
import { createDeviceRoleSwitcher } from "../src/supervisor/device-role-manager.js";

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

function createRsaSigner(kid: string): {
  jwk: JwkKeyEntry;
  signJwt: (payload: Record<string, unknown>) => string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: "jwk" }) as JwkKeyEntry;
  const jwk: JwkKeyEntry = { ...pubJwk, kid, use: "sig", alg: "RS256" };
  return {
    jwk,
    signJwt(payload) {
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
      const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const sig = cryptoSign("RSA-SHA256", Buffer.from(`${header}.${body}`), privateKey).toString("base64url");
      return `${header}.${body}.${sig}`;
    }
  };
}

function rawRequest(params: {
  port: number;
  hostHeader: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string> = {
      host: params.hostHeader,
      connection: "close",
      ...params.headers
    };
    if (params.body !== undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(params.body, "utf8"));
    }
    const req = http.request(
      { hostname: "127.0.0.1", port: params.port, method: params.method ?? "GET", path: params.path, headers: reqHeaders, agent: false },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
}

function extractCookiePair(setCookie: string[] | string | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const item of list) {
    const pair = item.split(";")[0]?.trim() ?? "";
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return "";
}

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

async function createTestMiniHarness() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mini-desk-"));
  tempDirs.push(dataDir);
  const googleSigner = createRsaSigner("google-k1");
  const cfSigner = createRsaSigner("cf-k1");
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  let nextClaims: Record<string, unknown> = {};

  const fetchImpl: typeof fetch = (async () => {
    const idToken = googleSigner.signJwt({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      exp: nowSec + 300,
      email_verified: true,
      ...nextClaims
    });
    return new Response(JSON.stringify({ id_token: idToken }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;

  const repoRoot = process.cwd();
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
    minAgentVersion: "0.4.148",
    pingIntervalMs: 0,
    fetchImpl,
    now: () => nowMs,
    env: { NODE_ENV: "test" },
    onAdminRequest: createMiniAdminHandler({ now: () => nowMs }),
    onPortalRequest: createMiniPortalHandler({ now: () => nowMs }),
    onInstallRequest: createMiniInstallHandler({ repoRoot })
  });
  activeServers.push(server);
  const { port } = await server.start();

  const invited = await server.context.registry.inviteUser({
    email: "tenant@example.com",
    displayName: "Tenant User",
    initialSlug: "home",
    actorId: `admin:${ADMIN_EMAIL}`,
    nowMs
  });

  async function loginPortal(): Promise<string> {
    const start = await rawRequest({ port, hostHeader: MINI_HOST, path: "/portal/login" });
    expect(start.status).toBe(302);
    const loc = new URL(String(start.headers.location));
    const bindCookie = extractCookiePair(start.headers["set-cookie"], MINI_BIND_COOKIE);
    nextClaims = { email: "tenant@example.com", sub: "google-sub-tenant-1", nonce: loc.searchParams.get("nonce") };
    const cb = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=ok&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
      headers: { cookie: bindCookie }
    });
    expect(cb.status).toBe(302);
    return extractCookiePair(cb.headers["set-cookie"], PORTAL_SESSION_COOKIE);
  }

  return { server, port, invited, loginPortal };
}

describe("Mini public pages & tray install assets", () => {
  it("compiles dashboard and mini proxy client scripts cleanly", () => {
    expect(() => new Function(DASHBOARD_CLIENT_SCRIPT)).not.toThrow();
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT.length).toBeGreaterThan(100);
    expect(() => new Function(MAIN_MINI_PROXY_CLIENT_SCRIPT)).not.toThrow();
  });

  it("serves public pages on mini host, blocks them on admin host, and serves desktop tray installers", async () => {
    const { port } = await createTestMiniHarness();

    const rootGet = await rawRequest({ port, hostHeader: MINI_HOST, path: "/" });
    expect(rootGet.status).toBe(302);
    expect(rootGet.headers.location).toBe("/portal");

    const rootHead = await rawRequest({ port, hostHeader: MINI_HOST, method: "HEAD", path: "/" });
    expect(rootHead.status).toBe(302);

    for (const p of ["/download", "/privacy", "/terms"]) {
      const ok = await rawRequest({ port, hostHeader: MINI_HOST, path: p });
      expect(ok.status).toBe(200);
      expect(ok.body).not.toMatch(/\sstyle=/i);

      const blocked = await rawRequest({ port, hostHeader: ADMIN_HOST, path: p });
      expect(blocked.status).toBe(404);
    }

    const dl = await rawRequest({ port, hostHeader: MINI_HOST, path: "/download" });
    expect(dl.body).toContain("NomsodMiniSetup.cmd");
    expect(dl.body).toContain("NomsodMiniSetup.command");

    for (const asset of [
      "/install/NomsodMiniSetup.cmd",
      "/install/NomsodMiniSetup.command",
      "/install/NomsodMiniControl.cs",
      "/install/NomsodMiniControl.ico",
      "/install/NomsodMiniMenuBar.swift"
    ]) {
      const res = await rawRequest({ port, hostHeader: MINI_HOST, path: asset });
      expect(res.status, `expected 200 for ${asset}`).toBe(200);
      expect(res.body.length).toBeGreaterThan(20);
    }
  });
});

describe("Mini desktop OAuth + PKCE loopback enrollment", () => {
  it("rejects unsafe redirect_uri, enforces cookie/CSRF/origin, issues single-use grant, and returns mcpUrl", async () => {
    const { port, invited, loginPortal } = await createTestMiniHarness();
    const redirectUri = "http://127.0.0.1:45678/callback";
    const verifier = "v".repeat(64);
    const challenge = pkceS256(verifier);
    const state = "state_token_1234567890";

    const badRedirect = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/enroll/desktop/start?redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`
    });
    expect(badRedirect.status).toBe(400);

    const unauthStart = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/enroll/desktop/start?redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}&platform=win32&device_name=OfficePC`
    });
    expect(unauthStart.status).toBe(302);
    expect(String(unauthStart.headers.location)).toContain("/portal/login?next=%2Fenroll%2Fdesktop%2Fapprove");
    const bindCookie = extractCookiePair(unauthStart.headers["set-cookie"], "__Host-nomsod_mini_desk");
    expect(bindCookie).toContain("__Host-nomsod_mini_desk=");
    const approvePath = new URL(String(unauthStart.headers.location), MINI_ORIGIN).searchParams.get("next")!;
    const reqId = new URL(approvePath, MINI_ORIGIN).searchParams.get("req")!;

    const portalCookie = await loginPortal();

    const wrongBind = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: approvePath,
      headers: { cookie: `${portalCookie}; __Host-nomsod_mini_desk=wrong` }
    });
    expect(wrongBind.status).toBe(400);

    const approveGet = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: approvePath,
      headers: { cookie: `${portalCookie}; ${bindCookie}` }
    });
    expect(approveGet.status).toBe(200);
    expect(String(approveGet.headers["content-security-policy"] || "")).toContain(
      "form-action 'self' http://127.0.0.1:"
    );
    const csrfMatch = approveGet.body.match(/name="csrf"\s+value="([^"]+)"/);
    expect(csrfMatch).not.toBeNull();
    const csrf = csrfMatch![1]!;

    const badOrigin = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/approve",
      headers: {
        cookie: `${portalCookie}; ${bindCookie}`,
        origin: "https://evil.example",
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({ req: reqId, csrf, clusterId: invited.cluster.clusterId, decision: "allow" }).toString()
    });
    expect(badOrigin.status).toBe(403);

    const badCsrf = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/approve",
      headers: {
        cookie: `${portalCookie}; ${bindCookie}`,
        origin: MINI_ORIGIN,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({ req: reqId, csrf: "bad", clusterId: invited.cluster.clusterId, decision: "allow" }).toString()
    });
    expect(badCsrf.status).toBe(400);

    const approvePost = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/approve",
      headers: {
        cookie: `${portalCookie}; ${bindCookie}`,
        origin: MINI_ORIGIN,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({ req: reqId, csrf, clusterId: invited.cluster.clusterId, decision: "allow" }).toString()
    });
    expect(approvePost.status).toBe(302);
    const cbUrl = new URL(String(approvePost.headers.location));
    expect(cbUrl.origin).toBe("http://127.0.0.1:45678");
    expect(cbUrl.searchParams.get("state")).toBe(state);
    const code = cbUrl.searchParams.get("code") ?? "";
    expect(code.startsWith("nmdc_")).toBe(true);

    const exchanged = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/exchange",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri })
    });
    expect(exchanged.status).toBe(200);
    const payload = JSON.parse(exchanged.body) as Record<string, string>;
    expect(payload.deviceToken?.startsWith("nmd_")).toBe(true);
    expect(payload.mcpUrl).toBe(`${MINI_ORIGIN}/c/${invited.cluster.clusterId}/mcp`);
    expect(payload.portalUrl).toBe(`${MINI_ORIGIN}/portal/c/${invited.cluster.clusterId}`);
    expect(payload.userEmail).toBe("tenant@example.com");
    expect(payload.gatewayUrl).toMatch(/^wss:\/\//);

    const replay = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/exchange",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri })
    });
    expect(replay.status).toBe(403);

    // Wrong verifier is rejected with 403 and consumes code.
    const start2 = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/enroll/desktop/start?redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}&platform=darwin`,
      headers: { cookie: portalCookie }
    });
    expect(start2.status).toBe(302);
    const bind2 = extractCookiePair(start2.headers["set-cookie"], "__Host-nomsod_mini_desk");
    const approve2Path = String(start2.headers.location);
    const reqId2 = new URL(approve2Path, MINI_ORIGIN).searchParams.get("req")!;
    const get2 = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: approve2Path,
      headers: { cookie: `${portalCookie}; ${bind2}` }
    });
    const csrf2 = get2.body.match(/name="csrf"\s+value="([^"]+)"/)![1]!;
    const post2 = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/approve",
      headers: {
        cookie: `${portalCookie}; ${bind2}`,
        origin: MINI_ORIGIN,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({ req: reqId2, csrf: csrf2, clusterId: invited.cluster.clusterId, decision: "allow" }).toString()
    });
    const code2 = new URL(String(post2.headers.location)).searchParams.get("code")!;
    const badVerifier = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/desktop/exchange",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code2, codeVerifier: "w".repeat(64), redirectUri })
    });
    expect(badVerifier.status).toBe(403);
  });
});

function makeDevice(overrides: Partial<DashboardDeviceInventoryItem>): DashboardDeviceInventoryItem {
  return {
    deviceId: "dev_1",
    displayName: "Node1",
    category: "cluster",
    platform: "win32",
    arch: "x64",
    online: true,
    ...overrides
  } as DashboardDeviceInventoryItem;
}

describe("Main Hub device role switcher guards", () => {
  it("blocks last online hub demotion, missing prerequisites, and unsupported devices", async () => {
    const execCalls: string[] = [];
    const roleUpdates: Array<[string, string]> = [];
    const switcher = createDeviceRoleSwitcher({
      listInventory: async () => [
        makeDevice({ deviceId: "hub_1", displayName: "Hub1", category: "cluster", platform: "win32", online: true }),
        makeDevice({ deviceId: "ag_1", displayName: "Agent1", category: "agent", platform: "win32", online: true }),
        makeDevice({ deviceId: "ag_off", displayName: "Offline1", category: "agent", platform: "win32", online: false }),
        makeDevice({ deviceId: "sup_1", displayName: "Guest1", category: "support", platform: "win32", online: true }),
        makeDevice({ deviceId: "mini_abc123456789:d1", displayName: "Mini1", category: "agent", platform: "win32", online: true })
      ],
      execOnDevice: async (_id, cmd) => {
        execCalls.push(cmd);
        return {
          stdout: JSON.stringify({
            installRoot: "C:\\Users\\demo\\AppData\\Local\\Nomsod MCP",
            hasInstaller: true,
            hasEnv: false,
            hasOAuthClientId: false,
            hasClusterSecret: false,
            hasCloudflared: false
          }),
          exitCode: 0
        };
      },
      setRegistryNodeRole: async (id, role) => {
        roleUpdates.push([id, role]);
      }
    });

    const lastHub = await switcher({ deviceId: "hub_1", targetRole: "agent", actorEmail: ADMIN_EMAIL });
    expect(lastHub.ok).toBe(false);
    expect(lastHub.status).toBe(409);
    expect(lastHub.error).toBe("last_online_hub");

    const missingPrereq = await switcher({ deviceId: "ag_1", targetRole: "both", actorEmail: ADMIN_EMAIL });
    expect(missingPrereq.ok).toBe(false);
    expect(missingPrereq.status).toBe(422);
    expect(missingPrereq.error).toBe("missing_prerequisites");

    expect((await switcher({ deviceId: "ag_off", targetRole: "both", actorEmail: ADMIN_EMAIL })).status).toBe(409);
    expect((await switcher({ deviceId: "sup_1", targetRole: "both", actorEmail: ADMIN_EMAIL })).status).toBe(400);
    expect((await switcher({ deviceId: "mini_abc123456789:d1", targetRole: "both", actorEmail: ADMIN_EMAIL })).status).toBe(400);
    expect(roleUpdates).toEqual([]);
    expect(execCalls.length).toBe(1);
  });

  it("supports dryRun and schedules detached scripts with positional arg on darwin and -Mode on win32", async () => {
    const execLog: Array<{ id: string; cmd: string; shell?: string }> = [];
    const roleUpdates: Array<[string, string]> = [];
    const switcher = createDeviceRoleSwitcher({
      listInventory: async () => [
        makeDevice({ deviceId: "hub_win", displayName: "HubWin", category: "cluster", platform: "win32", online: true }),
        makeDevice({ deviceId: "hub_mac", displayName: "HubMac", category: "cluster", platform: "darwin", online: true }),
        makeDevice({ deviceId: "ag_mac", displayName: "AgentMac", category: "agent", platform: "darwin", online: true })
      ],
      execOnDevice: async (id, cmd, _timeout, shell) => {
        execLog.push({ id, cmd, shell });
        const root = id.includes("mac") ? "/Users/demo/Library/Application Support/Nomsod MCP" : "C:\\NomsodMCP";
        return {
          stdout: JSON.stringify({
            installRoot: root,
            hasInstaller: true,
            hasEnv: true,
            hasOAuthClientId: true,
            hasClusterSecret: true,
            hasCloudflared: true
          }),
          exitCode: 0
        };
      },
      setRegistryNodeRole: async (id, role) => {
        roleUpdates.push([id, role]);
      },
      getLocalDeviceId: () => "hub_win"
    });

    const dry = await switcher({ deviceId: "hub_win", targetRole: "agent", dryRun: true, actorEmail: ADMIN_EMAIL });
    expect(dry.ok).toBe(true);
    expect(dry.status).toBe(200);
    expect(execLog.length).toBe(1);
    expect(roleUpdates.length).toBe(0);

    const promoteMac = await switcher({ deviceId: "ag_mac", targetRole: "both", actorEmail: ADMIN_EMAIL });
    expect(promoteMac.ok).toBe(true);
    expect(promoteMac.status).toBe(202);
    const macLaunch = execLog[execLog.length - 1]!;
    expect(macLaunch.shell).toBe("sh");
    expect(macLaunch.cmd).toContain("install.sh");
    expect(macLaunch.cmd).toContain("both");
    expect(macLaunch.cmd).not.toContain("--mode");

    const demoteWin = await switcher({ deviceId: "hub_win", targetRole: "agent", actorEmail: ADMIN_EMAIL });
    expect(demoteWin.ok).toBe(true);
    expect(demoteWin.status).toBe(202);
    const winLaunch = execLog[execLog.length - 1]!;
    expect(winLaunch.shell).toBe("powershell");
    expect(winLaunch.cmd).toContain("install.ps1");
    expect(winLaunch.cmd).toContain("-Mode Agent");

    expect(roleUpdates).toEqual([
      ["ag_mac", "cluster"],
      ["hub_win", "agent"]
    ]);
  });
});

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALLOWED_BENIGN_NOMSOD_ENV_KEYS,
  buildScrubbedShellEnv,
  isSensitiveNomsodEnvKey
} from "../src/agent/shell-helper.js";
import {
  canonicalizeSupportManifest,
  runSupportAutoUpdateCheck,
  verifySupportManifestSignature
} from "../src/agent/support-updater.js";
import { AgentWorkerManager } from "../src/agent/worker-manager.js";
import {
  isClientRedirectAllowed,
  isTrustedAiClientRedirect,
  parseStrictSingleCookie,
  trustedLegacyChatGptClient,
  validRedirectUri
} from "../src/gateway/oauth-helpers.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { DeviceRegistry } from "../src/gateway/registry.js";
import { signClusterToken } from "../src/shared/cluster-token.js";
import { ReleaseManager } from "../src/shared/release-manager.js";
import {
  OAUTH_REVOCATION_MAX_PAGE_LIMIT,
  pullOAuthRevocationsFromPeer,
  sliceOAuthRevocationPage
} from "../src/supervisor/peer-http-server.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | string[]> = {};
  body = "";

  writeHead(statusCode: number, headers: Record<string, string | string[]> = {}) {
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
  rawHeaders?: string[];
  body?: string;
}): http.IncomingMessage {
  const stream = Readable.from(options.body ? [Buffer.from(options.body)] : []);
  const req = stream as unknown as http.IncomingMessage & {
    rawHeaders: string[];
  };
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
  req.rawHeaders = options.rawHeaders || [];
  req.socket = { remoteAddress: "127.0.0.1" } as unknown as http.IncomingMessage["socket"];
  return req;
}

function encodeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesig`;
}

describe("Hardening Round 2 — Workstream B (Auth, Revocation, Worker Atomicity, Release Safety & Agent Security)", () => {
  describe("1. OAuthStore revocation persistence & fail-closed load", () => {
    it("never evicts unexpired revokedClusterTokens entries even when count exceeds 4,096", async () => {
      const dir = await makeTempDir("nomsod-r2-revoked-");
      const storePath = path.join(dir, "oauth.json");
      const store = new OAuthStore(storePath, "cluster-key-r2-revoked", dir);
      await store.load();

      const now = Date.now();
      const futureExp = now + 3_600_000;
      const bulk: Record<string, number> = {};
      for (let i = 0; i < 4_150; i += 1) {
        bulk[`tok_${i}`] = futureExp + i;
      }
      // Also include one already-expired entry that should be ignored/pruned
      bulk["expired_tok"] = now - 1_000;

      const applied = await store.mergeRevokedTokens(bulk, now);
      expect(applied).toBe(4_150);

      const exported = store.exportRevokedTokens(now);
      expect(Object.keys(exported).length).toBe(4_150);
      expect(store.isRevokedTokenSync("tok_0", now)).toBe(true);
      expect(store.isRevokedTokenSync("tok_4149", now)).toBe(true);
      expect(store.isRevokedTokenSync("expired_tok", now)).toBe(false);
    });

    it("fails closed on corrupt JSON while allowing fresh ENOENT boot", async () => {
      const dir = await makeTempDir("nomsod-r2-failclosed-");
      const clusterKey = "cluster-key-r2-failclosed";

      // 1. Fresh ENOENT boot succeeds and issues a valid cluster token
      const freshStore = new OAuthStore(path.join(dir, "fresh.json"), clusterKey, dir);
      await freshStore.load();
      expect(freshStore.hasLoadError()).toBe(false);

      const issued = await freshStore.issueTokens("nomsod-mcp", "mcp offline_access", "https://mcp.nomsod.net/mcp");
      expect(await freshStore.verifyAccessToken(issued.accessToken, "https://mcp.nomsod.net/mcp", ["mcp"])).toBeDefined();

      // 2. Corrupt JSON file enters fail-closed mode and rejects valid cluster tokens & refresh tokens
      const corruptPath = path.join(dir, "corrupt.json");
      const corruptRaw = "{ not valid json !!!";
      await fs.writeFile(corruptPath, corruptRaw, "utf8");

      const brokenStore = new OAuthStore(corruptPath, clusterKey, dir);
      await brokenStore.load();
      expect(brokenStore.hasLoadError()).toBe(true);
      expect(await brokenStore.verifyAccessToken(issued.accessToken, "https://mcp.nomsod.net/mcp", ["mcp"])).toBeUndefined();
      expect(await brokenStore.rotateRefreshToken(issued.refreshToken, "nomsod-mcp", "https://mcp.nomsod.net/mcp")).toBeUndefined();
      expect(await brokenStore.peekRefreshTokenClientId(issued.refreshToken)).toBeUndefined();
      expect(brokenStore.isRevokedTokenSync("dash:anything")).toBe(true);

      // Corrupt file on disk must NOT be silently overwritten
      await expect(brokenStore.revokeTokenKey("some-key", Date.now() + 60_000)).rejects.toThrow(/fail-closed/i);
      expect(await fs.readFile(corruptPath, "utf8")).toBe(corruptRaw);
    });
  });

  describe("2. Main Gateway OAuth & OIDC hardening", () => {
    it("rejects hash fragments in redirect URIs and tightens confidential client explicit redirectUris", () => {
      expect(validRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
      expect(validRedirectUri("https://claude.ai/api/mcp/auth_callback#frag")).toBe(false);
      expect(validRedirectUri("https://claude.ai/api/mcp/auth_callback#")).toBe(false);
      expect(validRedirectUri("http://127.0.0.1:4321/cb#token=1")).toBe(false);

      expect(isTrustedAiClientRedirect("https://claude.ai/api/mcp/auth_callback#x")).toBe(false);
      expect(trustedLegacyChatGptClient("nmc_legacy", "https://chatgpt.com/cb#x")).toBe(false);

      // Confidential client with empty redirectUris allows trusted AI redirect (no fragment)
      expect(
        isClientRedirectAllowed(
          { redirectUris: [], clientSecret: "secret" },
          "nomsod-mcp",
          "https://claude.ai/api/mcp/auth_callback"
        )
      ).toBe(true);
      expect(
        isClientRedirectAllowed(
          { redirectUris: [], clientSecret: "secret" },
          "nomsod-mcp",
          "https://claude.ai/api/mcp/auth_callback#leak"
        )
      ).toBe(false);

      // Confidential client with explicit redirectUris must NOT accept unlisted AI redirects
      expect(
        isClientRedirectAllowed(
          { redirectUris: ["https://oauth-redirect.googleusercontent.com/r/only-this"], clientSecret: "secret" },
          "nomsod-mcp",
          "https://claude.ai/api/mcp/auth_callback"
        )
      ).toBe(false);
      expect(
        isClientRedirectAllowed(
          { redirectUris: ["https://oauth-redirect.googleusercontent.com/r/only-this"], clientSecret: "secret" },
          "nomsod-mcp",
          "https://oauth-redirect.googleusercontent.com/r/only-this"
        )
      ).toBe(true);
    });

    it("rejects duplicate cookies fail-closed in parseStrictSingleCookie and auth endpoints", async () => {
      expect(parseStrictSingleCookie({ rawHeaders: ["Cookie", "nomsod_csrf=abc; other=1"], headers: {} }, "nomsod_csrf")).toEqual({
        ok: true,
        value: "abc"
      });
      expect(parseStrictSingleCookie({ rawHeaders: ["Cookie", "other=1"], headers: {} }, "nomsod_csrf")).toEqual({
        ok: true,
        value: null
      });
      expect(parseStrictSingleCookie({ rawHeaders: ["Cookie", "nomsod_csrf=a; nomsod_csrf=b"], headers: {} }, "nomsod_csrf")).toEqual({
        ok: false,
        reason: "duplicate_cookie"
      });
      expect(
        parseStrictSingleCookie(
          { rawHeaders: ["Cookie", "nomsod_dash=a", "Cookie", "nomsod_dash=b"], headers: {} },
          "nomsod_dash"
        )
      ).toEqual({
        ok: false,
        reason: "duplicate_cookie"
      });

      const dir = await makeTempDir("nomsod-r2-dupcookie-");
      const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster-key-r2-dup", dir);
      const googleAuth = {
        clientId: "gid.apps.googleusercontent.com",
        clientSecret: "gsec",
        allowedEmails: ["owner@example.com"]
      };
      const service = new OAuthService("https://mcp.nomsod.net", "owner-key-123", store, { googleAuth });
      await service.initialize();

      const redirectUri = "https://oauth-redirect.googleusercontent.com/r/app";
      const getReq = createMockReq({
        method: "GET",
        url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=${encodeURIComponent(redirectUri)}&state=s1&scope=mcp`
      });
      const getRes = new MockResponse();
      await service.handle(getReq, getRes as unknown as http.ServerResponse, new URL(getReq.url!, "https://mcp.nomsod.net"));
      const csrfToken = getRes.body.match(/name="csrf_token" value="([^"]+)"/)![1]!;
      const csrfPair = String(getRes.headers["set-cookie"]).split(";")[0]!;

      // Duplicate nomsod_csrf cookie must be rejected with 403
      const dupPostReq = createMockReq({
        method: "POST",
        url: "/oauth/authorize",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${csrfPair}; nomsod_csrf=attacker-injected`
        },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          owner_key: "owner-key-123",
          client_id: "nomsod-mcp",
          redirect_uri: redirectUri,
          state: "s1",
          scope: "mcp"
        }).toString()
      });
      const dupPostRes = new MockResponse();
      await service.handle(dupPostReq, dupPostRes as unknown as http.ServerResponse, new URL(dupPostReq.url!, "https://mcp.nomsod.net"));
      expect(dupPostRes.statusCode).toBe(403);

      // Duplicate nomsod_dash cookie must be rejected by verifyDashboardSession
      const validDashToken = signClusterToken("ndsh1", { email: "owner@example.com" }, "owner-key-123", 3600);
      const dupDashReq = createMockReq({
        method: "GET",
        url: "/",
        rawHeaders: ["Cookie", `nomsod_dash=${validDashToken}`, "Cookie", "nomsod_dash=shadow"]
      });
      expect(service.verifyDashboardSession(dupDashReq)).toBeNull();
    });

    it("uses PKCE S256 and redirect: 'error' on upstream Google OIDC authorize and token exchange", async () => {
      const dir = await makeTempDir("nomsod-r2-google-pkce-");
      const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster-key-r2-gpkce", dir);
      const googleAuth = {
        clientId: "gid-pkce.apps.googleusercontent.com",
        clientSecret: "gsec-pkce",
        allowedEmails: ["owner@example.com"]
      };

      let capturedInit: RequestInit | undefined;
      let capturedNonce = "";
      let capturedChallenge = "";

      const mockFetch = (async (_url: unknown, init?: RequestInit) => {
        capturedInit = init;
        const bodyParams = new URLSearchParams(String(init?.body || ""));
        const verifier = bodyParams.get("code_verifier") || "";
        expect(verifier.length).toBeGreaterThanOrEqual(43);
        const computedChallenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        expect(computedChallenge).toBe(capturedChallenge);

        const idToken = encodeFakeJwt({
          iss: "https://accounts.google.com",
          aud: googleAuth.clientId,
          exp: Math.floor(Date.now() / 1000) + 3600,
          nonce: capturedNonce,
          email: "owner@example.com",
          email_verified: true
        });
        return new Response(JSON.stringify({ id_token: idToken }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch;

      const service = new OAuthService("https://mcp.nomsod.net", "owner-key-123", store, {
        googleAuth,
        fetchImpl: mockFetch
      });
      await service.initialize();

      const redirectUri = "https://oauth-redirect.googleusercontent.com/r/app";
      const getReq = createMockReq({
        method: "GET",
        url: `/oauth/authorize?client_id=nomsod-mcp&redirect_uri=${encodeURIComponent(redirectUri)}&state=s-pkce&scope=mcp`
      });
      const getRes = new MockResponse();
      await service.handle(getReq, getRes as unknown as http.ServerResponse, new URL(getReq.url!, "https://mcp.nomsod.net"));
      const csrfToken = getRes.body.match(/name="csrf_token" value="([^"]+)"/)![1]!;
      const csrfPair = String(getRes.headers["set-cookie"]).split(";")[0]!;

      const startReq = createMockReq({
        method: "POST",
        url: "/oauth/google/start",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: csrfPair },
        body: new URLSearchParams({
          csrf_token: csrfToken,
          client_id: "nomsod-mcp",
          redirect_uri: redirectUri,
          state: "s-pkce",
          scope: "mcp"
        }).toString()
      });
      const startRes = new MockResponse();
      await service.handle(startReq, startRes as unknown as http.ServerResponse, new URL(startReq.url!, "https://mcp.nomsod.net"));
      expect(startRes.statusCode).toBe(302);

      const googleUrl = new URL(String(startRes.headers["location"]));
      capturedNonce = googleUrl.searchParams.get("nonce") || "";
      capturedChallenge = googleUrl.searchParams.get("code_challenge") || "";
      expect(googleUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(capturedChallenge.length).toBeGreaterThanOrEqual(43);

      const gauthPair = String(startRes.headers["set-cookie"]).split(";")[0]!;
      const gState = googleUrl.searchParams.get("state")!;
      const cbReq = createMockReq({
        method: "GET",
        url: `/oauth/google/callback?code=g-code-pkce&state=${encodeURIComponent(gState)}`,
        headers: { cookie: gauthPair }
      });
      const cbRes = new MockResponse();
      await service.handle(cbReq, cbRes as unknown as http.ServerResponse, new URL(cbReq.url!, "https://mcp.nomsod.net"));
      expect(cbRes.statusCode).toBe(302);
      expect(capturedInit?.redirect).toBe("error");
    });
  });

  describe("3. DeviceRegistry.pair() invalidates previous ndt2 credentials", () => {
    it("increments credentialVersion on re-pair and rejects previously issued ndt2 tokens", async () => {
      const dir = await makeTempDir("nomsod-r2-reg-");
      const clusterKey = "cluster-key-r2-registry-rotation";
      const regFile = path.join(dir, "devices.json");
      const registry = new DeviceRegistry(regFile, clusterKey);

      const descriptor = {
        deviceId: "dev-rotate-1",
        displayName: "Undie",
        hostname: "undie",
        platform: "win32",
        arch: "x64",
        version: "0.4.140",
        capabilities: []
      };

      const tokenV1 = await registry.pair(descriptor);
      expect(tokenV1.startsWith("ndt2.")).toBe(true);
      expect(await registry.verify("dev-rotate-1", tokenV1)).toBe(true);

      // Re-pairing immediately revokes tokenV1 and any unversioned ndt2 token
      const tokenV2 = await registry.pair(descriptor);
      expect(tokenV2.startsWith("ndt2.")).toBe(true);
      expect(tokenV2).not.toBe(tokenV1);
      expect(await registry.verify("dev-rotate-1", tokenV2)).toBe(true);
      expect(await registry.verify("dev-rotate-1", tokenV1)).toBe(false);

      const legacyUnversioned = signClusterToken("ndt2", { deviceId: "dev-rotate-1" }, clusterKey);
      expect(await registry.verify("dev-rotate-1", legacyUnversioned)).toBe(false);

      // Fresh instance reloaded from disk still rejects tokenV1 and accepts tokenV2
      const reloaded = new DeviceRegistry(regFile, clusterKey);
      expect(await reloaded.verify("dev-rotate-1", tokenV1)).toBe(false);
      expect(await reloaded.verify("dev-rotate-1", tokenV2)).toBe(true);

      // Unpaired peer node still verifies valid cluster ndt2 tokens for failover
      const peerRegistry = new DeviceRegistry(path.join(dir, "peer-devices.json"), clusterKey);
      expect(await peerRegistry.verify("dev-rotate-1", tokenV2)).toBe(true);
    });
  });

  describe("4. AgentWorkerManager reload/rollback atomicity & drainAndStop timer guard", () => {
    function makeFakeProcess() {
      const ee = new EventEmitter() as EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        killed: boolean;
        connected: boolean;
        disconnect: ReturnType<typeof vi.fn<() => void>>;
        kill: ReturnType<typeof vi.fn<() => boolean>>;
      };
      ee.pid = 99999;
      ee.exitCode = null;
      ee.signalCode = null;
      ee.killed = false;
      ee.connected = true;
      ee.disconnect = vi.fn(() => {
        ee.connected = false;
      });
      ee.kill = vi.fn(() => {
        ee.killed = true;
        ee.exitCode = 0;
        ee.emit("exit", 0, null);
        return true;
      });
      return ee;
    }

    it("preserves previous active worker and terminates candidate if markLastGood() throws during reload/rollback", async () => {
      const prevProc = makeFakeProcess();
      const candProc = makeFakeProcess();
      const releasePrev = { id: "rel-prev", dir: "/tmp/prev", main: "/tmp/prev/main.js", createdAt: "2026-12-14T00:00:00Z" };
      const releaseCand = { id: "rel-cand", dir: "/tmp/cand", main: "/tmp/cand/main.js", createdAt: "2026-12-14T00:01:00Z" };

      const fakeReleaseManager = {
        runTypecheck: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
        createSnapshot: vi.fn(async () => releaseCand),
        getPreviousGood: vi.fn(async () => releaseCand),
        markLastGood: vi.fn(async () => {
          throw new Error("disk full on state write");
        })
      };

      const mgr = new AgentWorkerManager(
        "/tmp/fake-root",
        [34201, 34202],
        fakeReleaseManager as unknown as ReleaseManager,
        5_000
      );

      const internals = mgr as unknown as {
        active: unknown;
        startWorker: ReturnType<typeof vi.fn>;
        waitHealthy: ReturnType<typeof vi.fn>;
        forceKillWorkerTree: ReturnType<typeof vi.fn>;
        waitForWorkerExit: ReturnType<typeof vi.fn>;
      };

      const prevWorker = {
        ...releasePrev,
        port: 34201,
        authToken: "t1",
        process: prevProc,
        inFlight: 0,
        draining: false,
        stopping: false,
        plannedStop: false
      };
      const candWorker = {
        ...releaseCand,
        port: 34202,
        authToken: "t2",
        process: candProc,
        inFlight: 0,
        draining: false,
        stopping: false,
        plannedStop: false
      };

      internals.active = prevWorker;
      internals.startWorker = vi.fn(() => candWorker);
      internals.waitHealthy = vi.fn(async () => true);
      internals.forceKillWorkerTree = vi.fn(async (w: { process: ReturnType<typeof makeFakeProcess> }) => {
        w.process.kill();
      });
      internals.waitForWorkerExit = vi.fn(async () => true);

      // Reload failure during markLastGood must keep prevWorker active and kill candidate
      await expect(mgr.reload()).rejects.toThrow("disk full on state write");
      expect(mgr.status().active?.id).toBe("rel-prev");
      expect(internals.forceKillWorkerTree).toHaveBeenCalledWith(candWorker);
      expect(prevWorker.draining).toBe(false);

      // Same atomicity guarantee for rollback
      const candProc2 = makeFakeProcess();
      const candWorker2 = { ...candWorker, process: candProc2, plannedStop: false };
      internals.startWorker = vi.fn(() => candWorker2);
      internals.forceKillWorkerTree.mockClear();

      await expect(mgr.rollback()).rejects.toThrow("disk full on state write");
      expect(mgr.status().active?.id).toBe("rel-prev");
      expect(internals.forceKillWorkerTree).toHaveBeenCalledWith(candWorker2);
      expect(prevWorker.draining).toBe(false);
    });

    it("guards drainAndStop against double-signaling on concurrent clearDrainingOnPort and cleans up on exit", async () => {
      const proc = makeFakeProcess();
      const mgr = new AgentWorkerManager("/tmp/fake-root", [34201, 34202], undefined, 60_000);
      const internals = mgr as unknown as {
        drainAndStop: (w: unknown) => void;
        clearDrainingOnPort: (port: number) => Promise<void>;
        requestGracefulStop: ReturnType<typeof vi.fn>;
        waitForWorkerExit: ReturnType<typeof vi.fn>;
      };

      const gracefulSpy = vi.fn();
      internals.requestGracefulStop = gracefulSpy;
      internals.waitForWorkerExit = vi.fn(async () => {
        proc.exitCode = 0;
        proc.emit("exit", 0, null);
        return true;
      });

      const worker = {
        id: "w-drain-1",
        dir: "/tmp/d",
        main: "/tmp/d/main.js",
        createdAt: "2026-12-14T00:00:00Z",
        port: 34201,
        authToken: "tok",
        process: proc,
        inFlight: 2,
        draining: false,
        stopping: false,
        plannedStop: false
      };

      internals.drainAndStop(worker);
      expect(mgr.status().draining).toHaveLength(1);

      // Concurrent clearDrainingOnPort calls must signal graceful stop at most once
      await Promise.all([internals.clearDrainingOnPort(34201), internals.clearDrainingOnPort(34201)]);
      expect(gracefulSpy).toHaveBeenCalledTimes(1);
      expect(mgr.status().draining).toHaveLength(0);
    });
  });

  describe("5. ReleaseManager must not promote stale dist/ on timeout", () => {
    it("fails runTypecheck and createSnapshot cleanly when tsc times out even if prebuilt dist/ exists", async () => {
      const root = await makeTempDir("nomsod-r2-relmgr-");
      await fs.mkdir(path.join(root, "src", "gateway"), { recursive: true });
      await fs.mkdir(path.join(root, "dist", "gateway"), { recursive: true });
      await fs.mkdir(path.join(root, "node_modules", "typescript", "bin"), { recursive: true });

      await fs.writeFile(path.join(root, "src", "gateway", "main.ts"), "export const v = 2;\n", "utf8");
      await fs.writeFile(path.join(root, "dist", "gateway", "main.js"), "export const v = 1; // STALE\n", "utf8");
      await fs.writeFile(path.join(root, "package.json"), '{"name":"test","version":"0.1.0"}\n', "utf8");
      await fs.writeFile(path.join(root, "package-lock.json"), '{"name":"test","version":"0.1.0"}\n', "utf8");
      await fs.writeFile(path.join(root, "tsconfig.json"), "{}\n", "utf8");
      await fs.writeFile(path.join(root, "tsconfig.build.json"), "{}\n", "utf8");
      await fs.writeFile(path.join(root, "VERSION"), "0.1.0\n", "utf8");

      // Fake tsc that sleeps for 30s so short timeout triggers deterministically
      await fs.writeFile(
        path.join(root, "node_modules", "typescript", "bin", "tsc"),
        "setTimeout(() => {}, 30000);\n",
        "utf8"
      );

      const rm = new ReleaseManager(root, {
        entryRelativePath: path.join("src", "gateway", "main.ts")
      });
      await rm.initialize();

      const tc = await rm.runTypecheck(250);
      expect(tc.ok).toBe(false);
      expect(tc.timedOut).toBe(true);

      // Directly invoke buildSnapshot with short timeout to verify it throws instead of copying stale dist
      const snapDir = path.join(root, "data", "releases", "snap-timeout");
      await fs.mkdir(snapDir, { recursive: true });
      await fs.writeFile(path.join(snapDir, "tsconfig.build.json"), "{}\n", "utf8");
      const internals = rm as unknown as {
        buildSnapshot: (dir: string, timeoutMs?: number) => Promise<void>;
      };
      await expect(internals.buildSnapshot(snapDir, 250)).rejects.toThrow(/timed out/i);
      await expect(fs.access(path.join(snapDir, "dist", "gateway", "main.js"))).rejects.toThrow();
    }, 15_000);
  });

  describe("6. Support Auto-Updater Ed25519 verification & Shell Env allowlist", () => {
    it("verifies Ed25519 signatures on support manifests and blocks unsigned/tampered updates before download", async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" }
      });

      const baseManifest = {
        version: "0.9.9",
        platform: "windows",
        kind: "support-agent",
        url: "https://mcp.nomsod.net/releases/0.9.9/nomsod-support-windows-0.9.9.zip",
        sha256: "a".repeat(64)
      };

      // Unsigned manifest rejected
      expect(verifySupportManifestSignature(baseManifest, publicKey).ok).toBe(false);

      // Properly signed manifest accepted
      const canonical = canonicalizeSupportManifest(baseManifest);
      const sig = crypto.sign(null, Buffer.from(canonical, "utf8"), privateKey).toString("base64");
      const signedManifest = { ...baseManifest, signatureAlg: "ed25519", signature: sig };
      expect(verifySupportManifestSignature(signedManifest, publicKey)).toEqual({ ok: true });

      // Tampered manifest rejected
      expect(
        verifySupportManifestSignature({ ...signedManifest, sha256: "b".repeat(64) }, publicKey).ok
      ).toBe(false);

      // runSupportAutoUpdateCheck refuses to download zip when manifest signature is missing/invalid
      if (process.platform === "win32") {
        const workDir = await makeTempDir("nomsod-r2-support-upd-");
        const requestedUrls: string[] = [];
        const mockFetch = (async (input: unknown) => {
          const urlStr = String(input);
          requestedUrls.push(urlStr);
          if (urlStr.endsWith("/releases/latest/support-windows.json")) {
            return new Response(JSON.stringify(baseManifest), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response("unexpected download", { status: 500 });
        }) as typeof fetch;

        const state = { updateInProgress: false };
        await runSupportAutoUpdateCheck(
          {
            version: "0.4.0",
            workDir,
            isSupervised: true,
            sessionType: "interactive",
            jobManager: { listJobs: () => [] } as unknown as Parameters<typeof runSupportAutoUpdateCheck>[0]["jobManager"],
            getWsUrl: () => "wss://mcp.nomsod.net/agent",
            getPersistent: () => true,
            getSupportToken: () => "gst_test",
            getTaskName: () => undefined,
            isStopping: () => false,
            isSelfDestructStarted: () => false,
            getActiveRequests: () => 0,
            writeSupportStatus: () => {},
            shutdownGracefully: async () => {},
            publicKeyPem: publicKey,
            fetchImpl: mockFetch
          },
          state
        );

        expect(requestedUrls).toEqual(["https://mcp.nomsod.net/releases/latest/support-windows.json"]);
        expect(state.updateInProgress).toBe(false);
      }
    });

    it("uses an explicit benign allowlist for NOMSOD_* env vars in buildScrubbedShellEnv", () => {
      expect(ALLOWED_BENIGN_NOMSOD_ENV_KEYS.has("NOMSOD_GATEWAY_PORT")).toBe(true);

      // Unlisted NOMSOD_* vars (even without KEY/SECRET/TOKEN suffix) are stripped by default
      expect(isSensitiveNomsodEnvKey("NOMSOD_INTERNAL_COOKIE")).toBe(true);
      expect(isSensitiveNomsodEnvKey("NOMSOD_SESSION_DATA")).toBe(true);
      expect(isSensitiveNomsodEnvKey("NOMSOD_AGENT_WORKER_AUTH")).toBe(true);
      expect(isSensitiveNomsodEnvKey("NOMSOD_TUNNEL_ID")).toBe(true);

      // Benign allowlisted NOMSOD_* vars and non-NOMSOD user vars are preserved
      expect(isSensitiveNomsodEnvKey("NOMSOD_GATEWAY_PORT")).toBe(false);
      expect(isSensitiveNomsodEnvKey("NOMSOD_CLUSTER_ID")).toBe(false);
      expect(isSensitiveNomsodEnvKey("GITHUB_TOKEN")).toBe(false);

      const scrubbed = buildScrubbedShellEnv(
        {
          PATH: "/usr/bin",
          GITHUB_TOKEN: "ghp_user",
          NOMSOD_GATEWAY_PORT: "34100",
          NOMSOD_CLUSTER_ID: "nomsod-main",
          NOMSOD_INTERNAL_COOKIE: "cookie-val",
          NOMSOD_UNKNOWN_FUTURE_VAR: "should-strip"
        },
        { NO_COLOR: "1" }
      );
      expect(scrubbed.PATH).toBe("/usr/bin");
      expect(scrubbed.GITHUB_TOKEN).toBe("ghp_user");
      expect(scrubbed.NOMSOD_GATEWAY_PORT).toBe("34100");
      expect(scrubbed.NOMSOD_CLUSTER_ID).toBe("nomsod-main");
      expect(scrubbed.NO_COLOR).toBe("1");
      expect(scrubbed.NOMSOD_INTERNAL_COOKIE).toBeUndefined();
      expect(scrubbed.NOMSOD_UNKNOWN_FUTURE_VAR).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 7. OAuth revocation peer sync pagination (> 1 MiB safety)
  // -------------------------------------------------------------------------
  describe("7. OAuth revocation peer sync pagination", () => {
    it("slices deterministically, clamps oversized limit to max page size, and keeps each page well under 1 MiB", () => {
      const all: Record<string, number> = {};
      const exp = Date.now() + 60_000;
      for (let i = 0; i < 6_200; i++) {
        const key = crypto.createHash("sha256").update(`tok-${i}`).digest("hex");
        all[key] = exp + i;
      }

      const page1 = sliceOAuthRevocationPage(all, 0, 999_999);
      expect(page1.limit).toBe(OAUTH_REVOCATION_MAX_PAGE_LIMIT);
      expect(page1.total).toBe(6_200);
      expect(page1.offset).toBe(0);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextOffset).toBe(OAUTH_REVOCATION_MAX_PAGE_LIMIT);
      expect(Object.keys(page1.revocations)).toHaveLength(OAUTH_REVOCATION_MAX_PAGE_LIMIT);
      expect(Buffer.byteLength(JSON.stringify(page1), "utf8")).toBeLessThan(1024 * 1024);

      const page2 = sliceOAuthRevocationPage(all, page1.nextOffset, 999_999);
      expect(page2.offset).toBe(OAUTH_REVOCATION_MAX_PAGE_LIMIT);
      expect(page2.hasMore).toBe(false);
      expect(page2.nextOffset).toBeNull();
      expect(Object.keys(page2.revocations)).toHaveLength(1_200);

      const merged = { ...page1.revocations, ...page2.revocations };
      expect(Object.keys(merged)).toHaveLength(6_200);
    });

    it("pulls multi-page revocations from a peer until convergence and handles legacy unpaginated peers", async () => {
      const remote: Record<string, number> = {};
      const exp = Date.now() + 60_000;
      for (let i = 0; i < 12; i++) {
        remote[`tok_${String(i).padStart(2, "0")}`] = exp + i;
      }

      const localMerged: Record<string, number> = {};
      const requestedPaths: string[] = [];
      const result = await pullOAuthRevocationsFromPeer({
        peer: "peer-a:34101",
        pageLimit: 5,
        peerJsonRequest: async (_peer, _method, pathname) => {
          requestedPaths.push(pathname);
          const url = new URL(pathname, "http://peer-a");
          const page = sliceOAuthRevocationPage(
            remote,
            url.searchParams.get("offset") ?? undefined,
            url.searchParams.get("limit") ?? undefined
          );
          return { status: 200, json: { ok: true, ...page } };
        },
        mergeRevokedTokens: async revocations => {
          const entries = Object.entries(revocations as Record<string, number>);
          for (const [k, v] of entries) {
            localMerged[k] = v;
          }
          return entries.length;
        }
      });

      expect(result).toEqual({ pagesFetched: 3, applied: 12, truncated: false });
      expect(requestedPaths).toEqual([
        "/internal/oauth/revocations?offset=0&limit=5",
        "/internal/oauth/revocations?offset=5&limit=5",
        "/internal/oauth/revocations?offset=10&limit=5"
      ]);
      expect(localMerged).toEqual(remote);

      // Legacy peer (no hasMore / nextOffset fields) finishes in 1 request
      const legacyMerged: Record<string, number> = {};
      const legacyResult = await pullOAuthRevocationsFromPeer({
        peer: "legacy-peer:34101",
        peerJsonRequest: async () => ({
          status: 200,
          json: { ok: true, revocations: { legacy_tok: exp } }
        }),
        mergeRevokedTokens: async revocations => {
          Object.assign(legacyMerged, revocations as Record<string, number>);
          return 1;
        }
      });
      expect(legacyResult).toEqual({ pagesFetched: 1, applied: 1, truncated: false });
      expect(legacyMerged).toEqual({ legacy_tok: exp });
    });
  });
});

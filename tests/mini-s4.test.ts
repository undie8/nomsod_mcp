import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { createMiniAdminRpcHandler, type MiniDeviceInvoker } from "../src/mini/admin-rpc.js";
import { HashChainedAuditLog } from "../src/mini/audit-log.js";
import { JwksCache, type JwkKeyEntry } from "../src/mini/jwt-jwks.js";
import type { MiniDnsLookup } from "../src/mini/mini-ssrf.js";
import { MiniServer } from "../src/mini/server.js";
import {
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  generateAdminRpcKeyPair,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  parseAdminRpcPublicKeyring,
  signAdminRpcRequest,
  signAdminRpcResponse,
  verifyAdminRpcResponse
} from "../src/shared/mini-admin-crypto.js";
import { MINI_ADMIN_RPC_HEADERS, MINI_ADMIN_RPC_MAX_TIMEOUT_MS } from "../src/shared/mini-contracts.js";
import type { MiniActorId } from "../src/shared/mini-types.js";
import { sanitizeMainNextPath, WorkersLauncherProbeCache } from "../src/supervisor/dashboard-launcher.js";
import { MAIN_MINI_PROXY_CLIENT_SCRIPT } from "../src/supervisor/dashboard-mini-proxy-client.js";
import { ClusterDashboard } from "../src/supervisor/dashboard.js";
import {
  MiniFederationService,
  selectScopedMainDevices
} from "../src/supervisor/mini-federation.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";

const MINI_ORIGIN = "https://mini.nomsod.net";
const ADMIN_ORIGIN = "https://admin-mini.nomsod.net";
const MINI_HOST = "mini.nomsod.net";
const ADMIN_EMAIL = "owner@example.com";

const tempDirs: string[] = [];
const miniServers: MiniServer[] = [];
const httpServers: http.Server[] = [];

afterEach(async () => {
  while (miniServers.length > 0) {
    await miniServers.pop()!.close().catch(() => undefined);
  }
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEmptyJwks(): JwksCache {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as JwkKeyEntry), kid: "unused", use: "sig", alg: "RS256" };
  return new JwksCache({
    jwksUrl: "https://jwks.example.test/keys",
    fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })
  });
}

function rawHttp(params: {
  port: number;
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer; text: string }> {
  return new Promise((resolve, reject) => {
    const buf = params.body === undefined ? undefined : Buffer.isBuffer(params.body) ? params.body : Buffer.from(params.body, "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        method: params.method,
        path: params.path,
        headers: {
          ...(params.headers ?? {}),
          ...(buf ? { "content-length": String(buf.byteLength) } : {})
        }
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string)));
        res.once("end", () => {
          const rawBody = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, rawBody, text: rawBody.toString("utf8") });
        });
        res.once("error", reject);
      }
    );
    req.once("error", reject);
    if (buf) req.write(buf);
    req.end();
  });
}

async function startMiniWithAdminRpc(opts: {
  dataDir: string;
  clientPublicKeys: Record<string, string>;
  serverKeyId?: string;
  serverPrivateKeyPem: string;
  cfAccessServiceToken?: { clientId: string; clientSecret: string };
  maxBodyBytes?: number;
  preAuthMaxPerMin?: number;
  postAuthMaxPerMin?: number;
  now?: () => number;
  invokeDevice?: MiniDeviceInvoker;
  relayLookupHost?: MiniDnsLookup;
}) {
  const server = await MiniServer.create({
    dataDir: opts.dataDir,
    bindHost: "127.0.0.1",
    port: 0,
    miniPublicUrl: MINI_ORIGIN,
    adminMiniPublicUrl: ADMIN_ORIGIN,
    googleClientId: "test-google-client-id.apps.googleusercontent.com",
    googleClientSecret: "test-google-client-secret-value",
    adminEmails: [ADMIN_EMAIL],
    adminSessionSecret: "s".repeat(48),
    cfTeamDomain: "nomsod-test.cloudflareaccess.com",
    cfAccessAud: "cf-access-audience-tag-0123456789abcdef",
    googleJwks: makeEmptyJwks(),
    cfAccessJwks: makeEmptyJwks(),
    onAdminRpcRequest: createMiniAdminRpcHandler({
      clientPublicKeys: opts.clientPublicKeys,
      serverKeyId: opts.serverKeyId ?? "srv-k1",
      serverPrivateKey: opts.serverPrivateKeyPem,
      cfAccessServiceToken: opts.cfAccessServiceToken,
      maxBodyBytes: opts.maxBodyBytes,
      preAuthMaxPerMin: opts.preAuthMaxPerMin,
      postAuthMaxPerMin: opts.postAuthMaxPerMin,
      now: opts.now,
      invokeDevice: opts.invokeDevice,
      relayLookupHost: opts.relayLookupHost
    })
  });
  const bound = await server.start();
  miniServers.push(server);
  return { server, port: bound.port };
}

async function startMainHarness(opts?: {
  miniFederation?: MiniFederationService;
  listDevices?: () => Array<{
    deviceId: string;
    displayName: string;
    platform: string;
    arch: string;
    version?: string;
    online: boolean;
    deviceKind?: "core" | "ssh" | "support" | "mini";
    isMiniNode?: boolean;
  }>;
  workersTargets?: () => string[];
  workersProbeFn?: (url: string, token: string, signal: AbortSignal) => Promise<{
    online: boolean;
    readyAccounts: number;
    idleAccounts: number;
  }>;
  workersProbeTimeoutMs?: number;
  meshNodes?: Array<{
    deviceId: string;
    hostname: string;
    platform: string;
    tailscaleIp: string;
    lanIps: string[];
    sshUser: string;
    sshPort: number;
    revoked: boolean;
    updatedAtMs: number;
  }>;
}) {
  const dir = await makeTempDir("nomsod-s4-main-");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as JwkKeyEntry), kid: "g1", use: "sig", alg: "RS256" };
  let capturedNonce = "";
  const fakeFetch: typeof fetch = async input => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (u.includes("oauth2.googleapis.com/token")) {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "g1" })).toString("base64url");
      const nowSec = Math.floor(Date.now() / 1000);
      const p = Buffer.from(
        JSON.stringify({
          iss: "https://accounts.google.com",
          aud: "main-google-client-id",
          sub: "google-sub-owner",
          email: ADMIN_EMAIL,
          email_verified: true,
          nonce: capturedNonce,
          iat: nowSec,
          exp: nowSec + 3600
        })
      ).toString("base64url");
      const sig = cryptoSign("RSA-SHA256", Buffer.from(`${h}.${p}`, "ascii"), privateKey).toString("base64url");
      return new Response(JSON.stringify({ id_token: `${h}.${p}.${sig}`, access_token: "unused" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const store = new OAuthStore(path.join(dir, "oauth.json"));
  await store.load();
  const profileStore = new ClusterProfileStore({ rootDir: dir, nodeName: "Undie" });
  const sessionStore = new ClusterSessionStore({ rootDir: dir, nodeName: "Undie" });
  const memoryStore = new ClusterMemoryStore({ rootDir: dir, nodeName: "Undie" });
  const sshMeshStore = new ClusterSshMeshStore({
    rootDir: dir,
    nodeName: "Undie",
    clusterId: "main-cluster",
    clusterKey: "cluster-key-123456",
    resolvePeers: async () => [],
    enabled: false
  });
  await Promise.all([profileStore.initialize(), sessionStore.initialize(), memoryStore.initialize(), sshMeshStore.initialize()]);
  if (opts?.meshNodes) {
    vi.spyOn(sshMeshStore, "listDedupedNodes").mockReturnValue(opts.meshNodes as never);
  }

  let baseUrl = "";
  let oauth!: OAuthService;
  let dashboard!: ClusterDashboard;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", baseUrl);
    if (await oauth.handle(req, res, url)) return;
    if (await dashboard.handle(req, res, url)) return;
    res.writeHead(404);
    res.end("not_found");
  });
  httpServers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("bind failed");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  oauth = new OAuthService(baseUrl, "main-owner-secret", store, {
    googleAuth: {
      clientId: "main-google-client-id",
      clientSecret: "main-google-secret",
      allowedEmails: [ADMIN_EMAIL]
    },
    fetchImpl: fakeFetch
  });

  dashboard = new ClusterDashboard({
    oauth,
    nodeName: "Undie",
    clusterId: "main-cluster",
    version: "0.4.147",
    publicBaseUrl: baseUrl,
    miniFederation: opts?.miniFederation,
    adminMiniPublicUrl: ADMIN_ORIGIN,
    workersTargets: opts?.workersTargets,
    workersProbeFn: opts?.workersProbeFn,
    workersProbeTimeoutMs: opts?.workersProbeTimeoutMs,
    listDevices:
      opts?.listDevices ??
      (() => [
        { deviceId: "core-1", displayName: "Undie", platform: "win32", arch: "x64", version: "0.4.147", online: true }
      ]),
    isTunnelReady: () => true,
    isRuntimeAlive: () => true,
    profileStore,
    sessionStore,
    memoryStore,
    sshMeshStore
  });

  const signIn = async (nextQuery?: string): Promise<{ cookie: string; redirectLocation: string }> => {
    const loginPath = nextQuery ? `/dashboard/login?next=${encodeURIComponent(nextQuery)}` : "/dashboard/login";
    const loginRes = await fetch(`${baseUrl}${loginPath}`, { redirect: "manual" });
    const googleLoc = new URL(loginRes.headers.get("location")!);
    const gState = googleLoc.searchParams.get("state")!;
    capturedNonce = googleLoc.searchParams.get("nonce")!;
    const bindCookie = (loginRes.headers.get("set-cookie") || "").split(";")[0]!;
    const cbRes = await fetch(`${baseUrl}/oauth/google/callback?code=ok&state=${encodeURIComponent(gState)}`, {
      headers: { cookie: bindCookie },
      redirect: "manual"
    });
    const setCookies = cbRes.headers.getSetCookie ? cbRes.headers.getSetCookie() : [cbRes.headers.get("set-cookie") || ""];
    const dashCookie = setCookies.find(c => c.startsWith("nomsod_dash="))!.split(";")[0]!;
    return { cookie: dashCookie, redirectLocation: cbRes.headers.get("location") || "" };
  };

  return { baseUrl, signIn };
}

describe("Slice S4 — Admin RPC Ed25519 crypto, replay persistence & limits", () => {
  it("supports PEM/base64url keyrings, multi-keyId rotation, raw-body tamper rejection, ±30s skew, and signed responses", async () => {
    const k1 = generateAdminRpcKeyPair();
    const k2 = generateAdminRpcKeyPair();
    const kUnknown = generateAdminRpcKeyPair();
    const srvKey = generateAdminRpcKeyPair();

    // Key import & keyring parsing formats (JSON PEM + CSV raw base64url)
    expect(importEd25519PrivateKey(k1.privateKeyRawBase64Url).asymmetricKeyType).toBe("ed25519");
    expect(importEd25519PublicKey(k1.publicKeyRawBase64Url).asymmetricKeyType).toBe("ed25519");
    expect(parseAdminRpcPublicKeyring(`k1=${k1.publicKeyRawBase64Url},k2=${k2.publicKeyRawBase64Url}`).size).toBe(2);
    expect(parseAdminRpcPublicKeyring(JSON.stringify({ k1: k1.publicKeyPem })).size).toBe(1);

    let nowMs = 1_797_150_000_000;
    const dataDir = await makeTempDir("nomsod-s4-crypto-");
    const { port } = await startMiniWithAdminRpc({
      dataDir,
      clientPublicKeys: { k1: k1.publicKeyPem, k2: k2.publicKeyRawBase64Url },
      serverKeyId: "srv-k1",
      serverPrivateKeyPem: srvKey.privateKeyPem,
      now: () => nowMs
    });

    const fedK1 = new MiniFederationService({
      miniBaseUrl: `http://127.0.0.1:${port}`,
      hostHeaderOverride: MINI_HOST,
      clientKeyId: "k1",
      clientPrivateKey: k1.privateKeyPem,
      serverPublicKeys: { "srv-k1": srvKey.publicKeyPem },
      now: () => nowMs
    });
    const fedK2 = new MiniFederationService({
      miniBaseUrl: `http://127.0.0.1:${port}`,
      hostHeaderOverride: MINI_HOST,
      clientKeyId: "k2",
      clientPrivateKey: k2.privateKeyRawBase64Url,
      serverPublicKeys: { "srv-k1": srvKey.publicKeyRawBase64Url },
      now: () => nowMs
    });
    expect(await fedK1.listUsers(ADMIN_EMAIL)).toEqual([]);
    expect(await fedK2.listUsers(ADMIN_EMAIL)).toEqual([]);

    // Tampered whitespace byte after signing is rejected BEFORE JSON.parse
    const origBody = Buffer.from(JSON.stringify({ op: "mini.admin.list_users", claimedActorEmail: ADMIN_EMAIL, params: {} }));
    const signedTamper = signAdminRpcRequest({
      method: "POST",
      path: "/admin-rpc",
      host: MINI_HOST,
      keyId: "k1",
      privateKey: k1.privateKey,
      rawBody: origBody,
      tsMs: nowMs
    });
    const tamperRes = await rawHttp({
      port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...signedTamper.headers, host: MINI_HOST, "content-type": "application/json" },
      body: Buffer.concat([origBody, Buffer.from(" ")])
    });
    expect(tamperRes.status).toBe(401);
    expect(JSON.parse(tamperRes.text).error).toBe("signature_verification_failed");

    // Clock skew > 30s rejected both past and future
    for (const delta of [-30_001, 30_001]) {
      const skewed = signAdminRpcRequest({
        method: "POST",
        path: "/admin-rpc",
        host: MINI_HOST,
        keyId: "k1",
        privateKey: k1.privateKey,
        rawBody: origBody,
        tsMs: nowMs + delta
      });
      const r = await rawHttp({
        port,
        method: "POST",
        path: "/admin-rpc",
        headers: { ...skewed.headers, host: MINI_HOST },
        body: origBody
      });
      expect(r.status).toBe(401);
      expect(JSON.parse(r.text).error).toBe("timestamp_out_of_range");
    }

    // Unknown keyId rejected
    const unknownSigned = signAdminRpcRequest({
      method: "POST",
      path: "/admin-rpc",
      host: MINI_HOST,
      keyId: "k3",
      privateKey: kUnknown.privateKey,
      rawBody: origBody,
      tsMs: nowMs
    });
    const unknownRes = await rawHttp({
      port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...unknownSigned.headers, host: MINI_HOST },
      body: origBody
    });
    expect(unknownRes.status).toBe(401);
    expect(JSON.parse(unknownRes.text).error).toBe("unknown_key_id");

    // Short nonce rejected
    const shortRes = await rawHttp({
      port,
      method: "POST",
      path: "/admin-rpc",
      headers: {
        ...signedTamper.headers,
        [MINI_ADMIN_RPC_HEADERS.NONCE]: "short-nonce",
        host: MINI_HOST
      },
      body: origBody
    });
    expect(shortRes.status).toBe(401);
    expect(JSON.parse(shortRes.text).error).toBe("invalid_nonce");

    // Signed response tamper and reqNonce mismatch caught
    const signedResp = signAdminRpcResponse({
      keyId: "srv-k1",
      privateKey: srvKey.privateKey,
      reqNonce: signedTamper.nonce,
      payload: { ok: true, result: { users: [] } },
      tsMs: nowMs
    });
    const wrongNonce = verifyAdminRpcResponse({
      rawResponse: signedResp.serialized,
      expectedReqNonce: "different-nonce-value-0123456789",
      keyring: new Map([["srv-k1", srvKey.publicKey]]),
      nowMs
    });
    expect(wrongNonce).toEqual({ ok: false, code: "response_nonce_mismatch" });
    const tamperedEnv = JSON.stringify({ ...signedResp.envelope, payloadJson: '{"ok":true,"result":{"users":[1]}}' });
    const badSig = verifyAdminRpcResponse({
      rawResponse: tamperedEnv,
      expectedReqNonce: signedTamper.nonce,
      keyring: new Map([["srv-k1", srvKey.publicKey]]),
      nowMs
    });
    expect(badSig).toEqual({ ok: false, code: "server_signature_verification_failed" });

    // Query params rejected
    const queryRes = await rawHttp({
      port,
      method: "POST",
      path: "/admin-rpc?token=leak",
      headers: { ...signedTamper.headers, host: MINI_HOST },
      body: origBody
    });
    expect(queryRes.status).toBe(400);
    expect(JSON.parse(queryRes.text).error).toBe("query_params_forbidden");
    nowMs += 1_000;
  });

  it("persists (keyId, nonce) replays across restart and enforces CF Access service token, 1 MB cap, and split rate limits", async () => {
    const clientKey = generateAdminRpcKeyPair();
    const srvKey = generateAdminRpcKeyPair();
    const dataDir = await makeTempDir("nomsod-s4-replay-");
    const nowMs = 1_797_160_000_000;
    const cfToken = { clientId: "cf-id-abc", clientSecret: "cf-secret-xyz-999" };

    const first = await startMiniWithAdminRpc({
      dataDir,
      clientPublicKeys: { k1: clientKey.publicKeyPem },
      serverPrivateKeyPem: srvKey.privateKeyPem,
      cfAccessServiceToken: cfToken,
      maxBodyBytes: 1_024,
      preAuthMaxPerMin: 10,
      postAuthMaxPerMin: 2,
      now: () => nowMs
    });

    const body = Buffer.from(JSON.stringify({ op: "mini.admin.list_users", claimedActorEmail: ADMIN_EMAIL, params: {} }));
    const signed = signAdminRpcRequest({
      method: "POST",
      path: "/admin-rpc",
      host: MINI_HOST,
      keyId: "k1",
      privateKey: clientKey.privateKey,
      rawBody: body,
      tsMs: nowMs
    });

    // Missing CF service token blocked with 403
    const noCf = await rawHttp({
      port: first.port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...signed.headers, host: MINI_HOST },
      body
    });
    expect(noCf.status).toBe(403);
    expect(JSON.parse(noCf.text).error).toBe("cf_service_token_required");

    const cfHeaders = {
      [CF_ACCESS_CLIENT_ID_HEADER]: cfToken.clientId,
      [CF_ACCESS_CLIENT_SECRET_HEADER]: cfToken.clientSecret
    };

    // First valid call passes
    const ok1 = await rawHttp({
      port: first.port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...signed.headers, ...cfHeaders, host: MINI_HOST },
      body
    });
    expect(ok1.status).toBe(200);

    // Same-process replay rejected
    const replay1 = await rawHttp({
      port: first.port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...signed.headers, ...cfHeaders, host: MINI_HOST },
      body
    });
    expect(replay1.status).toBe(401);
    expect(JSON.parse(replay1.text).error).toBe("nonce_replayed");

    // Restart MiniServer pointing at same dataDir — replay MUST still be blocked
    await first.server.close();
    miniServers.pop();
    const second = await startMiniWithAdminRpc({
      dataDir,
      clientPublicKeys: { k1: clientKey.publicKeyPem },
      serverPrivateKeyPem: srvKey.privateKeyPem,
      cfAccessServiceToken: cfToken,
      maxBodyBytes: 1_024,
      preAuthMaxPerMin: 5,
      postAuthMaxPerMin: 1,
      now: () => nowMs + 1_000
    });

    const replayAfterRestart = await rawHttp({
      port: second.port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...signed.headers, ...cfHeaders, host: MINI_HOST },
      body
    });
    expect(replayAfterRestart.status).toBe(401);
    expect(JSON.parse(replayAfterRestart.text).error).toBe("nonce_replayed");

    // Oversized body rejected with 413 before signature check
    const big = Buffer.alloc(1_200, 0x61);
    const bigRes = await rawHttp({
      port: second.port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...cfHeaders, host: MINI_HOST },
      body: big
    });
    expect(bigRes.status).toBe(413);
    expect(JSON.parse(bigRes.text).error).toBe("payload_too_large");

    // Post-auth per-keyId rate limit (1/min)
    const fresh1 = signAdminRpcRequest({
      method: "POST",
      path: "/admin-rpc",
      host: MINI_HOST,
      keyId: "k1",
      privateKey: clientKey.privateKey,
      rawBody: body,
      tsMs: nowMs + 1_000
    });
    const fresh2 = await rawHttp({
      port: second.port,
      method: "POST",
      path: "/admin-rpc",
      headers: { ...fresh1.headers, ...cfHeaders, host: MINI_HOST },
      body
    });
    expect(fresh2.status).toBe(429);
    expect(JSON.parse(fresh2.text).error).toBe("key_rate_limited");
  });
});

describe("Slice S4 — Full Admin RPC ops, downgrade-only mode, streaming export & audit chain", () => {
  it("enforces ownership, downgrade-only accessMode, mini.invoke filtering & 85s timeout clamp, streaming export scrubbing, and audit mirroring", async () => {
    const clientKey = generateAdminRpcKeyPair();
    const srvKey = generateAdminRpcKeyPair();
    const dataDir = await makeTempDir("nomsod-s4-ops-");
    const nowMs = 1_797_170_000_000;
    const seenTimeouts: number[] = [];

    const { server, port } = await startMiniWithAdminRpc({
      dataDir,
      clientPublicKeys: { k1: clientKey.publicKeyPem },
      serverPrivateKeyPem: srvKey.privateKeyPem,
      now: () => nowMs,
      relayLookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
      invokeDevice: async input => {
        seenTimeouts.push(input.timeoutMs);
        return { echoed: input.method, args: input.args };
      }
    });

    const fed = new MiniFederationService({
      miniBaseUrl: `http://127.0.0.1:${port}`,
      hostHeaderOverride: MINI_HOST,
      clientKeyId: "k1",
      clientPrivateKey: clientKey.privateKeyPem,
      serverPublicKeys: { "srv-k1": srvKey.publicKeyPem },
      now: () => nowMs
    });

    const alice = await fed.createUserInvite(ADMIN_EMAIL, {
      email: "alice@example.com",
      displayName: "Alice",
      initialSlug: "home"
    });
    const bob = await fed.createUserInvite(ADMIN_EMAIL, {
      email: "bob@example.com",
      displayName: "Bob",
      initialSlug: "work"
    });

    // Activate Alice so cluster effectiveStatus === "active"
    await server.context.registry.completeVerifiedGoogleLogin({
      email: "alice@example.com",
      googleSub: "sub-alice",
      emailVerified: true,
      nowMs
    });
    const clusterId = alice.cluster.clusterId;
    const userId = alice.user.userId;

    // Seed tenant files (safe note + excluded secret)
    const clusterDir = path.join(server.context.tenantsRoot, clusterId);
    await fs.mkdir(path.join(clusterDir, "relays"), { recursive: true });
    await fs.writeFile(path.join(clusterDir, "AGENTS.md"), "# Alice Policy\n", "utf8");
    await fs.writeFile(path.join(clusterDir, "cluster-secrets.json"), JSON.stringify({ secret: "TOP_SECRET_VALUE" }), "utf8");
    await fs.writeFile(
      path.join(clusterDir, "relays", "hook1.json"),
      JSON.stringify({ id: "hook1", type: "webhook", name: "Hook", enabled: true, url: "https://internal.example/hook?token=secret123" }),
      "utf8"
    );

    // Owner/cluster mismatch returns 404
    await expect(
      fed.callOp("mini.admin.cluster_overview", ADMIN_EMAIL, { userId: bob.user.userId, clusterId })
    ).rejects.toMatchObject({ status: 404, code: "cluster_not_found" });

    // Owner enables managed mode so data-plane ops & invoke work
    await server.context.registry.setClusterAccessMode({
      userId,
      clusterId,
      callerKind: "owner",
      accessMode: "managed",
      nowMs
    });

    // Create enroll token + redeem active device
    const enroll = await fed.callOp<{ enrollToken: string }>("mini.admin.create_enroll_token", ADMIN_EMAIL, {
      userId,
      clusterId,
      label: "Laptop"
    });
    expect(enroll.enrollToken.startsWith("nme_")).toBe(true);
    const redeemed = await server.context.registry.redeemEnrollToken({
      plaintextToken: enroll.enrollToken,
      innerDeviceId: "dev_laptop_1",
      displayName: "Alice Laptop",
      platform: "darwin",
      nowMs
    });
    expect(redeemed.device.innerDeviceId).toBe("dev_laptop_1");

    // Cluster overview, policy, relay test (SSRF blocks 127.0.0.1), list_devices tagged mini
    const overview = await fed.callOp<{ cluster: { clusterId: string } }>("mini.admin.cluster_overview", ADMIN_EMAIL, {
      userId,
      clusterId
    });
    expect(overview.cluster.clusterId).toBe(clusterId);
    const policy = await fed.callOp<{ exists: boolean; content: string }>("mini.admin.cluster_get_policy", ADMIN_EMAIL, {
      userId,
      clusterId
    });
    expect(policy.exists).toBe(true);
    const relayTest = await fed.callOp<{ ok: boolean; errorClass?: string }>("mini.admin.cluster_test_relay", ADMIN_EMAIL, {
      userId,
      clusterId,
      id: "hook1"
    });
    expect(relayTest.ok).toBe(false);

    const listedDevices = await fed.callOp<{ devices: Array<{ deviceId: string; deviceKind: string; isMiniNode: boolean }> }>(
      "mini.list_devices",
      ADMIN_EMAIL
    );
    expect(listedDevices.devices).toHaveLength(1);
    expect(listedDevices.devices[0]).toMatchObject({
      deviceId: `${clusterId}:dev_laptop_1`,
      deviceKind: "mini",
      isMiniNode: true
    });

    // mini.invoke: forbidden methods rejected, timeout clamped to 85_000 ms
    for (const deniedMethod of ["windows.autologon", "agent.reload_runtime", "agent.rollback_runtime"]) {
      await expect(
        fed.callOp("mini.invoke", ADMIN_EMAIL, {
          wireDeviceId: `${clusterId}:dev_laptop_1`,
          method: deniedMethod,
          args: {}
        })
      ).rejects.toMatchObject({ status: 403, code: "agent_method_denied" });
    }
    const invokeRes = await fed.callOp<{ timeoutMs: number; output: { echoed: string } }>("mini.invoke", ADMIN_EMAIL, {
      wireDeviceId: `${clusterId}:dev_laptop_1`,
      method: "system.info",
      args: { brief: true },
      timeoutMs: 999_999
    });
    expect(invokeRes.timeoutMs).toBe(MINI_ADMIN_RPC_MAX_TIMEOUT_MS);
    expect(seenTimeouts).toEqual([MINI_ADMIN_RPC_MAX_TIMEOUT_MS]);
    expect(invokeRes.output.echoed).toBe("system.info");

    // Two-step signed streaming export
    const ticket = await fed.callOp<{ ticketId: string; downloadPath: string; filename: string }>(
      "mini.admin.create_export_ticket",
      ADMIN_EMAIL,
      { userId, clusterId }
    );
    expect(ticket.downloadPath).toBe(`/admin-rpc/exports/${ticket.ticketId}`);

    // Wrong actor email rejected with 403 (ticket remains unconsumed)
    const wrongActor = await fed.openExportStream(ticket.ticketId, "intruder@example.com");
    expect(wrongActor.status).toBe(403);
    wrongActor.stream.resume();

    // Valid actor streams valid gzip tar without cluster-secrets.json
    const validExport = await fed.openExportStream(ticket.ticketId, ADMIN_EMAIL);
    expect(validExport.status).toBe(200);
    const gzChunks: Buffer[] = [];
    for await (const chunk of validExport.stream) {
      gzChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    const tarText = gunzipSync(Buffer.concat(gzChunks)).toString("latin1");
    expect(tarText).toContain("AGENTS.md");
    expect(tarText).toContain("manifest.json");
    expect(tarText).not.toContain("cluster-secrets.json");
    expect(tarText).not.toContain("TOP_SECRET_VALUE");

    // Single-use replay rejected with 404
    const replayExport = await fed.openExportStream(ticket.ticketId, ADMIN_EMAIL);
    expect(replayExport.status).toBe(404);
    replayExport.stream.resume();

    // Downgrade-only accessMode: managed -> on-demand (4h) -> reject extension (8h) -> disabled -> reject upgrade
    await fed.setClusterAccessMode(ADMIN_EMAIL, { userId, clusterId, accessMode: "on-demand", ttlHours: 4 });
    await expect(
      fed.setClusterAccessMode(ADMIN_EMAIL, { userId, clusterId, accessMode: "on-demand", ttlHours: 8 })
    ).rejects.toMatchObject({ status: 403 });
    await fed.setClusterAccessMode(ADMIN_EMAIL, { userId, clusterId, accessMode: "disabled" });
    await expect(
      fed.setClusterAccessMode(ADMIN_EMAIL, { userId, clusterId, accessMode: "managed" })
    ).rejects.toMatchObject({ status: 403 });

    // Data-plane denied when disabled, containment still succeeds
    await expect(
      fed.callOp("mini.admin.cluster_overview", ADMIN_EMAIL, { userId, clusterId })
    ).rejects.toMatchObject({ status: 403, code: "access_mode_denied" });
    const quotaUpd = await fed.setClusterQuotas(ADMIN_EMAIL, { userId, clusterId, maxDevices: 5 });
    expect(quotaUpd.quotas.maxDevices).toBe(5);
    const revoked = await fed.revokeDevice(ADMIN_EMAIL, { userId, clusterId, innerDeviceId: "dev_laptop_1" });
    expect(revoked.status).toBe("revoked");

    // Verify adminRpc audit hash chain & secret redaction + owner-visible audit mirroring
    const adminRpcPath = path.join(dataDir, "audit", "admin-rpc.jsonl");
    const chainCheck = await HashChainedAuditLog.verifyFile(adminRpcPath);
    expect(chainCheck.ok).toBe(true);
    const adminRpcRaw = await fs.readFile(adminRpcPath, "utf8");
    expect(adminRpcRaw).toContain("main-ed25519");
    expect(adminRpcRaw).not.toContain(enroll.enrollToken);
    expect(adminRpcRaw).not.toContain(ticket.ticketId);

    const ownerAuditRaw = await fs.readFile(path.join(clusterDir, "audit", "owner-visible.jsonl"), "utf8");
    expect(ownerAuditRaw).toContain("mini.admin.cluster_overview");
    expect(ownerAuditRaw).toContain("mini.invoke");
    expect(ownerAuditRaw).toContain("export_download");
    expect(ownerAuditRaw).not.toContain(enroll.enrollToken);
    expect(ownerAuditRaw).not.toContain(ticket.ticketId);
  });
});

describe("Slice S4 — Home Launcher, plain-text /mini/* proxy & zero-diff core isolation", () => {
  it("renders non-blocking Home Launcher immediately, enforces Workers probe deadline/negative cache, validates ?next=, and preserves /main", async () => {
    expect(sanitizeMainNextPath("/mini/usr_1")).toBe("/mini/usr_1");
    expect(sanitizeMainNextPath("/main?tab=sessions")).toBe("/main?tab=sessions");
    expect(sanitizeMainNextPath("//evil.example")).toBe("/");
    expect(sanitizeMainNextPath("https://evil.example")).toBe("/");
    expect(sanitizeMainNextPath("/\\evil")).toBe("/");
    expect(sanitizeMainNextPath("/mini?ticketId=nmx_secret")).toBe("/");

    let workerCalls = 0;
    const probeCache = new WorkersLauncherProbeCache({
      timeoutMs: 80,
      negativeCacheMs: 10_000,
      probeFn: (_url, _token, signal) => {
        workerCalls += 1;
        return new Promise(resolve => {
          const t = setTimeout(() => resolve({ online: true, readyAccounts: 2, idleAccounts: 1 }), 2_000);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            resolve({ online: false, readyAccounts: 0, idleAccounts: 0 });
          });
        });
      }
    });
    const t0 = Date.now();
    const [w1, w2] = await Promise.all([
      probeCache.probe(["http://127.0.0.1:18771", "http://127.0.0.1:18772"], ""),
      probeCache.probe(["http://127.0.0.1:18771", "http://127.0.0.1:18772"], "")
    ]);
    expect(Date.now() - t0).toBeLessThan(600);
    expect(w1.state).toBe("offline");
    expect(w2.state).toBe("offline");
    expect(workerCalls).toBe(2); // single-flight deduplicated concurrent callers

    const w3 = await probeCache.probe(["http://127.0.0.1:18771", "http://127.0.0.1:18772"], "");
    expect(w3.cached).toBe(true);
    expect(workerCalls).toBe(2); // served from negative cache

    // Slow unresponding Mini HTTP server (to verify GET / never blocks on upstream probes)
    let miniHits = 0;
    const slowSrv = http.createServer((_req, res) => {
      miniHits += 1;
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(503);
          res.end();
        }
      }, 2_000);
    });
    httpServers.push(slowSrv);
    await new Promise<void>(resolve => slowSrv.listen(0, "127.0.0.1", () => resolve()));
    const slowPort = (slowSrv.address() as { port: number }).port;
    const ck = generateAdminRpcKeyPair();
    const sk = generateAdminRpcKeyPair();
    const slowFed = new MiniFederationService({
      miniBaseUrl: `http://127.0.0.1:${slowPort}`,
      clientKeyId: "k1",
      clientPrivateKey: ck.privateKeyPem,
      serverPublicKeys: { "srv-k1": sk.publicKeyPem },
      launcherTimeoutMs: 200,
      negativeCacheMs: 10_000
    });

    const main = await startMainHarness({
      miniFederation: slowFed,
      workersTargets: () => ["http://127.0.0.1:18771"],
      workersProbeTimeoutMs: 80,
      workersProbeFn: async (_u, _t, signal) =>
        new Promise(resolve => {
          signal.addEventListener("abort", () => resolve({ online: false, readyAccounts: 0, idleAccounts: 0 }));
        })
    });

    // Unauthenticated /mini passes safe nextPath into login link, and callback honors ?next=/mini
    const unauthMini = await (await fetch(`${main.baseUrl}/mini`)).text();
    expect(unauthMini).toContain("next=%2Fmini");
    const signedInMini = await main.signIn("/mini");
    expect(signedInMini.redirectLocation).toBe("/mini");
    const signedInDefault = await main.signIn();
    expect(signedInDefault.redirectLocation).toBe("/");

    // Authenticated GET / returns Home Launcher fast without hitting Mini or Workers inline
    const start = Date.now();
    const homeRes = await fetch(`${main.baseUrl}/`, { headers: { cookie: signedInDefault.cookie } });
    const homeElapsed = Date.now() - start;
    const homeHtml = await homeRes.text();
    expect(homeRes.status).toBe(200);
    expect(homeElapsed).toBeLessThan(300);
    expect(miniHits).toBe(0);
    expect(homeHtml).toContain("mainHomeLauncher");
    expect(homeHtml).toContain('href="/main"');
    expect(homeHtml).toContain('href="/workers"');
    expect(homeHtml).toContain('href="/mini"');
    expect(homeHtml).not.toContain("Open Mini Admin");
    expect(homeHtml).not.toMatch(/<[a-z][^>]*\sstyle=/i);
    expect(homeRes.headers.get("content-security-policy")).not.toContain("unsafe-inline");

    // Launcher mini probe returns offline gracefully and caches negatively
    const m1 = (await (
      await fetch(`${main.baseUrl}/dashboard/api/launcher/mini`, { headers: { cookie: signedInDefault.cookie } })
    ).json()) as { state: string; cached?: boolean };
    expect(m1.state).toBe("offline");
    const hitsAfterFirst = miniHits;
    const m2 = (await (
      await fetch(`${main.baseUrl}/dashboard/api/launcher/mini`, { headers: { cookie: signedInDefault.cookie } })
    ).json()) as { state: string; cached?: boolean };
    expect(m2.state).toBe("offline");
    expect(m2.cached).toBe(true);
    expect(miniHits).toBe(hitsAfterFirst);

    // /dashboard alias also serves 7-tab Main console
    const dashHtml = await (await fetch(`${main.baseUrl}/dashboard`, { headers: { cookie: signedInDefault.cookie } })).text();
    expect(dashHtml).toContain("cmdBackdrop");
  });

  it("serves plain-text /mini launcher, embedded 7-tab /mini/:u/:c console via signed admin-rpc, and returns 404 on Main-only routes", async () => {
    // Parse client script cleanly and assert no unsafe DOM sinks or native dialogs
    expect(() => new Function(MAIN_MINI_PROXY_CLIENT_SCRIPT)).not.toThrow();
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toContain("innerHTML");
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toContain("outerHTML");
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toContain("insertAdjacentHTML");
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toContain("document.write");
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toMatch(/[^a-zA-Z0-9_.]confirm\(/);
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toMatch(/[^a-zA-Z0-9_.]prompt\(/);
    expect(MAIN_MINI_PROXY_CLIENT_SCRIPT).not.toMatch(/[^a-zA-Z0-9_.]alert\(/);

    const clientKey = generateAdminRpcKeyPair();
    const srvKey = generateAdminRpcKeyPair();
    const dataDir = await makeTempDir("nomsod-s4-proxy-");
    const { port, server } = await startMiniWithAdminRpc({
      dataDir,
      clientPublicKeys: { k1: clientKey.publicKeyPem },
      serverPrivateKeyPem: srvKey.privateKeyPem
    });
    const fed = new MiniFederationService({
      miniBaseUrl: `http://127.0.0.1:${port}`,
      hostHeaderOverride: MINI_HOST,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      clientKeyId: "k1",
      clientPrivateKey: clientKey.privateKeyPem,
      serverPublicKeys: { "srv-k1": srvKey.publicKeyPem }
    });
    const main = await startMainHarness({ miniFederation: fed });
    const { cookie } = await main.signIn();

    // Unauthenticated API blocked with 401
    expect((await fetch(`${main.baseUrl}/mini/api/users`)).status).toBe(401);

    // Missing CSRF header blocked with 403; wrong content-type blocked with 415
    expect(
      (
        await fetch(`${main.baseUrl}/mini/api/users`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json", origin: main.baseUrl },
          body: JSON.stringify({})
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${main.baseUrl}/mini/api/users`, {
          method: "POST",
          headers: { cookie, "content-type": "text/plain", origin: main.baseUrl, "x-nomsod-action": "1" },
          body: "{}"
        })
      ).status
    ).toBe(415);

    const postHeaders = {
      cookie,
      origin: main.baseUrl,
      "x-nomsod-action": "1",
      "content-type": "application/json"
    };

    // Invite user containing malicious XSS markup in displayName
    const xssName = "<img src=x onerror=alert(1)></script>";
    const inviteRes = await fetch(`${main.baseUrl}/mini/api/users`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ email: "xss@example.com", displayName: xssName, initialSlug: "main" })
    });
    expect(inviteRes.status).toBe(201);
    const invited = (await inviteRes.json()) as {
      user: { userId: string };
      cluster: { clusterId: string };
    };
    const u = invited.user.userId;
    const c = invited.cluster.clusterId;

    // Rendered /mini hides external Open Mini Admin button when healthy; /mini/:u/:c embeds full 7-tab console with strict CSP & safe escaping
    const miniIndexRes = await fetch(`${main.baseUrl}/mini`, { headers: { cookie } });
    expect(miniIndexRes.status).toBe(200);
    const miniIndexHtml = await miniIndexRes.text();
    expect(miniIndexHtml.split("<script")[0]).not.toContain("Open Mini Admin");
    expect(miniIndexHtml).not.toContain("Open 7-Tab Admin");
    expect(miniIndexHtml).toContain("Open Workspace");
    expect(miniIndexHtml).not.toContain(xssName);

    const clusterPageRes = await fetch(`${main.baseUrl}/mini/${u}/${c}`, { headers: { cookie } });
    expect(clusterPageRes.status).toBe(200);
    expect(clusterPageRes.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    const clusterHtml = await clusterPageRes.text();
    expect(clusterHtml).not.toContain(xssName);
    expect(clusterHtml).toContain("miniAdminBar");
    expect(clusterHtml).toContain("nomsodMiniData");
    expect(clusterHtml).toContain("cmdBackdrop");
    expect(clusterHtml).toContain(`"apiBase":"\\u002fmini\\u002fapi\\u002fusers\\u002f${u}\\u002fclusters\\u002f${c}"`);
    expect(clusterHtml).not.toContain("Open Mini Admin");
    expect(clusterHtml).not.toMatch(/<[a-z][^>]*\sstyle=/i);

    // Embedded 7-tab scripts parse cleanly with no syntax errors
    const scriptMatches = Array.from(clusterHtml.matchAll(/<script\s+nonce="[^"]+">([\s\S]*?)<\/script>/g));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1] ?? "")).not.toThrow();
    }

    // While cluster is in default managed accessMode, proxied data-plane endpoints succeed via signed /admin-rpc
    const overviewRes = await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/overview`, {
      headers: { cookie }
    });
    expect(overviewRes.status).toBe(200);
    expect((await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/policy`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/backups`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/activity`, { headers: { cookie } })).status).toBe(200);
    // Before first verified Google sign-in, enroll is gated with 403 cluster_pending_activation
    const pendingEnroll = await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/enroll`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ label: "Test Laptop" })
    });
    expect(pendingEnroll.status).toBe(403);

    // After first verified Google sign-in binds google_sub, enroll succeeds with single-use nme_ token
    await server.context.registry.completeVerifiedGoogleLogin({
      email: "xss@example.com",
      googleSub: "sub-xss",
      emailVerified: true,
      nowMs: Date.now()
    });
    const enrollRes = await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/enroll`, {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ label: "Test Laptop" })
    });
    expect(enrollRes.status).toBe(200);
    const enrollData = (await enrollRes.json()) as { ok: boolean; token: string; wsUrl: string; mcpUrl: string };
    expect(enrollData.ok).toBe(true);
    expect(enrollData.token.startsWith("nme_")).toBe(true);
    expect(enrollData.wsUrl).toContain("/agent");
    expect(enrollData.mcpUrl).toContain(`/c/${c}/mcp`);

    // Export ticket rewrites downloadPath to Main proxy and streams .tar.gz via POST form body (rejecting query ticketId)
    const exportRes = await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/export`, {
      method: "POST",
      headers: postHeaders,
      body: "{}"
    });
    expect(exportRes.status).toBe(200);
    const exportData = (await exportRes.json()) as { ok: boolean; ticketId: string; downloadPath: string };
    expect(exportData.ok).toBe(true);
    expect(exportData.downloadPath).toBe(`/mini/api/users/${u}/clusters/${c}/export/download`);
    expect(
      (
        await fetch(`${main.baseUrl}${exportData.downloadPath}?ticketId=${encodeURIComponent(exportData.ticketId)}`, {
          method: "POST",
          headers: { cookie, origin: main.baseUrl, "content-type": "application/x-www-form-urlencoded" },
          body: ""
        })
      ).status
    ).toBe(400);
    const dlRes = await fetch(`${main.baseUrl}${exportData.downloadPath}`, {
      method: "POST",
      headers: { cookie, origin: main.baseUrl, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ticketId: exportData.ticketId }).toString()
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("application/gzip");
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(dlBuf[0]).toBe(0x1f);
    expect(dlBuf[1]).toBe(0x8b);

    // Lifecycle endpoints succeed; access-mode upgrade blocked 403
    expect(
      (
        await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/quotas`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ maxDevices: 4 })
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/access-mode`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ accessMode: "disabled" })
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/access-mode`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ accessMode: "managed" })
        })
      ).status
    ).toBe(403);

    // Once accessMode is disabled, proxied data-plane routes are denied by Mini with 403
    expect((await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/overview`, { headers: { cookie } })).status).toBe(403);
    expect(
      (
        await fetch(`${main.baseUrl}/mini/api/users/${u}/clusters/${c}/enroll`, {
          method: "POST",
          headers: postHeaders,
          body: "{}"
        })
      ).status
    ).toBe(403);

    // Main-only disabled routes under /mini/api/* still strictly return 404
    const forbiddenRoutes: Array<[string, "GET" | "POST"]> = [
      ["/mini/api/workers", "GET"],
      ["/mini/api/ssh-mesh", "GET"],
      ["/mini/api/ssh-targets", "GET"],
      ["/mini/api/support", "GET"],
      ["/mini/api/cluster/sync-repos", "POST"],
      ["/mini/api/incidents/archive", "GET"]
    ];
    for (const [routePath, method] of forbiddenRoutes) {
      const r = await fetch(`${main.baseUrl}${routePath}`, {
        method,
        headers: method === "POST" ? postHeaders : { cookie },
        ...(method === "POST" ? { body: "{}" } : {})
      });
      expect(r.status, `${method} ${routePath}`).toBe(404);
    }
  });

  it("causes zero diff in Main overview counts, alerts, and Workers discovery when online/offline/suspended Mini devices exist", async () => {
    const coreOnly = [
      { deviceId: "core-1", displayName: "Undie", platform: "win32", arch: "x64", version: "0.4.147", online: true },
      { deviceId: "core-2", displayName: "Mac", platform: "darwin", arch: "arm64", version: "0.4.147", online: true }
    ];
    const withMiniMixed = [
      ...coreOnly,
      {
        deviceId: "mini_abcdef012345:laptop1",
        displayName: "Mini Online Old",
        platform: "darwin",
        arch: "arm64",
        version: "0.4.100",
        online: true,
        deviceKind: "mini" as const,
        isMiniNode: true
      },
      {
        deviceId: "mini_abcdef012345:desktop2",
        displayName: "Mini Offline",
        platform: "win32",
        arch: "x64",
        version: "0.4.147",
        online: false,
        deviceKind: "mini" as const,
        isMiniNode: true
      },
      {
        deviceId: "mini_999999999999:suspended3",
        displayName: "Mini Suspended",
        platform: "linux",
        arch: "x64",
        version: "0.4.099",
        online: false
      }
    ];

    expect(selectScopedMainDevices(withMiniMixed, "core")).toEqual(coreOnly);
    expect(selectScopedMainDevices(withMiniMixed, "mini")).toHaveLength(3);

    const meshNodes = [
      {
        deviceId: "core-2",
        hostname: "Mac",
        platform: "darwin",
        tailscaleIp: "100.64.0.2",
        lanIps: [],
        sshUser: "u",
        sshPort: 22,
        revoked: false,
        updatedAtMs: 1
      },
      {
        deviceId: "mini_abcdef012345:laptop1",
        hostname: "MiniLaptop",
        platform: "darwin",
        tailscaleIp: "100.64.0.99",
        lanIps: [],
        sshUser: "u",
        sshPort: 22,
        revoked: false,
        updatedAtMs: 1
      }
    ];
    const probedA: string[] = [];
    const probedB: string[] = [];
    const baseMain = await startMainHarness({
      listDevices: () => coreOnly,
      meshNodes,
      workersProbeFn: async targetUrl => {
        probedA.push(targetUrl);
        return { online: false, readyAccounts: 0, idleAccounts: 0 };
      }
    });
    const mixedMain = await startMainHarness({
      listDevices: () => withMiniMixed,
      meshNodes,
      workersProbeFn: async targetUrl => {
        probedB.push(targetUrl);
        return { online: false, readyAccounts: 0, idleAccounts: 0 };
      }
    });
    const cA = (await baseMain.signIn()).cookie;
    const cB = (await mixedMain.signIn()).cookie;
    const ovA = (await (await fetch(`${baseMain.baseUrl}/dashboard/api/overview`, { headers: { cookie: cA } })).json()) as {
      ok: boolean;
      alerts: string[];
      devices: unknown[];
      deviceInventory: unknown[];
    };
    const ovB = (await (await fetch(`${mixedMain.baseUrl}/dashboard/api/overview`, { headers: { cookie: cB } })).json()) as {
      ok: boolean;
      alerts: string[];
      devices: unknown[];
      deviceInventory: unknown[];
    };
    expect(ovB.ok).toBe(ovA.ok);
    expect(ovB.alerts).toEqual(ovA.alerts);
    expect(ovB.devices).toEqual(ovA.devices);
    expect(ovB.deviceInventory).toEqual(ovA.deviceInventory);

    await fetch(`${baseMain.baseUrl}/dashboard/api/launcher/workers`, { headers: { cookie: cA } });
    await fetch(`${mixedMain.baseUrl}/dashboard/api/launcher/workers`, { headers: { cookie: cB } });
    expect(probedB).toEqual(probedA);
    expect(probedB.some(u => u.includes("100.64.0.99"))).toBe(false);
    // Keep MiniActorId import exercised cleanly by verifying type-level format
    const actorSample: MiniActorId = "admin:owner@example.com";
    expect(actorSample.startsWith("admin:")).toBe(true);
  });
});

import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createMiniAdminRpcHandler } from "../src/mini/admin-rpc.js";
import {
  createMiniInstallHandler,
  readMiniAgentBundleManifestSync,
  renderMiniUnixInstallerSh
} from "../src/mini/install-handler.js";
import { JwksCache, type JwkKeyEntry } from "../src/mini/jwt-jwks.js";
import { createMiniMcpHandler } from "../src/mini/mcp-handler.js";
import type { BearerAuthResult } from "../src/mini/mini-oauth.js";
import { intersectMiniToolsets, resolveMiniToolsets } from "../src/mini/mini-policy.js";
import { MiniServer } from "../src/mini/server.js";
import { FixedWindowRateLimiter } from "../src/mini/server-helpers.js";
import { StorageQuotaLedger } from "../src/mini/storage-quota.js";
import {
  generateAdminRpcKeyPair,
  signAdminRpcRequest
} from "../src/shared/mini-admin-crypto.js";
import { MINI_STORAGE_BLOCK_BYTES, MINI_WS_CLOSE_CODES, type MiniActorId } from "../src/shared/mini-types.js";

const MINI_ORIGIN = "https://mini.nomsod.net";
const ADMIN_ORIGIN = "https://admin-mini.nomsod.net";
const MINI_HOST = "mini.nomsod.net";
const ADMIN_EMAIL = "admin@example.test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const bundleScriptUrl = pathToFileURL(
  path.join(REPO_ROOT, "scripts", "mini", "build-agent-bundle.mjs")
).href;

interface BundleAuditReport {
  ok: boolean;
  findings: string[];
}

interface BuildAgentBundleModule {
  createDeterministicTarGz: (entries: Array<{ name: string; data: Buffer | string }>) => Buffer;
  auditAgentBundleDir: (opts: {
    outDir: string;
    repoRoot: string;
    runSyntaxCheck?: boolean;
  }) => BundleAuditReport;
}

const { createDeterministicTarGz, auditAgentBundleDir } = (await import(
  bundleScriptUrl
)) as BuildAgentBundleModule;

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

function makeDummyJwks(): JwksCache {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as JwkKeyEntry),
    kid: "unused",
    use: "sig",
    alg: "RS256"
  };
  return new JwksCache({
    jwksUrl: "https://jwks.example.test/keys",
    fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })
  });
}

function rawHttp(params: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const buf =
      params.body === undefined
        ? undefined
        : Buffer.isBuffer(params.body)
          ? params.body
          : Buffer.from(params.body, "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        method: params.method ?? "GET",
        path: params.path,
        headers: {
          host: MINI_HOST,
          connection: "close",
          ...(params.headers ?? {}),
          ...(buf ? { "content-length": String(buf.byteLength) } : {})
        },
        agent: false
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string)));
        res.once("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8")
          });
        });
        res.once("error", reject);
      }
    );
    req.once("error", reject);
    if (buf) req.write(buf);
    req.end();
  });
}

interface RpcResponse {
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
}

function parseMcpResponseBody(raw: string): RpcResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as RpcResponse;
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload && payload !== "[DONE]") {
        return JSON.parse(payload) as RpcResponse;
      }
    }
  }
  throw new Error(`Unable to parse MCP response: ${raw.slice(0, 200)}`);
}

function findPosixShell(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
          "C:\\Program Files (x86)\\Git\\bin\\bash.exe"
        ]
      : ["/bin/sh", "/bin/bash"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

describe("Audit Round 2 — 1. Mini MCP handler lifecycle, cached nudges & toolset parity", () => {
  it("expands Main toolset aliases via parseMcpToolsets and intersects with MINI_OWNER_TOOLSET_CEILING", () => {
    const corePlusBrowser = intersectMiniToolsets(["core", "browser"]);
    expect(Array.from(corePlusBrowser).sort()).toEqual([
      "browser",
      "cluster-context",
      "commands-runtime",
      "device-info",
      "filesystem"
    ]);

    const headerAliases = resolveMiniToolsets("fs, web, gui");
    expect(Array.from(headerAliases).sort()).toEqual(["browser", "desktop", "filesystem"]);

    const clamped = resolveMiniToolsets("core,ssh-targets,support,relay");
    expect(Array.from(clamped).sort()).toEqual([
      "cluster-context",
      "commands-runtime",
      "device-info",
      "filesystem"
    ]);

    expect(resolveMiniToolsets("ssh-targets,support").size).toBe(0);
  });

  it("caches handler per tenant so checkpoint nudges accumulate, avoids nested withTenant, and supports ?tools= + x-nomsod-toolsets", async () => {
    const dataDir = await makeTempDir("nomsod-r2-mcp-");
    const miniServer = await MiniServer.create({
      dataDir,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: "a".repeat(64)
    });
    miniServers.push(miniServer);

    const invite = await miniServer.context.registry.inviteUser({
      email: "alice@example.test",
      displayName: "Alice",
      initialSlug: "home",
      actorId: `admin:${ADMIN_EMAIL}`
    });
    const login = await miniServer.context.registry.completeVerifiedGoogleLogin({
      email: "alice@example.test",
      googleSub: "sub-alice",
      emailVerified: true
    });
    const cluster = miniServer.context.registry
      .getSnapshot()
      .clusters.find(c => c.clusterId === invite.cluster.clusterId)!;

    const auth: Extract<BearerAuthResult, { ok: true }> = {
      ok: true,
      user: login.user,
      owner: login.user,
      cluster,
      role: "owner",
      canonicalResource: `${MINI_ORIGIN}/c/${cluster.clusterId}/mcp`,
      token: {
        tokenHash: "0".repeat(64),
        tokenId: "tok_alice_1",
        familyId: "fam_alice_1",
        clientId: "test-client",
        userId: login.user.userId,
        googleSub: login.user.googleSub!,
        boundClusterId: cluster.clusterId,
        resource: `${MINI_ORIGIN}/c/${cluster.clusterId}/mcp`,
        scope: "mcp:full",
        userTokenVersion: login.user.userTokenVersion,
        clusterTokenVersion: cluster.clusterTokenVersion,
        membershipTokenVersion: 1,
        issuedAtSeq: 0,
        expiresAtMs: Date.now() + 3_600_000
      }
    };

    const mcpHandler = createMiniMcpHandler({
      checkpointNudgeThreshold: 2,
      maxCachedHandlers: 4
    });
    const harness = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/mcp", "http://127.0.0.1");
      void mcpHandler(req, res, url, auth, "sess_alice", miniServer.context);
    });
    httpServers.push(harness);
    await new Promise<void>(resolve => harness.listen(0, "127.0.0.1", () => resolve()));
    const { port } = harness.address() as AddressInfo;

    const postRpc = async (
      reqPath: string,
      method: string,
      params: Record<string, unknown>,
      extraHeaders: Record<string, string> = {}
    ): Promise<RpcResponse> => {
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          ...extraHeaders
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      expect(res.status).toBe(200);
      return parseMcpResponseBody(await res.text());
    };

    // ?tools=core,browser works identically to Main (no 0-tool regression)
    const coreBrowserList = await postRpc("/mcp?tools=core,browser", "tools/list", {});
    const coreBrowserNames = new Set((coreBrowserList.result?.tools ?? []).map(t => t.name));
    expect(coreBrowserNames.has("save_memory")).toBe(true);
    expect(coreBrowserNames.has("browser_navigate")).toBe(true);
    expect(coreBrowserNames.has("desktop_click")).toBe(false);
    expect(coreBrowserNames.has("list_ssh_targets")).toBe(false);

    // x-nomsod-toolsets header alias support
    const headerList = await postRpc(
      "/mcp",
      "tools/list",
      {},
      { "x-nomsod-toolsets": "web" }
    );
    const headerNames = new Set((headerList.result?.tools ?? []).map(t => t.name));
    expect(headerNames.has("browser_navigate")).toBe(true);
    expect(headerNames.has("save_memory")).toBe(false);

    // Zero nested tenantManager.acquire calls + CheckpointNudgeRegistry persists across HTTP requests
    const acquireSpy = vi.spyOn(miniServer.context.tenantManager, "acquire");
    const first = await postRpc("/mcp", "tools/call", {
      name: "save_global_policy",
      arguments: {
        content: "# Alice Policy\n"
      }
    });
    expect(first.result?.isError).not.toBe(true);
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    const second = await postRpc("/mcp", "tools/call", {
      name: "save_global_skill",
      arguments: {
        name: "nudge-test",
        content: "---\nname: nudge-test\ndescription: test\n---\n"
      }
    });
    expect(second.result?.isError).not.toBe(true);
    expect(acquireSpy).toHaveBeenCalledTimes(2);
    const secondText = second.result?.content?.[0]?.text ?? "";
    expect(secondText).toContain("_checkpointReminder");
    acquireSpy.mockRestore();
  });
});

describe("Audit Round 2 — 2. Mini storage quota delta accounting", () => {
  it("charges exact block and file deltas on reserveOverwrite (create, same-block edit, grow, shrink)", async () => {
    const tenantsRoot = await makeTempDir("nomsod-r2-quota-");
    const ledger = new StorageQuotaLedger(tenantsRoot);
    const cid = "mini_abcdef012345";
    const limits = { maxStorageBytes: MINI_STORAGE_BLOCK_BYTES * 3, maxFiles: 1 };

    // Create 100-byte file -> 1 file, 1 block
    const r1 = ledger.reserveOverwrite(cid, null, 100, limits);
    r1.commit(100, 1);
    expect(ledger.getUsage(cid)).toMatchObject({
      usedBytes: MINI_STORAGE_BLOCK_BYTES,
      fileCount: 1
    });

    // Overwrite same file with 200 bytes -> 0 new files, 0 extra blocks (even though maxFiles === 1!)
    const r2 = ledger.reserveOverwrite(cid, 100, 200, limits);
    r2.commit(200, 0);
    expect(ledger.getUsage(cid)).toMatchObject({
      usedBytes: MINI_STORAGE_BLOCK_BYTES,
      fileCount: 1
    });

    // Grow existing file to 2 blocks -> +1 block delta, 0 new files
    const r3 = ledger.reserveOverwrite(cid, 200, MINI_STORAGE_BLOCK_BYTES + 50, limits);
    r3.commit(MINI_STORAGE_BLOCK_BYTES + 50, 0);
    expect(ledger.getUsage(cid)).toMatchObject({
      usedBytes: MINI_STORAGE_BLOCK_BYTES * 2,
      fileCount: 1
    });

    // Shrink existing file back to 1 block -> reclaims 1 block!
    const r4 = ledger.reserveOverwrite(cid, MINI_STORAGE_BLOCK_BYTES + 50, 50, limits);
    r4.commit(50, 0);
    expect(ledger.getUsage(cid)).toMatchObject({
      usedBytes: MINI_STORAGE_BLOCK_BYTES,
      fileCount: 1
    });
  });

  it("does not double-charge fileCount or bytes when overwriting AGENTS.md or a global skill via MCP", async () => {
    const dataDir = await makeTempDir("nomsod-r2-policy-quota-");
    const miniServer = await MiniServer.create({
      dataDir,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: "a".repeat(64)
    });
    miniServers.push(miniServer);

    const invite = await miniServer.context.registry.inviteUser({
      email: "bob@example.test",
      displayName: "Bob",
      initialSlug: "work",
      actorId: `admin:${ADMIN_EMAIL}`
    });
    const login = await miniServer.context.registry.completeVerifiedGoogleLogin({
      email: "bob@example.test",
      googleSub: "sub-bob",
      emailVerified: true
    });
    const clusterId = invite.cluster.clusterId;
    await miniServer.context.registry.setClusterQuotas({
      userId: login.user.userId,
      clusterId,
      quotas: { maxStorageBytes: MINI_STORAGE_BLOCK_BYTES * 4, maxFiles: 3 }
    });
    const cluster = miniServer.context.registry.findClusterById(clusterId)!;

    const auth: Extract<BearerAuthResult, { ok: true }> = {
      ok: true,
      user: login.user,
      owner: login.user,
      cluster,
      role: "owner",
      canonicalResource: `${MINI_ORIGIN}/c/${clusterId}/mcp`,
      token: {
        tokenHash: "1".repeat(64),
        tokenId: "tok_bob",
        familyId: "fam_bob",
        clientId: "test-client",
        userId: login.user.userId,
        googleSub: login.user.googleSub!,
        boundClusterId: clusterId,
        resource: `${MINI_ORIGIN}/c/${clusterId}/mcp`,
        scope: "mcp:full",
        userTokenVersion: login.user.userTokenVersion,
        clusterTokenVersion: cluster.clusterTokenVersion,
        membershipTokenVersion: 1,
        issuedAtSeq: 0,
        expiresAtMs: Date.now() + 3_600_000
      }
    };

    const mcpHandler = createMiniMcpHandler();
    const harness = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/mcp", "http://127.0.0.1");
      void mcpHandler(req, res, url, auth, "sess_bob", miniServer.context);
    });
    httpServers.push(harness);
    await new Promise<void>(resolve => harness.listen(0, "127.0.0.1", () => resolve()));
    const { port } = harness.address() as AddressInfo;

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      });
      const rpc = parseMcpResponseBody(await res.text());
      expect(rpc.result?.isError).not.toBe(true);
      return JSON.parse(rpc.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
    };

    const p1 = await callTool("save_global_policy", { content: "# Policy v1\n" });
    const usageAfterCreate = miniServer.context.quotaLedger.getUsage(clusterId)!;

    // Repeatedly overwrite AGENTS.md 5 times (exceeding maxFiles=3 if bug existed!)
    let prevSha = String(p1.sha256);
    for (let i = 2; i <= 6; i += 1) {
      const next = await callTool("save_global_policy", {
        content: `# Policy v${i}\n`,
        expectedSha256: prevSha
      });
      prevSha = String(next.sha256);
    }
    const usageAfterPolicyEdits = miniServer.context.quotaLedger.getUsage(clusterId)!;
    expect(usageAfterPolicyEdits.fileCount).toBe(usageAfterCreate.fileCount);
    expect(usageAfterPolicyEdits.usedBytes).toBe(usageAfterCreate.usedBytes);

    // Same delta guarantee for save_global_skill overwrites
    const s1 = await callTool("save_global_skill", {
      name: "delta-skill",
      content: "---\nname: delta-skill\ndescription: v1\n---\n"
    });
    const usageAfterSkillCreate = miniServer.context.quotaLedger.getUsage(clusterId)!;
    let skillSha = String(s1.sha256);
    for (let i = 2; i <= 5; i += 1) {
      const next = await callTool("save_global_skill", {
        name: "delta-skill",
        content: `---\nname: delta-skill\ndescription: v${i}\n---\n`,
        expectedSha256: skillSha
      });
      skillSha = String(next.sha256);
    }
    const usageAfterSkillEdits = miniServer.context.quotaLedger.getUsage(clusterId)!;
    expect(usageAfterSkillEdits.fileCount).toBe(usageAfterSkillCreate.fileCount);
    expect(usageAfterSkillEdits.usedBytes).toBe(usageAfterSkillCreate.usedBytes);
  });
});

describe("Audit Round 2 — 3. Mini WS pre-auth TOCTOU revocation check", () => {
  it("releases tenant lease and closes with DEVICE_REVOKED if device is revoked while tenantManager.acquire is in-flight", async () => {
    const dataDir = await makeTempDir("nomsod-r2-ws-toctou-");
    const server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: "a".repeat(64),
      pingIntervalMs: 0
    });
    miniServers.push(server);
    const { port } = await server.start();

    const invite = await server.context.registry.inviteUser({
      email: "ws@example.test",
      displayName: "WS User",
      initialSlug: "main",
      actorId: `admin:${ADMIN_EMAIL}`
    });
    const login = await server.context.registry.completeVerifiedGoogleLogin({
      email: "ws@example.test",
      googleSub: "sub-ws",
      emailVerified: true
    });
    const clusterId = invite.cluster.clusterId;
    const enroll = await server.context.registry.createEnrollToken({
      userId: login.user.userId,
      clusterId,
      actorId: login.user.userId as MiniActorId
    });
    const redeemed = await server.context.registry.redeemEnrollToken({
      plaintextToken: enroll.plaintextToken,
      innerDeviceId: "dev_race_1",
      displayName: "Race Laptop",
      platform: "darwin"
    });

    // Inject revocation during tenantManager.acquire() to simulate TOCTOU race
    const origAcquire = server.context.tenantManager.acquire.bind(server.context.tenantManager);
    let intercepted = false;
    vi.spyOn(server.context.tenantManager, "acquire").mockImplementation(async cid => {
      const lease = await origAcquire(cid);
      if (!intercepted && cid === clusterId) {
        intercepted = true;
        await server.context.registry.revokeDevice({
          userId: login.user.userId,
          clusterId,
          innerDeviceId: "dev_race_1",
          actorId: login.user.userId as MiniActorId
        });
      }
      return lease;
    });

    const closeResult = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`, {
        headers: { host: MINI_HOST }
      });
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            token: redeemed.deviceToken,
            agentVersion: "0.4.147",
            protocolVersion: 1
          })
        );
      });
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
      ws.once("error", reject);
    });

    expect(intercepted).toBe(true);
    expect(closeResult.code).toBe(MINI_WS_CLOSE_CODES.DEVICE_REVOKED);
    expect(server.context.hub.listClusterDevices(clusterId)).toHaveLength(0);
    expect(server.context.tenantManager.getEntryState(clusterId)?.pinCount ?? 0).toBe(0);
  });
});

describe("Audit Round 2 — 4. mcpSessions LRU/TTL, rate limiter hard cap & endpoint throttling", () => {
  it("enforces FixedWindowRateLimiter hard bucket cap and 5s sweep throttling", () => {
    const limiter = new FixedWindowRateLimiter(2, 60_000, 5);
    const t0 = 1_797_200_000_000;
    for (let i = 0; i < 20; i += 1) {
      expect(limiter.allow(`ip-${i}`, t0 + i * 10)).toBe(true);
      expect(limiter.size).toBeLessThanOrEqual(5);
    }
    expect(limiter.size).toBe(5);
    // Window expires; after >= 5s since last sweep, expired entries are purged
    expect(limiter.allow("fresh-ip", t0 + 65_000)).toBe(true);
    expect(limiter.size).toBeLessThanOrEqual(5);
  });

  it("uses true LRU promotion and idle TTL expiry for mcpSessions", async () => {
    let nowMs = 1_797_210_000_000;
    const dataDir = await makeTempDir("nomsod-r2-sessions-");
    const server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: "a".repeat(64),
      maxMcpSessions: 2,
      mcpSessionIdleTtlMs: 10_000,
      now: () => nowMs,
      pingIntervalMs: 0
    });
    miniServers.push(server);
    const { port } = await server.start();

    const invite = await server.context.registry.inviteUser({
      email: "lru@example.test",
      displayName: "LRU User",
      initialSlug: "home",
      actorId: `admin:${ADMIN_EMAIL}`,
      nowMs
    });
    const login = await server.context.registry.completeVerifiedGoogleLogin({
      email: "lru@example.test",
      googleSub: "sub-lru",
      emailVerified: true,
      nowMs
    });
    const clusterId = invite.cluster.clusterId;
    const cluster = server.context.registry.findClusterById(clusterId)!;

    // Provide a valid bearer access token via findAccessToken spy
    const tokenPlain = "nma_test_lru_token_0123456789abcdef";
    const tokenHash = createHash("sha256").update(tokenPlain).digest("hex");
    vi.spyOn(server.context.oauthStore, "findAccessToken").mockImplementation(raw =>
      raw === tokenPlain
        ? {
            tokenHash,
            tokenId: "tok_lru",
            familyId: "fam_lru",
            clientId: "cli_lru",
            userId: login.user.userId,
            googleSub: login.user.googleSub!,
            boundClusterId: clusterId,
            resource: `${MINI_ORIGIN}/c/${clusterId}/mcp`,
            scope: "mcp:full",
            userTokenVersion: login.user.userTokenVersion,
            clusterTokenVersion: cluster.clusterTokenVersion,
            membershipTokenVersion: 1,
            issuedAtSeq: 0,
            expiresAtMs: nowMs + 3_600_000
          }
        : null
    );

    const postMcp = (sessionId?: string) =>
      rawHttp({
        port,
        method: "POST",
        path: `/c/${clusterId}/mcp`,
        headers: {
          authorization: `Bearer ${tokenPlain}`,
          "content-type": "application/json",
          ...(sessionId ? { "mcp-session-id": sessionId } : {})
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
      });

    const r1 = await postMcp();
    expect(r1.status).toBe(200);
    const s1 = String(r1.headers["mcp-session-id"]);

    nowMs += 1_000;
    const r2 = await postMcp();
    expect(r2.status).toBe(200);
    const s2 = String(r2.headers["mcp-session-id"]);

    // Access s1 to promote it in LRU above s2
    nowMs += 1_000;
    expect((await postMcp(s1)).status).toBe(200);

    // Create s3 -> must evict s2 (least recently used), keeping s1 alive!
    nowMs += 1_000;
    const r3 = await postMcp();
    expect(r3.status).toBe(200);
    const s3 = String(r3.headers["mcp-session-id"]);
    expect(s3).not.toBe(s1);

    expect((await postMcp(s1)).status).toBe(200);
    expect((await postMcp(s2)).status).toBe(404);

    // Advance past idle TTL -> s1 expires with 404
    nowMs += 15_000;
    expect((await postMcp(s1)).status).toBe(404);
  });

  it("rate-limits /install/* and /oauth/google/callback per IP", async () => {
    const dataDir = await makeTempDir("nomsod-r2-ratelimit-");
    const server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: "a".repeat(64),
      onInstallRequest: createMiniInstallHandler(),
      pingIntervalMs: 0
    });
    miniServers.push(server);
    const { port } = await server.start();

    let cb429 = 0;
    for (let i = 0; i < 62; i += 1) {
      const r = await rawHttp({
        port,
        path: "/oauth/google/callback?error=access_denied",
        headers: { "cf-connecting-ip": "198.51.100.10" }
      });
      if (r.status === 429) cb429 += 1;
    }
    expect(cb429).toBeGreaterThanOrEqual(2);

    let install429 = 0;
    for (let i = 0; i < 122; i += 1) {
      const r = await rawHttp({
        port,
        method: "HEAD",
        path: "/install/unix.sh",
        headers: { "cf-connecting-ip": "198.51.100.20" }
      });
      if (r.status === 429) install429 += 1;
    }
    expect(install429).toBeGreaterThanOrEqual(2);
  });
});

describe("Audit Round 2 — 5. Admin-RPC actor check, bundle symlink/digest & Unix installer escaping", () => {
  it("rejects unauthorized claimedActorEmail in Admin RPC with 403 actor_not_authorized", async () => {
    const clientKey = generateAdminRpcKeyPair();
    const srvKey = generateAdminRpcKeyPair();
    const dataDir = await makeTempDir("nomsod-r2-admin-actor-");
    const nowMs = 1_797_220_000_000;

    const server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: "a".repeat(64),
      onAdminRpcRequest: createMiniAdminRpcHandler({
        clientPublicKeys: { k1: clientKey.publicKeyPem },
        serverKeyId: "srv-k1",
        serverPrivateKey: srvKey.privateKeyPem,
        now: () => nowMs
      }),
      pingIntervalMs: 0
    });
    miniServers.push(server);
    const { port } = await server.start();

    const makeSignedPost = (actorEmail: string) => {
      const body = Buffer.from(
        JSON.stringify({ op: "mini.admin.list_users", claimedActorEmail: actorEmail, params: {} })
      );
      const signed = signAdminRpcRequest({
        method: "POST",
        path: "/admin-rpc",
        host: MINI_HOST,
        keyId: "k1",
        privateKey: clientKey.privateKey,
        rawBody: body,
        tsMs: nowMs
      });
      return rawHttp({
        port,
        method: "POST",
        path: "/admin-rpc",
        headers: { ...signed.headers, "content-type": "application/json" },
        body
      });
    };

    const allowed = await makeSignedPost(ADMIN_EMAIL);
    expect(allowed.status).toBe(200);

    const denied = await makeSignedPost("imposter@evil.test");
    expect(denied.status).toBe(403);
    const parsedEnvelope = JSON.parse(denied.text) as { payloadJson?: string };
    expect(JSON.parse(parsedEnvelope.payloadJson ?? "{}").error).toBe("actor_not_authorized");
  });

  it("rejects tampered digest and symlinked bundle/manifest in readMiniAgentBundleManifestSync and auditAgentBundleDir", async () => {
    const dir = await makeTempDir("nomsod-r2-bundle-");
    const tgz = createDeterministicTarGz([
      { name: "VERSION", data: "0.4.147\n" },
      { name: "agent-bundle.mjs", data: "export const ok = true;\n" },
      { name: "package.json", data: JSON.stringify({ type: "module" }) + "\n" },
      { name: "worker-bundle.mjs", data: "export const worker = true;\n" }
    ]);
    const sha256 = createHash("sha256").update(tgz).digest("hex");
    const manifest = {
      agentVersion: "0.4.147",
      minAgentVersion: "0.4.147",
      nodeMinVersion: "22",
      filename: "agent-bundle.tgz",
      sha256,
      sizeBytes: tgz.byteLength,
      builtAt: "2026-12-14T00:00:00.000Z"
    };
    const manifestPath = path.join(dir, "manifest.json");
    const bundlePath = path.join(dir, "agent-bundle.tgz");
    await fs.writeFile(manifestPath, JSON.stringify(manifest), "utf8");
    await fs.writeFile(bundlePath, tgz);

    expect(readMiniAgentBundleManifestSync(dir)).toEqual(manifest);
    expect(auditAgentBundleDir({ outDir: dir, repoRoot: REPO_ROOT, runSyntaxCheck: false }).ok).toBe(true);

    // Same-length byte tamper -> readMiniAgentBundleManifestSync must fail closed (null)
    const tampered = Buffer.from(tgz);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0x01) & 0xff;
    await fs.writeFile(bundlePath, tampered);
    expect(readMiniAgentBundleManifestSync(dir)).toBeNull();
    const tamperedAudit = auditAgentBundleDir({ outDir: dir, repoRoot: REPO_ROOT, runSyntaxCheck: false });
    expect(tamperedAudit.ok).toBe(false);

    // Symlink check (skip gracefully if host OS blocks unprivileged symlink creation)
    const symDir = await makeTempDir("nomsod-r2-bundle-sym-");
    const targetBundle = path.join(symDir, "real-bundle.tgz");
    await fs.writeFile(targetBundle, tgz);
    await fs.writeFile(path.join(symDir, "manifest.json"), JSON.stringify(manifest), "utf8");
    let symlinkCreated = false;
    try {
      await fs.symlink(targetBundle, path.join(symDir, "agent-bundle.tgz"));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege
    }
    if (symlinkCreated) {
      expect(readMiniAgentBundleManifestSync(symDir)).toBeNull();
      const symAudit = auditAgentBundleDir({ outDir: symDir, repoRoot: REPO_ROOT, runSyntaxCheck: false });
      expect(symAudit.ok).toBe(false);
      expect(symAudit.findings.some(f => f.includes("symlink"))).toBe(true);
    }
  });

  it("safely POSIX single-quotes APP_DIR and NODE_BIN when rendering start-agent.sh", async () => {
    const sh = renderMiniUnixInstallerSh(MINI_ORIGIN);
    expect(sh).toContain("sh_quote()");
    expect(sh).toContain("cd $APP_DIR_Q");
    expect(sh).toContain("exec $NODE_BIN_Q $AGENT_ENTRY_Q");
    expect(sh).not.toContain('cd "$APP_DIR"');

    const shellBin = findPosixShell();
    expect(shellBin).not.toBeNull();
    if (shellBin) {
      const dir = await makeTempDir("nomsod-r2-sh-");
      const shFile = path.join(dir, "unix.sh");
      await fs.writeFile(shFile, sh, "utf8");
      execFileSync(shellBin, ["-n", shFile], { stdio: "pipe" });

      // Extract sh_quote() and verify dangerous metacharacters stay inert after eval
      const fnMatch = sh.match(/sh_quote\(\) \{[\s\S]*?\n\}/);
      expect(fnMatch).not.toBeNull();
      const testScript = path.join(dir, "test-quote.sh");
      await fs.writeFile(
        testScript,
        [
          "#!/bin/sh",
          "set -eu",
          fnMatch![0],
          String.raw`DANGEROUS='/tmp/o'\''brien $(echo PWNED) "quoted" ` + "`echo BAD`'",
          'QUOTED="$(sh_quote "$DANGEROUS")"',
          'eval "ROUNDTRIP=$QUOTED"',
          '[ "$ROUNDTRIP" = "$DANGEROUS" ]',
          'printf "%s" "$ROUNDTRIP"'
        ].join("\n"),
        "utf8"
      );
      const out = execFileSync(shellBin, [testScript], { encoding: "utf8" });
      expect(out).toBe(`/tmp/o'brien $(echo PWNED) "quoted" \`echo BAD\``);
      expect(out).not.toBe("/tmp/o'brien PWNED \"quoted\" BAD");
    }
  });
});

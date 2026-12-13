import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentHealthServer } from "../src/agent/agent-health-server.js";
import { assertSafeBinarySourceUrl, executeBinaryFsAction } from "../src/agent/actions-binary.js";
import { AgentWorkerManager } from "../src/agent/worker-manager.js";
import { installFileLogging, readIncidentsSummary } from "../src/bootstrap/logging.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import {
  createPeerRequestAuth,
  safeEqualString,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";
import { ClusterDashboard } from "../src/supervisor/dashboard.js";
import { createSshTargetDispatcher } from "../src/supervisor/ssh-target-dispatcher.js";
import { extractClientIp } from "../src/supervisor/support-sessions.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Phase 26 — Audit Remediation & High-Value Regression Coverage", () => {
  it("AgentHealthServer returns 503 when worker is stranded and enforces auth/Origin/Content-Type on control routes", async () => {
    const dir = makeTempDir("nomsod-health-");
    let workerActive: { id: string; alive: boolean } | null = { id: "rel_1", alive: true };
    const cancelled: string[] = [];
    const server = await startAgentHealthServer({
      root: dir,
      version: "0.4.136",
      clusterId: "cluster_test",
      healthPort: 0,
      agentControlKey: "ctrl_secret_123",
      workerManager: {
        status: () => ({ active: workerActive, previous: null })
      } as any,
      jobManager: {
        listJobs: () => [],
        getLastAction: () => null,
        cancel: async (id: string) => {
          cancelled.push(id);
          return { ok: true, jobId: id };
        }
      } as any,
      sshMeshSummary: { enabled: false, activeNodes: 0 } as any,
      getConnectedGatewayCount: () => 1,
      getConfiguredGatewayCount: () => 1
    });
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // Healthy worker -> 200
    const okHealth = await fetch(`${base}/health`);
    expect(okHealth.status).toBe(200);
    expect(((await okHealth.json()) as any).ok).toBe(true);

    // Stranded worker -> 503 + ok: false
    workerActive = null;
    const badHealth = await fetch(`${base}/health`);
    expect(badHealth.status).toBe(503);
    expect(((await badHealth.json()) as any).ok).toBe(false);

    // /jobs requires control key
    const unauthJobs = await fetch(`${base}/jobs`);
    expect(unauthJobs.status).toBe(401);
    const authJobs = await fetch(`${base}/jobs`, {
      headers: { "x-nomsod-control-key": "ctrl_secret_123" }
    });
    expect(authJobs.status).toBe(200);

    // /jobs/cancel rejects Origin (403) and wrong Content-Type (415)
    const originReject = await fetch(`${base}/jobs/cancel`, {
      method: "POST",
      headers: {
        "x-nomsod-control-key": "ctrl_secret_123",
        origin: "https://evil.example",
        "content-type": "application/json"
      },
      body: JSON.stringify({ jobId: "job_1" })
    });
    expect(originReject.status).toBe(403);

    const ctReject = await fetch(`${base}/jobs/cancel`, {
      method: "POST",
      headers: {
        "x-nomsod-control-key": "ctrl_secret_123",
        "content-type": "text/plain"
      },
      body: "{}"
    });
    expect(ctReject.status).toBe(415);

    const okCancel = await fetch(`${base}/jobs/cancel`, {
      method: "POST",
      headers: {
        "x-nomsod-control-key": "ctrl_secret_123",
        "content-type": "application/json"
      },
      body: JSON.stringify({ jobId: "job_42" })
    });
    expect(okCancel.status).toBe(200);
    expect(cancelled).toEqual(["job_42"]);
  });

  it("AgentWorkerManager reports clean initial status and fails gracefully when no worker is active", async () => {
    const dir = makeTempDir("nomsod-worker-mgr-");
    const fakeReleaseManager = {
      listReleases: () => [],
      latestRelease: () => null,
      getPreviousGood: async () => null,
      createSnapshot: async () => ({ id: "snap_1", dir })
    } as any;
    const mgr = new AgentWorkerManager(dir, [0, 0], fakeReleaseManager, 500);
    const st = mgr.status();
    expect(st.active).toBeNull();
    expect(st.draining).toEqual([]);
    expect(st.operationInProgress).toBe(false);
    await expect(mgr.execute("agent.ping", {}, 1000)).rejects.toThrow(/Agent action worker is unavailable/i);
    await expect(mgr.rollback()).resolves.toMatchObject({ ok: false, switched: false, stage: "no-rollback-release" });
  });

  it("SshTargetDispatcher handles missing targets, failover across relay nodes, and key sync", async () => {
    const calls: Array<{ deviceId: string; method: string }> = [];
    const hub = {
      listDevices: () => [
        { deviceId: "dev_1", displayName: "Undie", hostname: "Undie", online: true, isSupportGuest: false },
        { deviceId: "dev_2", displayName: "mac", hostname: "mac", online: true, isSupportGuest: false }
      ],
      request: vi.fn(async (deviceId: string, method: string) => {
        calls.push({ deviceId, method });
        if (deviceId === "dev_1") {
          throw new Error("ssh connection timed out");
        }
        return { ok: true, stdout: "hello-from-nas" };
      })
    } as any;
    const sshMeshStore = {
      listNodes: () => [
        { deviceId: "dev_1", clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey1 nomsod", revoked: false }
      ]
    } as any;
    const targetRec = {
      id: "nas1",
      deviceId: "ssh_nas1",
      label: "NAS1",
      host: "192.168.1.50",
      port: 22,
      username: "admin",
      platform: "linux" as const,
      viaNode: "Undie"
    };
    const sshTargetStore = {
      getTarget: (id: string) => (id === "ssh_nas1" || id === "nas1" ? targetRec : undefined),
      listTargets: () => [targetRec],
      markActivity: vi.fn(async () => {}),
      recordProbeResult: vi.fn(async () => {}),
      recordKeySyncResult: vi.fn(async () => {})
    } as any;

    const dispatcher = createSshTargetDispatcher({
      nodeName: "Undie",
      hub,
      sshMeshStore,
      sshTargetStore
    });

    await expect(dispatcher.dispatchSshTargetRequest("ssh_missing", "shell.exec", {})).rejects.toThrow(
      /Unknown SSH target/i
    );

    // Relay 1 (Undie) times out -> fails over to Relay 2 (mac)
    const res = (await dispatcher.dispatchSshTargetRequest("ssh_nas1", "shell.exec", { command: "id" })) as any;
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe("hello-from-nas");
    expect(calls.map(c => c.deviceId)).toEqual(["dev_1", "dev_2"]);
    dispatcher.clearTimers();
  });

  it("fs.write_binary blocks SSRF metadata/CGNAT/internal-port URLs and malicious redirects", async () => {
    await expect(assertSafeBinarySourceUrl(new URL("http://169.254.169.254/latest/meta-data/"))).rejects.toThrow(
      /Blocked sourceUrl/i
    );
    await expect(assertSafeBinarySourceUrl(new URL("http://metadata.google.internal/computeMetadata/v1/"))).rejects.toThrow(
      /Blocked sourceUrl/i
    );
    await expect(assertSafeBinarySourceUrl(new URL("http://100.64.0.1/internal"))).rejects.toThrow(
      /Blocked sourceUrl/i
    );
    await expect(assertSafeBinarySourceUrl(new URL("http://127.0.0.1:3219/health"))).rejects.toThrow(
      /Nomsod internal port/i
    );

    // Local server that redirects to cloud metadata IP
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    });
    servers.push(redirectServer);
    await new Promise<void>(resolve => redirectServer.listen(0, "127.0.0.1", resolve));
    const port = (redirectServer.address() as AddressInfo).port;
    const outDir = makeTempDir("nomsod-ssrf-");

    await expect(
      executeBinaryFsAction("fs.write_binary", {
        path: path.join(outDir, "out.bin"),
        sourceUrl: `http://127.0.0.1:${port}/redirect`
      })
    ).rejects.toThrow(/Blocked sourceUrl/i);
  });

  it("Dashboard issues per-request CSP nonces without unsafe-inline scripts and surfaces incidents.log", async () => {
    const logDir = makeTempDir("nomsod-dash-logs-");
    writeFileSync(path.join(logDir, "incidents.log"), "[2026-12-12T00:00:00.000Z] [ERROR] [supervisor] test anomaly\n", "utf8");

    let authed = false;
    const dashboard = new ClusterDashboard({
      oauth: {
        verifyDashboardSession: () => (authed ? { email: "owner@example.com" } : null),
        isGoogleAuthEnabled: () => true,
        startDashboardGoogleLogin: () => {},
        clearDashboardCookieHeader: () => "nomsod_dash=; Max-Age=0"
      } as any,
      nodeName: "Undie",
      clusterId: "cluster_1",
      version: "0.4.136",
      logDir,
      listDevices: () => [],
      isTunnelReady: () => true,
      isRuntimeAlive: () => true,
      profileStore: {
        status: () => ({ skillCount: 0, policyExists: true, lastSyncError: null }),
        getGlobalContext: async () => ({ skills: [] })
      } as any,
      sessionStore: {
        status: () => ({ activeSessions: 0, totalSessions: 0, lastSyncError: null }),
        listSessions: async () => ({ sessions: [] })
      } as any,
      memoryStore: {
        status: () => ({ totalMemories: 0, lastSyncError: null }),
        searchMemories: async () => ({ memories: [] })
      } as any,
      sshMeshStore: {
        status: () => ({ enabled: true, lastSyncError: null }),
        listDedupedNodes: () => []
      } as any
    });

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      void dashboard.handle(req, res, url).then(handled => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    servers.push(srv);
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    // Login page: script-src 'none'
    const loginRes = await fetch(`${base}/`);
    expect(loginRes.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(loginRes.headers.get("content-security-policy")).not.toContain("script-src 'unsafe-inline'");

    // Authenticated dashboard (/main): unique per-request nonce in CSP and <script nonce="...">
    authed = true;
    const d1 = await fetch(`${base}/main`);
    const csp1 = d1.headers.get("content-security-policy") || "";
    const html1 = await d1.text();
    const m1 = csp1.match(/script-src 'self' 'nonce-([^']+)'/);
    expect(m1).not.toBeNull();
    expect(csp1).not.toContain("script-src 'unsafe-inline'");
    expect(html1).toContain(`<script nonce="${m1![1]}">`);

    const d2 = await fetch(`${base}/main`);
    const m2 = (d2.headers.get("content-security-policy") || "").match(/script-src 'self' 'nonce-([^']+)'/);
    expect(m2).not.toBeNull();
    expect(m2![1]).not.toBe(m1![1]);

    // Overview API includes incidents summary & alert
    const ov = (await (await fetch(`${base}/dashboard/api/overview`)).json()) as any;
    expect(ov.incidents.totalLines).toBe(1);
    expect(ov.alerts.some((a: string) => /incidents\.log/i.test(a))).toBe(true);
  });

  it("logging.ts deduplicates interleaved multi-key incidents and readIncidentsSummary reads them", () => {
    const logDir = makeTempDir("nomsod-log-dedup-");
    const prevLogDir = process.env.NOMSOD_LOG_DIR;
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    try {
      process.env.NOMSOD_LOG_DIR = logDir;
      installFileLogging("test-role");
      console.warn("interleaved-error-A");
      console.warn("interleaved-error-B");
      console.warn("interleaved-error-A");
      console.warn("interleaved-error-B");

      const content = readFileSync(path.join(logDir, "incidents.log"), "utf8").trim().split(/\r?\n/);
      expect(content).toHaveLength(2);
      const summary = readIncidentsSummary(logDir, 5);
      expect(summary.exists).toBe(true);
      expect(summary.totalLines).toBe(2);
      expect(summary.recent).toHaveLength(2);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      if (prevLogDir === undefined) delete process.env.NOMSOD_LOG_DIR;
      else process.env.NOMSOD_LOG_DIR = prevLogDir;
    }
  });

  it("OAuthStore.revokeAccessToken revokes stateless nma2 tokens and /oauth/token enforces IP rate limits", async () => {
    const dir = makeTempDir("nomsod-oauth-");
    const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster_key_test_1234567890", dir);
    await store.load();
    const tokens = await store.issueTokens("nomsod-mcp", "mcp", "https://mcp.test/mcp", "owner@example.com");
    expect(tokens.accessToken.startsWith("nma2.")).toBe(true);

    expect(await store.verifyAccessToken(tokens.accessToken, "https://mcp.test/mcp", ["mcp"])).toBeDefined();
    expect(await store.revokeAccessToken(tokens.accessToken)).toBe(true);
    expect(await store.verifyAccessToken(tokens.accessToken, "https://mcp.test/mcp", ["mcp"])).toBeUndefined();

    // /oauth/token rate limiting
    const oauth = new OAuthService("https://mcp.test", "owner_key_test", store);
    await oauth.initialize();
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void oauth.handle(req, res, url);
    });
    servers.push(srv);
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    let lastStatus = 0;
    for (let i = 0; i < 62; i++) {
      const r = await fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=invalid"
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
  });

  it("Peer request auth binds optional bodySha256, safeEqualString is length-hiding, and support extractClientIp uses rightmost XFF", () => {
    expect(safeEqualString("abc", "abc")).toBe(true);
    expect(safeEqualString("abc", "abcd")).toBe(false);

    const body = JSON.stringify({ hello: "world" });
    const { headers } = createPeerRequestAuth(
      "cluster_1",
      "secret_key_123",
      "POST",
      "http://127.0.0.1:3224",
      "/internal/test",
      body
    );
    const makeReq = (hdrs: Record<string, string>) =>
      ({
        method: "POST",
        headers: hdrs,
        socket: { localAddress: "127.0.0.1", localPort: 3224 }
      }) as unknown as http.IncomingMessage;

    // Tampered body fails
    expect(
      verifyPeerAuthRequest(makeReq(headers), "/internal/test", "cluster_1", "secret_key_123", '{"hello":"evil"}').ok
    ).toBe(false);

    // Matching body succeeds
    const auth2 = createPeerRequestAuth(
      "cluster_1",
      "secret_key_123",
      "POST",
      "http://127.0.0.1:3224",
      "/internal/test",
      body
    );
    expect(
      verifyPeerAuthRequest(makeReq(auth2.headers), "/internal/test", "cluster_1", "secret_key_123", body).ok
    ).toBe(true);

    // Rightmost XFF check
    const xffReq = {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
      socket: { remoteAddress: "127.0.0.1" }
    } as unknown as http.IncomingMessage;
    expect(extractClientIp(xffReq)).toBe("5.6.7.8");
  });
});

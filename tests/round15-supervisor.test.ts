import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeManager } from "../src/supervisor/runtime-manager.js";
import { ReleaseManager } from "../src/supervisor/release-manager.js";
import {
  ClusterUpstreamMcpStore,
  assertSafeHttpUpstreamUrl,
  getBlockedLoopbackPorts
} from "../src/supervisor/upstream-mcp-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import {
  ClusterSecretsStore,
  encryptClusterSecret
} from "../src/supervisor/cluster-secrets-store.js";
import {
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";

const CLUSTER_ID = "round15-test-cluster";
const CLUSTER_KEY = "round15-super-secret-cluster-key-2026";

describe("Round 15 Slice B: Supervisor, RuntimeManager & Cluster Stores", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>
  ): Promise<{ port: number; url: string; server: http.Server }> {
    const server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    return { port: addr.port, url: `http://127.0.0.1:${addr.port}`, server };
  }

  it("P0-1: RuntimeManager.proxy() strips spoofed x-nomsod-runtime-key and injects controlKey", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    const fakeRuntime = await startServer((req, res) => {
      seenHeaders = { ...req.headers };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const controlKey = "nsc_real_control_key_12345";
    const rm = new RuntimeManager(
      process.cwd(),
      3221,
      controlKey,
      [fakeRuntime.port, fakeRuntime.port + 1],
      new ReleaseManager(process.cwd())
    );

    const fakeProc = new EventEmitter() as any;
    fakeProc.pid = 99999;
    fakeProc.exitCode = null;
    fakeProc.signalCode = null;
    fakeProc.killed = false;
    (rm as any).active = {
      id: "rel-test-1",
      main: "index.js",
      createdAt: new Date().toISOString(),
      port: fakeRuntime.port,
      process: fakeProc,
      inFlight: 0,
      draining: false,
      plannedStop: false
    };

    const proxyServer = await startServer((req, res) => {
      rm.proxy(req, res);
    });

    const resp = await fetch(`${proxyServer.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nomsod-runtime-key": "spoofed-attacker-key",
        authorization: "Bearer should-be-stripped",
        "x-custom-test": "keep-me"
      },
      body: JSON.stringify({ ping: true })
    });

    expect(resp.status).toBe(200);
    expect(seenHeaders["x-nomsod-runtime-key"]).toBe(controlKey);
    expect(seenHeaders.authorization).toBeUndefined();
    expect(seenHeaders["x-custom-test"]).toBe("keep-me");
  });

  it("P2-6: RuntimeManager.drainAndStop() keeps runtime in draining until exit, clears SIGKILL timer, and prevents double-stop", async () => {
    vi.useFakeTimers();

    const rm = new RuntimeManager(
      process.cwd(),
      3221,
      "nsc_key",
      [3220, 3222],
      new ReleaseManager(process.cwd()),
      30_000
    );

    const kills: string[] = [];
    const fakeProc = new EventEmitter() as any;
    fakeProc.pid = 42424;
    fakeProc.exitCode = null;
    fakeProc.signalCode = null;
    fakeProc.killed = false;
    fakeProc.kill = vi.fn((signal: string) => {
      kills.push(signal);
      return true;
    });

    const rt = {
      id: "rel-drain-1",
      main: "index.js",
      createdAt: new Date().toISOString(),
      port: 3220,
      process: fakeProc,
      inFlight: 0,
      draining: false,
      plannedStop: false
    };

    (rm as any).drainAndStop(rt);
    expect((rm as any).draining.has("rel-drain-1")).toBe(true);

    // Advance 500ms: SIGTERM is sent, but process has not exited yet -> must stay in draining
    await vi.advanceTimersByTimeAsync(500);
    expect(kills).toEqual(["SIGTERM"]);
    expect((rm as any).draining.has("rel-drain-1")).toBe(true);
    expect(rm.status().draining).toHaveLength(1);

    // Concurrent clearDrainingOnPort should not send a second SIGTERM
    const clearPromise = (rm as any).clearDrainingOnPort(3220);
    expect(kills).toEqual(["SIGTERM"]);

    // Process exits -> removed from draining, SIGKILL timer cleared
    fakeProc.exitCode = 0;
    fakeProc.emit("exit", 0, null);
    await clearPromise;

    expect((rm as any).draining.has("rel-drain-1")).toBe(false);
    expect(rm.status().draining).toHaveLength(0);

    // Advance past 5s SIGKILL window -> SIGKILL must NOT be sent
    await vi.advanceTimersByTimeAsync(6_000);
    expect(kills).toEqual(["SIGTERM"]);
  });

  it("P2-5: getBlockedLoopbackPorts() includes 3224 and derived +1/+2/+3/+5 for custom NOMSOD_GATEWAY_PORT", () => {
    const prevGatewayPort = process.env.NOMSOD_GATEWAY_PORT;
    try {
      delete process.env.NOMSOD_GATEWAY_PORT;
      const defaultPorts = getBlockedLoopbackPorts();
      expect(defaultPorts.has(3219)).toBe(true);
      expect(defaultPorts.has(3224)).toBe(true);
      expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.1:3224/health")).toThrow(/internal Nomsod loopback port/i);

      process.env.NOMSOD_GATEWAY_PORT = "4100";
      const customPorts = getBlockedLoopbackPorts();
      expect(customPorts.has(4100)).toBe(true);
      expect(customPorts.has(4101)).toBe(true);
      expect(customPorts.has(4102)).toBe(true);
      expect(customPorts.has(4103)).toBe(true);
      expect(customPorts.has(4105)).toBe(true);
      expect(customPorts.has(4104)).toBe(false);

      expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.1:4105/internal")).toThrow(/internal Nomsod loopback port/i);
      expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.1:4104/ok")).not.toThrow();
    } finally {
      if (prevGatewayPort === undefined) delete process.env.NOMSOD_GATEWAY_PORT;
      else process.env.NOMSOD_GATEWAY_PORT = prevGatewayPort;
    }
  });

  it("P2-8: ClusterMemoryStore.pullFromPeer() skips expired remote tombstones", async () => {
    const dir = await makeTempDir("nomsod-r15-mem-");
    const nowMs = 1_796_900_000_000;
    const retentionDays = 10;
    const expiredTs = nowMs - (retentionDays + 5) * 24 * 60 * 60 * 1000;
    const freshTs = nowMs - 2 * 24 * 60 * 60 * 1000;

    const peer = await startServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const auth = verifyPeerAuthRequest(req, url.pathname + url.search, CLUSTER_ID, CLUSTER_KEY);
      if (!auth.ok) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (url.pathname === "/peer/memories/manifest") {
        const body = JSON.stringify({
          version: 1,
          nodeName: "PEER",
          updatedAtMs: nowMs,
          entries: {
            "expired-tombstone": {
              memoryId: "expired-tombstone",
              sha256: "",
              bytes: 0,
              updatedAtMs: expiredTs,
              originNode: "PEER",
              deleted: true
            },
            "fresh-tombstone": {
              memoryId: "fresh-tombstone",
              sha256: "",
              bytes: 0,
              updatedAtMs: freshTs,
              originNode: "PEER",
              deleted: true
            }
          }
        });
        const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-res-sig": sig });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const store = new ClusterMemoryStore({
      rootDir: dir,
      nodeName: "UNDIE",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY,
      tombstoneRetentionDays: retentionDays,
      now: () => nowMs,
      resolvePeers: async () => [peer.url]
    });
    await store.initialize();

    const syncRes = await store.syncWithPeers();
    expect(syncRes.peersReached).toBe(1);
    // Only the fresh tombstone is applied; the expired tombstone is skipped
    expect(syncRes.applied).toBe(1);

    const manifestRaw = await fs.readFile(path.join(dir, "data", "memories", ".memories-manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw);
    expect(manifest.entries["expired-tombstone"]).toBeUndefined();
    expect(manifest.entries["fresh-tombstone"]?.deleted).toBe(true);
  });

  it("P2-9: ClusterSecretsStore continues syncing remaining entries when one peer entry is malformed", async () => {
    const dir = await makeTempDir("nomsod-r15-secrets-");
    const nowMs = 1_796_900_000_000;
    const corruptRaw = "{not valid json!!!";
    const corruptSha = sha256Utf8(corruptRaw);

    const validEnv = encryptClusterSecret("VALID_AFTER_CORRUPT", "secret-val-ok", CLUSTER_KEY, {
      updatedAtMs: nowMs - 1000,
      originNode: "PEER"
    });
    const validRaw = JSON.stringify(validEnv, null, 2) + "\n";
    const validSha = sha256Utf8(validRaw);

    const peer = await startServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const auth = verifyPeerAuthRequest(req, url.pathname + url.search, CLUSTER_ID, CLUSTER_KEY);
      if (!auth.ok) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (url.pathname === "/internal/cluster-secrets/manifest") {
        const body = JSON.stringify({
          version: 1,
          updatedAtMs: nowMs,
          entries: {
            CORRUPT_FIRST: {
              key: "CORRUPT_FIRST",
              sha256: corruptSha,
              bytes: Buffer.byteLength(corruptRaw, "utf8"),
              updatedAtMs: nowMs - 2000,
              originNode: "PEER"
            },
            VALID_AFTER_CORRUPT: {
              key: "VALID_AFTER_CORRUPT",
              sha256: validSha,
              bytes: Buffer.byteLength(validRaw, "utf8"),
              updatedAtMs: nowMs - 1000,
              originNode: "PEER"
            }
          }
        });
        const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(body);
        return;
      }
      if (url.pathname === "/internal/cluster-secrets/file") {
        const key = url.searchParams.get("key");
        const content = key === "CORRUPT_FIRST" ? corruptRaw : key === "VALID_AFTER_CORRUPT" ? validRaw : null;
        if (!content) {
          res.writeHead(404);
          res.end();
          return;
        }
        const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, content);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(content);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const store = new ClusterSecretsStore({
      rootDir: dir,
      nodeName: "UNDIE",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY,
      now: () => nowMs,
      resolvePeers: async () => [peer.url]
    });
    await store.initialize();

    const syncRes = await store.syncWithPeers();
    expect(syncRes.peersReached).toBe(1);
    expect(syncRes.applied).toBe(1);
    expect(await store.has("CORRUPT_FIRST")).toBe(false);
    expect(await store.has("VALID_AFTER_CORRUPT")).toBe(true);
    expect((await store.getDecryptedMap()).VALID_AFTER_CORRUPT).toBe("secret-val-ok");
    expect(store.status().lastSyncError).toBeTruthy();
  });

  it("P2-9: ClusterUpstreamMcpStore continues syncing remaining entries when one peer entry is malformed", async () => {
    const dir = await makeTempDir("nomsod-r15-umcp-");
    const nowMs = 1_796_900_000_000;
    const corruptRaw = "{malformed json payload";
    const corruptSha = sha256Utf8(corruptRaw);

    const validRecord = {
      version: 1,
      id: "good-mcp",
      name: "Good MCP",
      description: "Valid record after corrupt one",
      transport: "stdio",
      enabled: true,
      command: "node",
      args: ["server.js"],
      tags: ["test"],
      originNode: "PEER",
      createdAtMs: nowMs - 1000,
      updatedAtMs: nowMs - 1000
    };
    const validRaw = JSON.stringify(validRecord, null, 2) + "\n";
    const validSha = sha256Utf8(validRaw);

    const peer = await startServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const auth = verifyPeerAuthRequest(req, url.pathname + url.search, CLUSTER_ID, CLUSTER_KEY);
      if (!auth.ok) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (url.pathname === "/internal/upstream-mcps/manifest") {
        const body = JSON.stringify({
          version: 1,
          nodeName: "PEER",
          updatedAtMs: nowMs,
          entries: {
            "bad-mcp": {
              id: "bad-mcp",
              sha256: corruptSha,
              bytes: Buffer.byteLength(corruptRaw, "utf8"),
              updatedAtMs: nowMs - 2000,
              originNode: "PEER"
            },
            "good-mcp": {
              id: "good-mcp",
              sha256: validSha,
              bytes: Buffer.byteLength(validRaw, "utf8"),
              updatedAtMs: nowMs - 1000,
              originNode: "PEER"
            }
          }
        });
        const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(body);
        return;
      }
      if (url.pathname === "/internal/upstream-mcps/file") {
        const id = url.searchParams.get("id");
        const content = id === "bad-mcp" ? corruptRaw : id === "good-mcp" ? validRaw : null;
        if (!content) {
          res.writeHead(404);
          res.end();
          return;
        }
        const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, content);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(content);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const store = new ClusterUpstreamMcpStore({
      rootDir: dir,
      nodeName: "UNDIE",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY,
      now: () => nowMs,
      resolvePeers: async () => [peer.url]
    });
    await store.initialize();

    const syncRes = await store.syncWithPeers();
    expect(syncRes.peersReached).toBe(1);
    expect(syncRes.applied).toBe(1);
    expect(await store.get("bad-mcp")).toBeNull();
    expect((await store.get("good-mcp"))?.name).toBe("Good MCP");
    expect(store.status().lastSyncError).toBeTruthy();
  });

  it("P2-4 & P2-7: supervisor main.ts sets controlServer timeouts before listen and guards Mac housekeeping ticks", async () => {
    const mainSource = await fs.readFile(path.resolve("src/supervisor/main.ts"), "utf8");
    const housekeepingSource = await fs.readFile(path.resolve("src/supervisor/mac-housekeeping.ts"), "utf8");

    const keepAliveIdx = mainSource.indexOf("controlServer.keepAliveTimeout = 65_000;");
    const headersTimeoutIdx = mainSource.indexOf("controlServer.headersTimeout = 70_000;");
    const requestTimeoutIdx = mainSource.indexOf("controlServer.requestTimeout = 330_000;");
    const listenIdx = mainSource.indexOf("controlServer.listen(");

    expect(keepAliveIdx).toBeGreaterThan(-1);
    expect(headersTimeoutIdx).toBeGreaterThan(-1);
    expect(requestTimeoutIdx).toBeGreaterThan(-1);
    expect(listenIdx).toBeGreaterThan(requestTimeoutIdx);

    expect(housekeepingSource).toContain("let agentCheckInFlight = false;");
    expect(housekeepingSource).toContain("if (agentCheckInFlight) return;");
    expect(housekeepingSource).toContain("agentCheckInFlight = false;");

    expect(housekeepingSource).toContain("let tunnelCheckInFlight = false;");
    expect(housekeepingSource).toContain("if (tunnelCheckInFlight) return;");
    expect(housekeepingSource).toContain("tunnelCheckInFlight = false;");
  });
});

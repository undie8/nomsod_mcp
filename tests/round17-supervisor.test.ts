import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { getBlockedNomsodInternalPorts } from "../src/supervisor/cluster-sync-utils.js";
import {
  ClusterRelayStore,
  assertSafeRelayUrl,
  getBlockedNomsodPorts,
  sendPinnedRelayHttp
} from "../src/supervisor/relay-store.js";
import {
  ClusterUpstreamMcpStore,
  assertSafeHttpUpstreamUrl,
  getBlockedLoopbackPorts,
  postPinnedUpstreamHttp
} from "../src/supervisor/upstream-mcp-store.js";
import { ClusterSecretsStore } from "../src/supervisor/cluster-secrets-store.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { EnrollmentService } from "../src/supervisor/enrollment.js";
import { ReleaseManager } from "../src/supervisor/release-manager.js";
import { RuntimeManager } from "../src/supervisor/runtime-manager.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; port: number; baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  for (const s of activeServers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Round 17 Slice B: Supervisor fixes", () => {
  // ── Fix 1: Header normalization, mid-stream abort, and req.destroy() ────────
  describe("Fix 1: sendPinnedRelayHttp & postPinnedUpstreamHttp", () => {
    it("strips mixed-case Content-Length, Transfer-Encoding, and Host headers and sets exact content-length", async () => {
      let seenRelayHeaders: http.IncomingHttpHeaders = {};
      let seenUpstreamHeaders: http.IncomingHttpHeaders = {};

      const { baseUrl } = await startServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", c => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          if (req.url === "/relay") {
            seenRelayHeaders = req.headers;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, len: Buffer.concat(chunks).byteLength }));
          } else {
            seenUpstreamHeaders = req.headers;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
          }
        });
      });

      const body = JSON.stringify({ hello: "world" });
      const expectedLen = String(Buffer.byteLength(body, "utf8"));

      const relayRes = await sendPinnedRelayHttp(
        `${baseUrl}/relay`,
        "POST",
        {
          "Content-Length": "99999",
          "Transfer-Encoding": "chunked",
          "Host": "evil.example.com",
          "X-Custom": "kept"
        },
        body,
        5_000
      );
      expect(relayRes.ok).toBe(true);
      expect(seenRelayHeaders["content-length"]).toBe(expectedLen);
      expect(seenRelayHeaders["transfer-encoding"]).toBeUndefined();
      expect(seenRelayHeaders["host"]).not.toBe("evil.example.com");
      expect(seenRelayHeaders["x-custom"]).toBe("kept");

      const upstreamRes = await postPinnedUpstreamHttp(
        `${baseUrl}/mcp`,
        {
          "CONTENT-LENGTH": "12345",
          "Transfer-Encoding": "chunked",
          "HOST": "spoofed.local",
          "X-Upstream": "yes"
        },
        body,
        5_000
      );
      expect(upstreamRes.status).toBe(200);
      expect(seenUpstreamHeaders["content-length"]).toBe(expectedLen);
      expect(seenUpstreamHeaders["transfer-encoding"]).toBeUndefined();
      expect(seenUpstreamHeaders["host"]).not.toBe("spoofed.local");
      expect(seenUpstreamHeaders["x-upstream"]).toBe("yes");
    });

    it("rejects on mid-stream server abort in both sendPinnedRelayHttp and postPinnedUpstreamHttp", async () => {
      const { baseUrl } = await startServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": "1000"
        });
        res.write("{\"partial\":");
        setTimeout(() => {
          res.socket?.destroy();
        }, 20);
      });

      await expect(
        sendPinnedRelayHttp(`${baseUrl}/abort`, "POST", {}, "{}", 5_000)
      ).rejects.toThrow(/aborted|prematurely|hang up|closed|ECONNRESET/i);

      await expect(
        postPinnedUpstreamHttp(`${baseUrl}/abort`, {}, "{}", 5_000)
      ).rejects.toThrow(/aborted|prematurely|hang up|closed|ECONNRESET/i);
    });

    it("destroys request and response on oversize response", async () => {
      const { baseUrl } = await startServer((req, res) => {
        if (req.url === "/relay-big") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("A".repeat(128 * 1024));
          res.end();
        } else {
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": String(16 * 1024 * 1024)
          });
          res.write("{\"big\":true}");
        }
      });

      const relayRes = await sendPinnedRelayHttp(`${baseUrl}/relay-big`, "POST", {}, "{}", 5_000);
      expect(relayRes.ok).toBe(true);
      expect(Buffer.byteLength(relayRes.bodyText, "utf8")).toBe(64 * 1024);

      await expect(
        postPinnedUpstreamHttp(`${baseUrl}/upstream-big`, {}, "{}", 5_000)
      ).rejects.toThrow(/exceeded/i);
    });
  });

  // ── Fix 2: ClusterSecretsStore.initialize() stale .enc.json resurrection ────
  describe("Fix 2: ClusterSecretsStore.initialize() stale .enc.json handling", () => {
    it("unlinks stale .enc.json instead of resurrecting when manifest has newer/equal tombstone", async () => {
      const rootDir = await makeTempDir("nomsod-r17-secrets-tomb-");
      const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      let nowMs = 1_700_000_000_000;

      const store1 = new ClusterSecretsStore({
        rootDir,
        nodeName: "node-a",
        clusterId: "cluster-1",
        clusterKey: key,
        now: () => nowMs
      });
      await store1.initialize();
      await store1.set("API_SECRET", "super-secret-value");

      const storeDir = store1.status().storeDir;
      const encPath = path.join(storeDir, "API_SECRET.enc.json");
      const staleEncRaw = await fs.readFile(encPath, "utf8");

      nowMs += 10_000;
      await store1.delete("API_SECRET");

      // Simulate stale .enc.json left behind or restored on disk
      await fs.writeFile(encPath, staleEncRaw, "utf8");

      const store2 = new ClusterSecretsStore({
        rootDir,
        nodeName: "node-a",
        clusterId: "cluster-1",
        clusterKey: key,
        now: () => nowMs + 1_000
      });
      await store2.initialize();

      expect(store2.status().keys).not.toContain("API_SECRET");
      await expect(fs.access(encPath)).rejects.toThrow();

      const manifestRaw = await fs.readFile(path.join(storeDir, ".cluster-secrets-manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw);
      expect(manifest.entries.API_SECRET?.deleted).toBe(true);
    });

    it("does not move updatedAtMs backward on non-deleted sha conflicts", async () => {
      const rootDir = await makeTempDir("nomsod-r17-secrets-conflict-");
      const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const t1 = 1_700_000_000_000;
      const t2 = t1 + 50_000;

      const store1 = new ClusterSecretsStore({
        rootDir,
        nodeName: "node-a",
        clusterId: "cluster-1",
        clusterKey: key,
        now: () => t1
      });
      await store1.initialize();
      await store1.set("CONFLICT_KEY", "old-val");
      const storeDir = store1.status().storeDir;
      const encPath = path.join(storeDir, "CONFLICT_KEY.enc.json");
      const olderRaw = await fs.readFile(encPath, "utf8");

      // Case A: manifest has newer updatedAtMs (t2) than disk (t1)
      const manifestPath = path.join(storeDir, ".cluster-secrets-manifest.json");
      const m1 = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      m1.entries.CONFLICT_KEY.updatedAtMs = t2;
      m1.entries.CONFLICT_KEY.sha256 = "f".repeat(64);
      await fs.writeFile(manifestPath, JSON.stringify(m1, null, 2), "utf8");

      const store2 = new ClusterSecretsStore({
        rootDir,
        nodeName: "node-a",
        clusterId: "cluster-1",
        clusterKey: key,
        now: () => t2 + 1_000
      });
      await store2.initialize();
      const mAfterA = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      expect(mAfterA.entries.CONFLICT_KEY.updatedAtMs).toBe(t1);
      expect(mAfterA.entries.CONFLICT_KEY.sha256).not.toBe("f".repeat(64));

      // Case B: disk has equal updatedAtMs (t1) but different sha -> advances to existing.updatedAtMs + 1
      m1.entries.CONFLICT_KEY.updatedAtMs = t1;
      m1.entries.CONFLICT_KEY.sha256 = "e".repeat(64);
      await fs.writeFile(manifestPath, JSON.stringify(m1, null, 2), "utf8");
      await fs.writeFile(encPath, olderRaw, "utf8");

      const store3 = new ClusterSecretsStore({
        rootDir,
        nodeName: "node-a",
        clusterId: "cluster-1",
        clusterKey: key,
        now: () => t2 + 2_000
      });
      await store3.initialize();
      const mAfterB = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      expect(mAfterB.entries.CONFLICT_KEY.updatedAtMs).toBe(t1 + 1);
    });
  });

  // ── Fix 3: Delete-wins tie-breaker in upstream-mcp-store & profile-store ────
  describe("Fix 3: Delete-wins tie-breaker at equal updatedAtMs", () => {
    it("upstream-mcp-store: remote tombstone beats local active at equal updatedAtMs even with smaller originNode", async () => {
      const dirLocal = await makeTempDir("nomsod-r17-umcp-local-");
      const dirRemote = await makeTempDir("nomsod-r17-umcp-remote-");
      const clusterKey = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
      const fixedNow = 1_700_000_100_000;

      const remoteStore = new ClusterUpstreamMcpStore({
        rootDir: dirRemote,
        nodeName: "aaa-node",
        clusterId: "c1",
        clusterKey,
        now: () => fixedNow
      });
      await remoteStore.initialize();
      await remoteStore.save({
        id: "demo-mcp",
        name: "Demo",
        transport: "stdio",
        command: "node"
      });
      await remoteStore.delete("demo-mcp");

      const { baseUrl } = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        void remoteStore.servePeerHttp(req, res, url).then(handled => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });

      const localStore = new ClusterUpstreamMcpStore({
        rootDir: dirLocal,
        nodeName: "zzz-node",
        clusterId: "c1",
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => fixedNow
      });
      await localStore.initialize();
      await localStore.save({
        id: "demo-mcp",
        name: "Demo",
        transport: "stdio",
        command: "node"
      });

      // Ensure exact same updatedAtMs (save incremented or kept fixedNow)
      const manifestPath = path.join(localStore.storeDir, ".upstream-mcps-manifest.json");
      const rManifest = JSON.parse(
        await fs.readFile(path.join(remoteStore.storeDir, ".upstream-mcps-manifest.json"), "utf8")
      );
      const lManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      const sharedTs = rManifest.entries["demo-mcp"].updatedAtMs;
      lManifest.entries["demo-mcp"].updatedAtMs = sharedTs;
      await fs.writeFile(manifestPath, JSON.stringify(lManifest, null, 2), "utf8");

      const localReloaded = new ClusterUpstreamMcpStore({
        rootDir: dirLocal,
        nodeName: "zzz-node",
        clusterId: "c1",
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => sharedTs
      });
      await localReloaded.initialize();
      await localReloaded.syncWithPeers();

      const list = await localReloaded.list();
      expect(list.find(x => x.id === "demo-mcp")).toBeUndefined();
    });

    it("profile-store: remote tombstone beats local active at equal updatedAtMs even with smaller originNode", async () => {
      const dirLocal = await makeTempDir("nomsod-r17-prof-local-");
      const dirRemote = await makeTempDir("nomsod-r17-prof-remote-");
      const clusterKey = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
      const fixedNow = 1_700_000_200_000;

      const remoteStore = new ClusterProfileStore({
        rootDir: dirRemote,
        nodeName: "aaa-node",
        clusterId: "c1",
        clusterKey,
        now: () => fixedNow
      });
      await remoteStore.initialize();
      await remoteStore.saveGlobalSkill({
        name: "tie-skill",
        content: "---\nname: tie-skill\ndescription: test\n---\nbody\n"
      });
      await remoteStore.deleteGlobalSkill({ name: "tie-skill" });

      const { baseUrl } = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        void remoteStore.servePeerHttp(req, res, url).then(handled => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });

      const localStore = new ClusterProfileStore({
        rootDir: dirLocal,
        nodeName: "zzz-node",
        clusterId: "c1",
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => fixedNow
      });
      await localStore.initialize();
      await localStore.saveGlobalSkill({
        name: "tie-skill",
        content: "---\nname: tie-skill\ndescription: test\n---\nbody\n"
      });

      const rManifest = JSON.parse(
        await fs.readFile(path.join(remoteStore.profileDir, ".profile-manifest.json"), "utf8")
      );
      const lManifestPath = path.join(localStore.profileDir, ".profile-manifest.json");
      const lManifest = JSON.parse(await fs.readFile(lManifestPath, "utf8"));
      const relKey = "skills/tie-skill/SKILL.md";
      const sharedTs = rManifest.entries[relKey].updatedAtMs;
      lManifest.entries[relKey].updatedAtMs = sharedTs;
      await fs.writeFile(lManifestPath, JSON.stringify(lManifest, null, 2), "utf8");

      const localReloaded = new ClusterProfileStore({
        rootDir: dirLocal,
        nodeName: "zzz-node",
        clusterId: "c1",
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => sharedTs
      });
      await localReloaded.initialize();
      await localReloaded.syncWithPeers();

      const ctx = await localReloaded.getGlobalContext();
      expect(ctx.skills.find(s => s.name === "tie-skill")).toBeUndefined();
    });
  });

  // ── Fix 4: Relay sync peersReached & lastSyncError accuracy ─────────────────
  describe("Fix 4: ClusterRelayStore peersReached & lastSyncError accuracy", () => {
    it("does not count failed/non-200 peers in peersReached and preserves per-peer errors in lastSyncError", async () => {
      const dirA = await makeTempDir("nomsod-r17-relay-a-");
      const dirB = await makeTempDir("nomsod-r17-relay-b-");
      const clusterKey = "1122334455667788112233445566778811223344556677881122334455667788";

      const goodPeer = new ClusterRelayStore({
        rootDir: dirB,
        nodeName: "peer-good",
        clusterId: "c1",
        clusterKey
      });
      await goodPeer.initialize();

      const goodSrv = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        void goodPeer.servePeerHttp(req, res, url).then(handled => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });

      const status500Srv = await startServer((_req, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
      });

      const badSigSrv = await startServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-nomsod-peer-sig": "0".repeat(64)
        });
        res.end(JSON.stringify({ version: 1, nodeName: "bad", updatedAtMs: 0, entries: {} }));
      });

      let peers = [status500Srv.baseUrl, badSigSrv.baseUrl, goodSrv.baseUrl];
      const store = new ClusterRelayStore({
        rootDir: dirA,
        nodeName: "node-local",
        clusterId: "c1",
        clusterKey,
        resolvePeers: async () => peers,
        log: () => {}
      });
      await store.initialize();

      const res1 = await store.syncWithPeers();
      expect(res1.peersReached).toBe(1);
      expect(store.status().lastSyncPeersReached).toBe(1);
      expect(store.status().lastSyncError).toMatch(/Invalid peer signature/i);

      // When all peers succeed, lastSyncError clears to null
      peers = [goodSrv.baseUrl];
      const res2 = await store.syncWithPeers();
      expect(res2.peersReached).toBe(1);
      expect(store.status().lastSyncError).toBeNull();
    });
  });

  // ── Fix 5: Corrupt redeemed-invites.json self-healing ───────────────────────
  describe("Fix 5: EnrollmentService corrupt redeemed-invites.json self-healing", () => {
    it("quarantines corrupt redeemed-invites.json and succeeds in bootstrap()", async () => {
      const rootDir = await makeTempDir("nomsod-r17-enroll-");
      const dataDir = path.join(rootDir, "data");
      await fs.mkdir(dataDir, { recursive: true });
      const redeemedPath = path.join(dataDir, "redeemed-invites.json");
      await fs.writeFile(redeemedPath, "{ not valid json !!!", "utf8");

      const prevKey = process.env.NOMSOD_CLUSTER_KEY;
      process.env.NOMSOD_CLUSTER_KEY = "a".repeat(64);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const svc = new EnrollmentService(
          rootDir,
          "https://nomsod.example.com",
          "pairing-tok",
          "owner-key",
          "cluster-r17",
          3219,
          3221,
          undefined,
          "node-issuer"
        );
        const invite = svc.createInvite("any", 300);
        const bundle = await svc.bootstrap(invite.token, "windows");
        expect(bundle).toBeDefined();
        expect(bundle?.clusterId).toBe("cluster-r17");

        // Replay of the same token must still be rejected
        const replay = await svc.bootstrap(invite.token, "windows");
        expect(replay).toBeUndefined();

        const files = await fs.readdir(dataDir);
        expect(files.some(f => f.startsWith("redeemed-invites.json.corrupt-"))).toBe(true);
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
        if (prevKey === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
        else process.env.NOMSOD_CLUSTER_KEY = prevKey;
      }
    });
  });

  // ── Fix 6: RuntimeManager.proxy() upstream abort handling ───────────────────
  describe("Fix 6: RuntimeManager.proxy() upstream mid-stream abort", () => {
    it("destroys downstream client response when upstream aborts mid-stream", async () => {
      const rootDir = await makeTempDir("nomsod-r17-rtproxy-");
      const upstreamSrv = await startServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-length": "500"
        });
        res.write("partial-data");
        setTimeout(() => {
          res.socket?.destroy();
        }, 25);
      });

      const releaseMgr = new ReleaseManager(rootDir);
      const rtMgr = new RuntimeManager(rootDir, 3220, "ctrl-key", [3222, 3223], releaseMgr);
      // Inject a minimal active runtime pointing at our test upstream server
      (rtMgr as any).active = {
        id: "rel-1",
        dir: rootDir,
        main: path.join(rootDir, "main.js"),
        createdAt: new Date().toISOString(),
        port: upstreamSrv.port,
        process: { pid: 999999, exitCode: null, signalCode: null, killed: false },
        inFlight: 0,
        draining: false,
        plannedStop: false
      };

      const proxySrv = await startServer((req, res) => {
        rtMgr.proxy(req, res);
      });

      const outcome = await new Promise<{ abortedOrErrored: boolean; complete: boolean }>((resolve) => {
        const req = http.get(`${proxySrv.baseUrl}/stream`, res => {
          let sawAborted = false;
          res.on("data", () => {});
          res.on("aborted", () => {
            sawAborted = true;
          });
          res.on("error", () => {
            resolve({ abortedOrErrored: true, complete: res.complete });
          });
          res.on("close", () => {
            resolve({ abortedOrErrored: sawAborted || !res.complete, complete: res.complete });
          });
        });
        req.on("error", () => {
          resolve({ abortedOrErrored: true, complete: false });
        });
      });

      expect(outcome.abortedOrErrored).toBe(true);
      expect(outcome.complete).toBe(false);
    });
  });

  // ── Fix 7: Shared Nomsod internal-port SSRF guard ───────────────────────────
  describe("Fix 7: Shared Nomsod internal-port SSRF guard", () => {
    it("blocks Nomsod internal ports on loopback and RFC1918 LAN while allowing non-Nomsod LAN ports", () => {
      const prevInternal = process.env.NOMSOD_INTERNAL_PORT;
      const prevGateway = process.env.NOMSOD_GATEWAY_PORT;
      process.env.NOMSOD_INTERNAL_PORT = "45678";
      process.env.NOMSOD_GATEWAY_PORT = "41000";

      try {
        const shared = getBlockedNomsodInternalPorts();
        expect(shared.has(3219)).toBe(true);
        expect(shared.has(3223)).toBe(true);
        expect(shared.has(3225)).toBe(true);
        expect(shared.has(3232)).toBe(true);
        expect(shared.has(34101)).toBe(true);
        expect(shared.has(34122)).toBe(true);
        expect(shared.has(45678)).toBe(true);
        expect(shared.has(41001)).toBe(true);
        expect(shared.has(41002)).toBe(true);
        expect(shared.has(41003)).toBe(true);
        expect(shared.has(41005)).toBe(true);

        // Both stores delegate to the shared set
        expect(getBlockedNomsodPorts().has(45678)).toBe(true);
        expect(getBlockedLoopbackPorts().has(45678)).toBe(true);
        expect(getBlockedLoopbackPorts().has(34122)).toBe(true);

        // Blocked on loopback AND RFC1918 LAN for both relay and upstream MCP
        expect(() => assertSafeRelayUrl("http://127.0.0.1:3223/hook", "webhook")).toThrow();
        expect(() => assertSafeRelayUrl("http://192.168.1.10:3222/hook", "webhook")).toThrow();
        expect(() => assertSafeRelayUrl("http://10.0.0.5:34122/hook", "webhook")).toThrow();
        expect(() => assertSafeRelayUrl("http://172.16.0.2:45678/hook", "webhook")).toThrow();

        expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.1:3223/mcp")).toThrow();
        expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.10:3222/mcp")).toThrow();
        expect(() => assertSafeHttpUpstreamUrl("http://10.0.0.5:34122/mcp")).toThrow();
        expect(() => assertSafeHttpUpstreamUrl("http://172.16.0.2:45678/mcp")).toThrow();

        // Non-Nomsod RFC1918 LAN ports MUST remain allowed by design
        expect(() => assertSafeRelayUrl("http://192.168.1.50:8080/hook", "webhook")).not.toThrow();
        expect(() => assertSafeRelayUrl("http://10.0.0.25:9090/hook", "webhook")).not.toThrow();
        expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.50:8080/mcp")).not.toThrow();
        expect(() => assertSafeHttpUpstreamUrl("http://10.0.0.25:9090/mcp")).not.toThrow();
        expect(() => assertSafeHttpUpstreamUrl("http://172.20.1.5:3000/mcp")).not.toThrow();
      } finally {
        if (prevInternal === undefined) delete process.env.NOMSOD_INTERNAL_PORT;
        else process.env.NOMSOD_INTERNAL_PORT = prevInternal;
        if (prevGateway === undefined) delete process.env.NOMSOD_GATEWAY_PORT;
        else process.env.NOMSOD_GATEWAY_PORT = prevGateway;
      }
    });
  });

  // ── Fix 8: Bounded output + unref timer + child cancellation ────────────────
  describe("Fix 8: ReleaseManager bounded output & child cancellation + RuntimeManager.shutdown()", () => {
    it("caps runProcess() stdout/stderr at 256 KiB rolling tail", async () => {
      const rootDir = await makeTempDir("nomsod-r17-relcap-");
      const releaseMgr = new ReleaseManager(rootDir);

      const script = [
        "process.stdout.write('A'.repeat(300 * 1024) + 'TAIL_STDOUT_MARKER');",
        "process.stderr.write('B'.repeat(300 * 1024) + 'TAIL_STDERR_MARKER');"
      ].join("");

      const res = await (releaseMgr as any).runProcess(
        process.execPath,
        ["-e", script],
        rootDir,
        15_000
      );

      expect(res.ok).toBe(true);
      expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThanOrEqual(256 * 1024);
      expect(Buffer.byteLength(res.stderr, "utf8")).toBeLessThanOrEqual(256 * 1024);
      expect(res.stdout.endsWith("TAIL_STDOUT_MARKER")).toBe(true);
      expect(res.stderr.endsWith("TAIL_STDERR_MARKER")).toBe(true);
    });

    it("cancelActiveProcesses() kills active child processes and is called by RuntimeManager.shutdown()", async () => {
      const rootDir = await makeTempDir("nomsod-r17-relcancel-");
      const releaseMgr = new ReleaseManager(rootDir);
      const cancelSpy = vi.spyOn(releaseMgr, "cancelActiveProcesses");
      const rtMgr = new RuntimeManager(rootDir, 3220, "ctrl-key", [3222, 3223], releaseMgr);

      const pending = (releaseMgr as any).runProcess(
        process.execPath,
        ["-e", "setTimeout(() => {}, 60000);"],
        rootDir,
        60_000
      );

      // Give spawn a moment to register in activeProcesses
      await new Promise(r => setTimeout(r, 150));

      await rtMgr.shutdown();
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      const result = await pending;
      expect(result.ok).toBe(false);
    });
  });
});

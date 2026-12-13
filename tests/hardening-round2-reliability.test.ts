import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { AgentHub } from "../src/gateway/agent-hub.js";
import { DeviceRegistry } from "../src/gateway/registry.js";
import { JobManager } from "../src/agent/job-manager.js";
import { RuntimeManager } from "../src/supervisor/runtime-manager.js";
import type { ReleaseManager, RuntimeRelease } from "../src/supervisor/release-manager.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { pullRelaysFromPeer, serveRelayPeerHttp, type RelayPeerSyncContext } from "../src/supervisor/relay-peer-sync.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";
import { AsyncMutex, sha256Utf8, signPeerResponse, verifyPeerAuthRequest } from "../src/supervisor/cluster-sync-utils.js";
import { BrowserManager } from "../src/agent/browser-manager.js";
import { executeBrowserClick } from "../src/agent/browser-input-actions.js";
import { executeBrowserWaitFor } from "../src/agent/browser-page-actions.js";
import { CuaDriverManager } from "../src/agent/cua-helper.js";
import { executeSshTargetRpc, type SshTargetConnectionSpec } from "../src/agent/ssh-target-runner.js";
import type { RelayManifest, RelayRecord } from "../src/shared/relay-types.js";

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

interface FakeWs {
  readyState: number;
  bufferedAmount: number;
  send: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function createFakeWs(overrides: Partial<FakeWs> = {}): FakeWs {
  return {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: vi.fn(),
    ping: vi.fn(),
    terminate: vi.fn(),
    close: vi.fn(),
    ...overrides
  };
}

describe("Hardening Round 2 — Workstream C Reliability", () => {
  describe("1. AgentHub backpressure, concurrency caps, AbortSignal & CLOSING eviction", () => {
    it("enforces per-device 32 pending RPC cap, 4 MB bufferedAmount backpressure, AbortSignal, and CLOSING eviction", async () => {
      const dir = await makeTempDir("nomsod-hub-r2-");
      const registry = new DeviceRegistry(path.join(dir, "devices.json"));
      const hub = new AgentHub(registry, "pair-tok", "cluster-test", 30_000);
      const ws = createFakeWs();

      const internalHub = hub as unknown as {
        devices: Map<string, {
          descriptor: { deviceId: string; displayName: string; platform: string };
          ws: FakeWs;
          connectedAt: number;
          lastSeen: number;
        }>;
        pending: Map<string, unknown>;
        sweep: () => void;
      };

      internalHub.devices.set("dev-1", {
        descriptor: { deviceId: "dev-1", displayName: "Dev 1", platform: "win32" },
        ws,
        connectedAt: Date.now(),
        lastSeen: Date.now()
      });

      // Pre-aborted signal rejects immediately
      const preAborted = new AbortController();
      preAborted.abort(new Error("already cancelled"));
      await expect(hub.request("dev-1", "agent.ping", {}, 5_000, preAborted.signal)).rejects.toThrow("already cancelled");

      // Active AbortSignal cancels in-flight RPC and cleans up pending entry
      const ctrl = new AbortController();
      const abortablePromise = hub.request("dev-1", "agent.ping", {}, 30_000, ctrl.signal);
      expect(internalHub.pending.size).toBe(1);
      ctrl.abort(new Error("caller aborted"));
      await expect(abortablePromise).rejects.toThrow("caller aborted");
      expect(internalHub.pending.size).toBe(0);

      // Backpressure check: bufferedAmount > 4 MB rejects immediately
      ws.bufferedAmount = 5 * 1024 * 1024;
      await expect(hub.request("dev-1", "agent.ping", {}, 5_000)).rejects.toThrow(/backpressure limit/i);
      ws.bufferedAmount = 0;

      // Per-device cap of 32 concurrent pending RPCs
      const pendingPromises: Array<Promise<unknown>> = [];
      for (let i = 0; i < 32; i++) {
        const p = hub.request("dev-1", "agent.ping", { i }, 30_000);
        p.catch(() => {});
        pendingPromises.push(p);
      }
      await expect(hub.request("dev-1", "agent.ping", { i: 32 }, 5_000)).rejects.toThrow(/pending RPC limit \(32\)/i);

      // Sweep evicts sockets stuck in WebSocket.CLOSING and rejects their pending requests
      ws.readyState = WebSocket.CLOSING;
      internalHub.sweep();
      expect(ws.terminate).toHaveBeenCalledTimes(1);
      expect(internalHub.devices.has("dev-1")).toBe(false);
      expect(internalHub.pending.size).toBe(0);
      await expect(pendingPromises[0]).rejects.toThrow(/stuck closing/i);

      hub.close();
    });
  });

  describe("2. JobManager maxRunningJobs & awaited cancelAll", () => {
    it("enforces maxRunningJobs and cleans up all running jobs on cancelAll(waitForExitMs)", async () => {
      const jm = new JobManager({ maxRunningJobs: 2 });
      const sleepCmd = process.platform === "win32"
        ? "Start-Sleep -Seconds 30"
        : "sleep 30";

      const j1 = await jm.start({ command: sleepCmd });
      const j2 = await jm.start({ command: sleepCmd });
      await expect(jm.start({ command: sleepCmd })).rejects.toThrow(/Maximum concurrent running jobs \(2\)/i);

      await jm.cancelAll(2_500);
      expect(jm.getStatus(j1.jobId)?.status).toBe("cancelled");
      expect(jm.getStatus(j2.jobId)?.status).toBe("cancelled");

      // Capacity is freed after cancelAll
      const j3 = await jm.start({ command: "echo ok" });
      await jm.waitForStatus(j3.jobId, 20, 5_000);
      await jm.cancelAll(1_000);
    }, 20_000);
  });

  describe("3. RuntimeManager graceful IPC disconnect & waitForExit on failed candidate", () => {
    it("calls disconnect() before SIGTERM on shutdown and awaits waitForExit after SIGKILL on failed reload candidate", async () => {
      const calls: string[] = [];
      const fakeProc = Object.assign(new EventEmitter(), {
        pid: 12345,
        connected: true,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        killed: false,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        disconnect: vi.fn(() => {
          calls.push("disconnect");
          fakeProc.connected = false;
        }),
        kill: vi.fn((sig?: NodeJS.Signals) => {
          calls.push(`kill:${sig ?? "SIGTERM"}`);
          fakeProc.exitCode = 0;
          fakeProc.emit("exit", 0, sig ?? null);
          return true;
        })
      });

      const fakeRelease: RuntimeRelease = {
        id: "rel-1",
        createdAt: new Date().toISOString(),
        dir: "/tmp/rel-1",
        main: "/tmp/rel-1/main.js"
      };
      const fakeReleaseManager = {
        runTypecheck: vi.fn(async () => ({ ok: true, stdout: "", stderr: "" })),
        createSnapshot: vi.fn(async () => fakeRelease),
        cancelActiveProcesses: vi.fn(),
        getLastGood: vi.fn(async () => null)
      } as unknown as ReleaseManager;

      const rm = new RuntimeManager("/tmp", 3220, "ctrl-key", [3221, 3222], fakeReleaseManager, 5_000);
      const internalRm = rm as unknown as {
        active?: {
          id: string;
          createdAt: string;
          dir: string;
          main: string;
          port: number;
          process: typeof fakeProc;
          inFlight: number;
          draining: boolean;
          plannedStop: boolean;
        };
        startRuntime: (rel: RuntimeRelease, port: number) => unknown;
        waitHealthy: () => Promise<boolean>;
        waitForExit: (rt: unknown, ms?: number) => Promise<boolean>;
      };

      // Test failed candidate in reload() awaits waitForExit after SIGKILL
      const candidateProc = Object.assign(new EventEmitter(), {
        pid: 54321,
        connected: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        killed: false,
        kill: vi.fn((sig?: NodeJS.Signals) => {
          calls.push(`candidate:${sig}`);
          return true;
        })
      });
      const waitForExitSpy = vi.fn(async () => {
        calls.push("candidate:waitForExit");
        return true;
      });
      internalRm.startRuntime = () => ({
        ...fakeRelease,
        port: 3221,
        process: candidateProc,
        inFlight: 0,
        draining: false,
        plannedStop: false
      });
      internalRm.waitHealthy = async () => false;
      internalRm.waitForExit = waitForExitSpy;

      const reloadRes = await rm.reload();
      expect(reloadRes.ok).toBe(false);
      expect(reloadRes.stage).toBe("candidate-health");
      expect(waitForExitSpy).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(["candidate:SIGKILL", "candidate:waitForExit"]);

      // Test shutdown() calls disconnect() before SIGTERM
      calls.length = 0;
      internalRm.active = {
        ...fakeRelease,
        port: 3221,
        process: fakeProc,
        inFlight: 0,
        draining: false,
        plannedStop: false
      };
      await rm.shutdown();
      expect(calls).toEqual(["disconnect", "kill:SIGTERM"]);
    });
  });

  describe("4. Multi-Node Peer Sync partial-batch fallback, post-merge push, relay lock & SSH mesh active cap", () => {
    it("falls back to single-item fetch for IDs omitted from HTTP 200 session batch and triggers debounced notifyPeers on concurrent merge", async () => {
      const dirA = await makeTempDir("nomsod-sess-a-");
      const dirB = await makeTempDir("nomsod-sess-b-");
      const clusterId = "cluster-r2";
      const clusterKey = "secret-key-r2-sessions";

      const storeB = new ClusterSessionStore({
        rootDir: dirB,
        nodeName: "node-b",
        clusterId,
        clusterKey
      });
      await storeB.initialize();
      const s1 = await storeB.saveSessionCheckpoint({
        sessionId: "sess_batch_one",
        title: "Batch One",
        summary: "From batch",
        checkpointNote: "b-one"
      });
      const s2 = await storeB.saveSessionCheckpoint({
        sessionId: "sess_batch_two",
        title: "Batch Two",
        summary: "Omitted from batch -> single fallback",
        checkpointNote: "b-two"
      });

      let singleFileRequested = false;
      let notifyReceivedCount = 0;

      // Peer HTTP server wrapping storeB that intentionally omits sess_batch_two from /batch
      const serverB = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname === "/internal/sessions/notify") {
          notifyReceivedCount += 1;
        }
        if (url.pathname === "/internal/sessions/file" && url.searchParams.get("id") === s2.sessionId) {
          singleFileRequested = true;
        }
        if (url.pathname === "/internal/sessions/batch") {
          const auth = verifyPeerAuthRequest(req, url.pathname + url.search, clusterId, clusterKey);
          if (!auth.ok) {
            res.writeHead(401);
            res.end();
            return;
          }
          const rec1 = await fs.readFile(path.join(storeB.sessionsDir, `${s1.sessionId}.json`), "utf8");
          // Omit sess_batch_two on purpose to test partial-batch fallback
          const body = JSON.stringify({ items: { [s1.sessionId]: rec1 } });
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
          res.end(body);
          return;
        }
        const handled = await storeB.servePeerHttp(req, res, url);
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>(resolve => serverB.listen(0, "127.0.0.1", resolve));
      const addrB = serverB.address();
      if (!addrB || typeof addrB === "string") throw new Error("Missing port");
      const peerUrlB = `http://127.0.0.1:${addrB.port}`;

      const storeA = new ClusterSessionStore({
        rootDir: dirA,
        nodeName: "node-a",
        clusterId,
        clusterKey,
        resolvePeers: async () => [peerUrlB]
      });
      await storeA.initialize();

      // Create a concurrent local edit on sess_batch_one with an earlier timestamp so remote wins & triggers merge
      const earlierNow = Date.now() - 5_000;
      const storeAWithOlderClock = new ClusterSessionStore({
        rootDir: dirA,
        nodeName: "node-a",
        clusterId,
        clusterKey,
        now: () => earlierNow
      });
      await storeAWithOlderClock.initialize();
      await storeAWithOlderClock.saveSessionCheckpoint({
        sessionId: "sess_batch_one",
        title: "Batch One Local",
        summary: "Local edit",
        checkpointNote: "local-branch-note"
      });

      try {
        const syncRes = await storeA.syncWithPeers();
        expect(syncRes.applied).toBe(2);
        expect(singleFileRequested).toBe(true);

        const gotTwo = await storeA.getSession({ sessionId: "sess_batch_two" });
        expect(gotTwo.session?.summary).toBe("Omitted from batch -> single fallback");

        // Wait for debounced post-merge notifyPeers (100ms debounce)
        await new Promise(r => setTimeout(r, 300));
        expect(notifyReceivedCount).toBeGreaterThanOrEqual(1);
      } finally {
        await storeA.stop();
        await storeB.stop();
        serverB.closeAllConnections();
        await new Promise<void>(resolve => serverB.close(() => resolve()));
      }
    });

    it("falls back to single-item fetch for IDs omitted from HTTP 200 memory batch and triggers debounced notifyPeers on concurrent merge", async () => {
      const dirA = await makeTempDir("nomsod-mem-a-");
      const dirB = await makeTempDir("nomsod-mem-b-");
      const clusterId = "cluster-r2-mem";
      const clusterKey = "secret-key-r2-memories";

      const storeB = new ClusterMemoryStore({
        rootDir: dirB,
        nodeName: "node-b",
        clusterId,
        clusterKey,
        notifyWaitMs: 0
      });
      await storeB.initialize();
      await storeB.saveMemory({
        memoryId: "mem_batch_one",
        title: "Mem One",
        content: "Remote version of mem one",
        changeNote: "remote-v1"
      });
      await storeB.saveMemory({
        memoryId: "mem_batch_two",
        title: "Mem Two",
        content: "Omitted from batch -> single fallback"
      });

      let singleItemRequested = false;
      let notifyReceivedCount = 0;

      const serverB = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname === "/peer/memories/notify") {
          notifyReceivedCount += 1;
        }
        if (url.pathname === "/peer/memories/item" && url.searchParams.get("id") === "mem_batch_two") {
          singleItemRequested = true;
        }
        if (url.pathname === "/peer/memories/batch") {
          const auth = verifyPeerAuthRequest(req, url.pathname + url.search, clusterId, clusterKey);
          if (!auth.ok) {
            res.writeHead(403);
            res.end();
            return;
          }
          const rawOne = await fs.readFile(path.join(storeB.memoriesDir, "mem_batch_one.json"), "utf8");
          const bodyBuf = Buffer.from(JSON.stringify({ items: { mem_batch_one: rawOne } }), "utf8");
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, bodyBuf);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-res-sig": sig });
          res.end(bodyBuf);
          return;
        }
        const handled = await storeB.servePeerHttp(req, res, url);
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>(resolve => serverB.listen(0, "127.0.0.1", resolve));
      const addrB = serverB.address();
      if (!addrB || typeof addrB === "string") throw new Error("Missing port");
      const peerUrlB = `http://127.0.0.1:${addrB.port}`;

      // Seed an older divergent local copy of mem_batch_one so pull triggers history merge
      const earlierNow = Date.now() - 5_000;
      const seederA = new ClusterMemoryStore({
        rootDir: dirA,
        nodeName: "node-a",
        clusterId,
        clusterKey,
        now: () => earlierNow,
        notifyWaitMs: 0
      });
      await seederA.initialize();
      await seederA.saveMemory({
        memoryId: "mem_batch_one",
        title: "Mem One Local",
        content: "Local divergent content",
        changeNote: "local-v1"
      });

      const storeA = new ClusterMemoryStore({
        rootDir: dirA,
        nodeName: "node-a",
        clusterId,
        clusterKey,
        resolvePeers: async () => [peerUrlB],
        notifyWaitMs: 500
      });
      await storeA.initialize();

      try {
        const syncRes = await storeA.syncWithPeers();
        expect(syncRes.applied).toBe(2);
        expect(singleItemRequested).toBe(true);

        const memTwo = await storeA.getMemory({ memoryId: "mem_batch_two" });
        expect(memTwo.memory?.content).toBe("Omitted from batch -> single fallback");

        await new Promise(r => setTimeout(r, 300));
        expect(notifyReceivedCount).toBeGreaterThanOrEqual(1);
      } finally {
        await storeA.stop();
        await storeB.stop();
        serverB.closeAllConnections();
        await new Promise<void>(resolve => serverB.close(() => resolve()));
      }
    });

    it("acquires mutex on relay manifest reads and saves relay manifest incrementally per applied item", async () => {
      const dir = await makeTempDir("nomsod-relay-r2-");
      const clusterId = "cluster-relay-r2";
      const clusterKey = "secret-relay-key";
      const nowMs = Date.now();

      const makeRelay = (id: string): RelayRecord => ({
        version: 1,
        id,
        name: id,
        description: "",
        provider: "webhook",
        enabled: true,
        events: ["manual"],
        tags: [],
        config: { url: "https://example.com/hook" },
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        originNode: "peer-1"
      });
      const raw1 = JSON.stringify(makeRelay("relay-one"));
      const raw2 = JSON.stringify(makeRelay("relay-two"));
      const remoteManifest: RelayManifest = {
        version: 1,
        nodeName: "peer-1",
        updatedAtMs: nowMs,
        entries: {
          "relay-one": { id: "relay-one", sha256: sha256Utf8(raw1), bytes: Buffer.byteLength(raw1), updatedAtMs: nowMs, originNode: "peer-1" },
          "relay-two": { id: "relay-two", sha256: sha256Utf8(raw2), bytes: Buffer.byteLength(raw2), updatedAtMs: nowMs, originNode: "peer-1" }
        }
      };

      const peerServer = http.createServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const auth = verifyPeerAuthRequest(req, url.pathname + url.search, clusterId, clusterKey);
        if (!auth.ok) {
          res.writeHead(401);
          res.end();
          return;
        }
        const body =
          url.pathname === "/internal/relays/manifest"
            ? JSON.stringify(remoteManifest)
            : url.searchParams.get("id") === "relay-one"
              ? raw1
              : raw2;
        const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(body);
      });
      await new Promise<void>(resolve => peerServer.listen(0, "127.0.0.1", resolve));
      const addr = peerServer.address();
      if (!addr || typeof addr === "string") throw new Error("Missing port");

      const localManifest: RelayManifest = { version: 1, nodeName: "local", updatedAtMs: 0, entries: {} };
      const mutex = new AsyncMutex();
      const saveManifestLocked = vi.fn(async () => {});
      const ctx: RelayPeerSyncContext = {
        storeDir: dir,
        nodeName: "local",
        clusterId,
        clusterKey,
        mutex,
        isStopped: () => false,
        now: () => nowMs,
        log: () => {},
        getManifest: () => localManifest,
        recordPath: id => path.join(dir, `${id}.json`),
        countActiveRelaysLocked: () => Object.values(localManifest.entries).filter(e => !e.deleted).length,
        saveManifestLocked,
        reconcileLocalFilesLocked: async () => {},
        deleteRuntimeDelivery: () => {},
        triggerSyncWithPeers: () => {},
        maxRecordBytes: 64 * 1024,
        maxManifestBytes: 512 * 1024,
        maxManifestEntries: 500,
        maxRelays: 50,
        tombstoneRetentionMs: 30 * 24 * 60 * 60 * 1000
      };

      try {
        const res = await pullRelaysFromPeer(ctx, `http://127.0.0.1:${addr.port}`);
        expect(res).toEqual({ reached: true, applied: 2 });
        // Saved incrementally once per applied relay
        expect(saveManifestLocked).toHaveBeenCalledTimes(2);

        // Verify GET /internal/relays/manifest acquires ctx.mutex
        const runExclusiveSpy = vi.spyOn(mutex, "runExclusive");
        const localServer = http.createServer(async (req, resHttp) => {
          const url = new URL(req.url || "/", "http://127.0.0.1");
          await serveRelayPeerHttp(ctx, req, resHttp, url);
        });
        await new Promise<void>(resolve => localServer.listen(0, "127.0.0.1", resolve));
        const localAddr = localServer.address();
        if (!localAddr || typeof localAddr === "string") throw new Error("Missing port");
        try {
          const manifestPull = await pullRelaysFromPeer(ctx, `http://127.0.0.1:${localAddr.port}`);
          expect(manifestPull.reached).toBe(true);
          expect(runExclusiveSpy).toHaveBeenCalled();
        } finally {
          localServer.closeAllConnections();
          await new Promise<void>(resolve => localServer.close(() => resolve()));
        }
      } finally {
        peerServer.closeAllConnections();
        await new Promise<void>(resolve => peerServer.close(() => resolve()));
      }
    });

    it("enforces SSH mesh MAX_NODES (128) against active nodes separately from revoked nodes", async () => {
      const dir = await makeTempDir("nomsod-ssh-mesh-r2-");
      const store = new ClusterSshMeshStore({
        rootDir: dir,
        nodeName: "undie",
        clusterId: "cluster-mesh",
        clusterKey: "mesh-key",
        resolvePeers: async () => []
      });
      await store.initialize();

      const makeNode = (idx: number) => ({
        deviceId: `device_mesh_${idx}`,
        displayName: `Host ${idx}`,
        alias: `host${idx}`,
        hostname: `host-${idx}`,
        platform: "linux" as const,
        sshUser: "ubuntu",
        sshPort: 22,
        lanIps: [],
        clientPublicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${String(idx).padStart(42, "A")} host${idx}@mesh`,
        hostPublicKeys: [],
        sshdListening: true,
        updatedAtMs: Date.now()
      });

      // Seed 128 revoked nodes via mergeRemoteNodes
      const revokedBatch = Array.from({ length: 128 }, (_, i) => ({
        ...makeNode(i),
        revoked: true
      }));
      const mergedRevoked = await store.mergeRemoteNodes(revokedBatch);
      expect(mergedRevoked).toBe(128);

      // Even with 128 revoked entries, adding a new active node MUST succeed
      const added = await store.upsertNode(makeNode(999));
      expect(added.changed).toBe(true);
      expect(store.listNodes(false)).toHaveLength(1);
      expect(store.listNodes(true)).toHaveLength(129);
    });
  });

  describe("5. Browser v2 mutex/cap, ambiguous ref-healing, waitFor dialog check, CUA framing & SSH FS guards", () => {
    it("serializes BrowserManager stateful actions FIFO, allows re-entrant calls, and caps pendingRequests at 128", async () => {
      const bm = new BrowserManager();
      const internalBm = bm as unknown as {
        ws: FakeWs;
        pendingRequests: Map<number, unknown>;
        withActionMutex: <T>(fn: () => Promise<T>) => Promise<T>;
        sendRaw: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
      };

      const order: string[] = [];
      const p1 = internalBm.withActionMutex(async () => {
        order.push("start-1");
        // Re-entrant nested call must not deadlock
        await internalBm.withActionMutex(async () => {
          order.push("nested-1");
        });
        await new Promise(r => setTimeout(r, 30));
        order.push("end-1");
      });
      const p2 = internalBm.withActionMutex(async () => {
        order.push("start-2");
        order.push("end-2");
      });
      await Promise.all([p1, p2]);
      expect(order).toEqual(["start-1", "nested-1", "end-1", "start-2", "end-2"]);

      // Cap pendingRequests at 128
      internalBm.ws = createFakeWs({
        send: vi.fn((_payload: string, cb?: (err?: Error) => void) => cb?.())
      });
      for (let i = 0; i < 128; i++) {
        internalBm.pendingRequests.set(i + 1, {
          resolve: () => {},
          reject: () => {},
          timer: setTimeout(() => {}, 60_000).unref(),
          method: "Runtime.evaluate"
        });
      }
      await expect(internalBm.sendRaw("Runtime.evaluate", {})).rejects.toThrow(/pending request limit \(128\)/i);
      internalBm.pendingRequests.clear();
    });

    it("fails closed in healed-ref click mode when multiple elements match and fails fast in waitFor when a JS dialog is active", async () => {
      // Ambiguous healed-ref click error surfaced from evaluated script
      const mockSend = vi.fn(async (_method: string, params?: Record<string, unknown>) => {
        const expr = String(params?.expression || "");
        // Verify the injected script contains the ambiguity guard
        expect(expr).toContain("Ambiguous stale ref fallback");
        return {
          result: {
            value: {
              success: false,
              error: "Ambiguous stale ref fallback for @e3: matched 2 elements; call browser_snapshot again to refresh refs"
            }
          }
        };
      });

      await expect(
        executeBrowserClick(
          { selector: "@e3" },
          {
            ensureBrowser: async () => {},
            assertNoActiveDialog: () => {},
            send: mockSend,
            on: () => () => {},
            resolveFrameContext: async () => ({ offsetX: 0, offsetY: 0, offsetResolved: true }),
            buildTargetSpecWithHealing: () => ({
              spec: { rawLabel: "@e3", cssSelector: '[data-nomsod-ref="e3"]', refId: "e3", isRef: true },
              fallbackSemantic: { role: "button", text: "Delete" }
            }),
            getRefMeta: () => undefined,
            recordStep: () => {},
            withRecordingSuppressed: fn => fn(),
            keypress: async () => ({ ok: true, key: "Enter" })
          }
        )
      ).rejects.toThrow(/Ambiguous stale ref fallback/i);

      // waitFor fails fast when active dialog is present (zero Runtime.evaluate calls)
      const waitSend = vi.fn();
      await expect(
        executeBrowserWaitFor(
          { text: "Ready", timeoutMs: 5_000 },
          {
            ensureBrowser: async () => {},
            assertNoActiveDialog: () => {
              throw new Error("An active JavaScript alert dialog is blocking the page.");
            },
            send: waitSend,
            on: () => () => {},
            getActiveWs: () => null,
            click: async () => ({}),
            withRecordingSuppressed: fn => fn(),
            buildTargetSpecWithHealing: () => ({ spec: { rawLabel: "x", isRef: false } }),
            getRefMeta: () => undefined,
            recordStep: () => {},
            pruneStaleInflightRequests: () => {},
            getInflightRequestCount: () => 0,
            getLastNetworkActivityAt: () => Date.now()
          }
        )
      ).rejects.toThrow(/blocking the page/i);
      expect(waitSend).not.toHaveBeenCalled();
    });

    it("enforces bounded stdout framing in CuaDriverManager and kills/resets on oversized line", async () => {
      const dir = await makeTempDir("nomsod-cua-r2-");
      const fakeServer = path.join(dir, "fake-cua.mjs");
      await fs.writeFile(
        fakeServer,
        `
        let buf = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", chunk => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\\n")) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake-cua", version: "1.0" } } }) + "\\n");
            } else if (msg.method === "tools/call" && msg.params?.name === "flood") {
              process.stdout.write("X".repeat(8192) + "\\n");
            } else if (msg.method === "tools/call") {
              process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n");
            }
          }
        });
        `,
        "utf8"
      );

      const cua = new CuaDriverManager({
        binaryPath: process.execPath,
        spawnArgs: [fakeServer],
        enabled: true,
        maxStdoutLineBytes: 2048
      });

      try {
        const okRes = await cua.callTool("ping", {}, 5_000);
        expect(okRes.ok).toBe(true);
        await expect(cua.callTool("flood", {}, 5_000)).rejects.toThrow(/exceeded maximum line size/i);
        expect(cua.isRunning()).toBe(false);
        // Subsequent call cleanly restarts the driver
        const recovered = await cua.callTool("ping", {}, 5_000);
        expect(recovered.ok).toBe(true);
      } finally {
        await cua.close();
      }
    }, 15_000);

    it("blocks sensitive system paths in ssh-target-runner fs.write/fs.patch/fs.mkdir/fs.move before spawning ssh", async () => {
      const spec: SshTargetConnectionSpec = {
        id: "t1",
        deviceId: "ssh_t1",
        host: "127.0.0.1",
        port: 22,
        username: "testuser",
        platform: "linux"
      };

      await expect(
        executeSshTargetRpc(spec, "fs.write", { path: "/etc/passwd", content: "bad" })
      ).rejects.toThrow(/Refusing write to sensitive system/i);
      await expect(
        executeSshTargetRpc(spec, "fs.patch", { path: "/etc/hosts", expectedSha256: "a".repeat(64), replacements: [] })
      ).rejects.toThrow(/Refusing write to sensitive system/i);
      await expect(
        executeSshTargetRpc(spec, "fs.mkdir", { path: "/etc/evil-dir" })
      ).rejects.toThrow(/Refusing write to sensitive system/i);
      await expect(
        executeSshTargetRpc(spec, "fs.move", { sourcePath: "/tmp/a", destinationPath: "/etc/shadow" })
      ).rejects.toThrow(/Refusing write to sensitive system/i);
    });
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { ClusterEventBus } from "../src/supervisor/cluster-events.js";
import { ClusterMemoryStore, mergeMemoryRevisionHistory } from "../src/supervisor/memory-store.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";
import { ClusterSshTargetStore } from "../src/supervisor/ssh-target-store.js";

function makeTmpDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startPeerServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    void handler(req, res, url).then(handled => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404);
        res.end("not found");
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  expect(addr && typeof addr === "object").toBe(true);
  const port = (addr as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

describe("Phase 1: Cluster Sync Convergence, Lossless Memory Merge & Event Bus", () => {
  it("debounces steady-state markActivity in ClusterSshTargetStore and flushes on stop()", async () => {
    const dir = makeTmpDir("nomsod-p1-sshtarget-");
    try {
      const stateFile = path.join(dir, "ssh-targets.json");
      const store = new ClusterSshTargetStore({
        rootDir: dir,
        nodeName: "Undie",
        clusterId: "test-cluster",
        clusterKey: "secret-key-1234567890",
        stateFilePath: stateFile,
        resolvePeers: async () => [],
        activityPersistDebounceMs: 60_000
      });
      await store.initialize();
      await store.saveTarget({
        id: "nas1",
        label: "NAS 1",
        host: "10.0.0.10",
        username: "admin"
      });

      // Transition online false -> true persists immediately.
      await store.markActivity("nas1", true);
      const afterFirst = JSON.parse(readFileSync(stateFile, "utf8"));
      expect(afterFirst.targets.nas1.online).toBe(true);
      const firstChecked = afterFirst.targets.nas1.lastCheckedAtMs;

      await new Promise(r => setTimeout(r, 15));
      // Steady-state markActivity (online true -> true) is debounced in memory.
      await store.markActivity("nas1", true);
      const inMemChecked = store.getTarget("nas1")?.lastCheckedAtMs ?? 0;
      expect(inMemChecked).toBeGreaterThan(firstChecked);
      const diskBeforeStop = JSON.parse(readFileSync(stateFile, "utf8"));
      expect(diskBeforeStop.targets.nas1.lastCheckedAtMs).toBe(firstChecked);

      // stop() flushes the pending debounced write to disk.
      await store.stop();
      const diskAfterStop = JSON.parse(readFileSync(stateFile, "utf8"));
      expect(diskAfterStop.targets.nas1.lastCheckedAtMs).toBe(inMemChecked);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("converges deterministically in ClusterSshTargetStore on equal-timestamp updates via originNode", async () => {
    const dirA = makeTmpDir("nomsod-p1-ssht-a-");
    const dirB = makeTmpDir("nomsod-p1-ssht-b-");
    try {
      const key = "cluster-key-equal-ts-test";
      const storeA = new ClusterSshTargetStore({
        rootDir: dirA,
        nodeName: "Alpha",
        clusterId: "c1",
        clusterKey: key,
        resolvePeers: async () => []
      });
      const storeB = new ClusterSshTargetStore({
        rootDir: dirB,
        nodeName: "Zulu",
        clusterId: "c1",
        clusterKey: key,
        resolvePeers: async () => []
      });
      await storeA.initialize();
      await storeB.initialize();

      const ts = Date.now();
      await (storeA as any).mergeRemoteTargets({
        box: {
          id: "box",
          deviceId: "ssh_box",
          label: "From Alpha",
          host: "10.0.0.1",
          port: 22,
          username: "root",
          platform: "linux",
          online: false,
          originNode: "Alpha",
          createdAtMs: ts,
          updatedAtMs: ts
        }
      });
      await (storeB as any).mergeRemoteTargets({
        box: {
          id: "box",
          deviceId: "ssh_box",
          label: "From Zulu",
          host: "10.0.0.2",
          port: 22,
          username: "root",
          platform: "linux",
          online: false,
          originNode: "Zulu",
          createdAtMs: ts,
          updatedAtMs: ts
        }
      });

      const appliedA = await (storeA as any).mergeRemoteTargets({ box: storeB.getTarget("box") });
      const appliedB = await (storeB as any).mergeRemoteTargets({ box: storeA.getTarget("box") });
      expect(appliedA).toBe(1);
      expect(appliedB).toBe(0);
      expect(storeA.getTarget("box")?.label).toBe("From Zulu");
      expect(storeB.getTarget("box")?.label).toBe("From Zulu");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("converges deterministically in ClusterSshMeshStore on equal-timestamp node updates", async () => {
    const dirA = makeTmpDir("nomsod-p1-mesh-a-");
    const dirB = makeTmpDir("nomsod-p1-mesh-b-");
    try {
      const storeA = new ClusterSshMeshStore({
        rootDir: dirA,
        nodeName: "Alpha",
        clusterId: "c1",
        clusterKey: "mesh-key-12345",
        resolvePeers: async () => []
      });
      const storeB = new ClusterSshMeshStore({
        rootDir: dirB,
        nodeName: "Zulu",
        clusterId: "c1",
        clusterKey: "mesh-key-12345",
        resolvePeers: async () => []
      });
      await storeA.initialize();
      await storeB.initialize();

      const ts = Date.now();
      const recA = {
        deviceId: "dev_shared",
        displayName: "Node",
        alias: "node-a",
        hostname: "host-a",
        platform: "linux",
        sshUser: "root",
        sshPort: 22,
        clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAa node@a",
        revoked: false,
        updatedAtMs: ts
      };
      const recB = {
        ...recA,
        alias: "node-z",
        hostname: "host-z",
        clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAzzzz node@z"
      };

      await storeA.mergeRemoteNodes([recA]);
      await storeB.mergeRemoteNodes([recB]);

      const appliedA = await storeA.mergeRemoteNodes(storeB.listNodes(true));
      const appliedB = await storeB.mergeRemoteNodes(storeA.listNodes(true));
      expect(appliedA).toBe(1);
      expect(appliedB).toBe(0);
      expect(storeA.listNodes()[0]?.hostname).toBe("host-z");
      expect(storeB.listNodes()[0]?.hostname).toBe("host-z");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("preserves concurrent losing memory edits in revision history on peer sync with zero ping-pong", async () => {
    const dirA = makeTmpDir("nomsod-p1-mem-a-");
    const dirB = makeTmpDir("nomsod-p1-mem-b-");
    let serverB: { baseUrl: string; close: () => Promise<void> } | null = null;
    try {
      const key = "mem-sync-lossless-key";
      const tA = 1_700_000_000_000;
      const tB = 1_700_000_005_000;

      const storeB = new ClusterMemoryStore({
        rootDir: dirB,
        nodeName: "mac",
        clusterId: "c1",
        clusterKey: key,
        now: () => tB
      });
      await storeB.initialize();
      serverB = await startPeerServer((req, res, url) => storeB.servePeerHttp(req, res, url));

      const storeA = new ClusterMemoryStore({
        rootDir: dirA,
        nodeName: "Undie",
        clusterId: "c1",
        clusterKey: key,
        now: () => tA,
        resolvePeers: async () => [serverB!.baseUrl]
      });
      await storeA.initialize();

      await storeA.saveMemory({
        memoryId: "shared-notes",
        title: "Shared Notes",
        content: "Local Undie notes written earlier",
        changeNote: "Undie local edit"
      });
      await storeB.saveMemory({
        memoryId: "shared-notes",
        title: "Shared Notes",
        content: "Remote mac notes written later",
        changeNote: "mac remote edit"
      });

      const sync1 = await storeA.syncWithPeers();
      expect(sync1.peersReached).toBe(1);
      expect(sync1.applied).toBe(1);

      const detail = await storeA.getMemory({ memoryId: "shared-notes", includeHistory: true });
      expect(detail?.memory).toBeTruthy();
      const mem = detail!.memory!;
      expect(mem.content).toBe("Remote mac notes written later");
      expect(mem.history?.length).toBe(1);
      expect(mem.history?.[0]?.content).toBe("Local Undie notes written earlier");
      expect(mem.history?.[0]?.originNode).toBe("Undie");

      // Second sync applies 0 changes (zero ping-pong).
      const sync2 = await storeA.syncWithPeers();
      expect(sync2.peersReached).toBe(1);
      expect(sync2.applied).toBe(0);

      const repeat = mergeMemoryRevisionHistory(mem, mem, 10);
      expect(repeat.changed).toBe(false);
    } finally {
      if (serverB) await serverB.close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("dispatches cluster.alert via ClusterEventBus with per-key cooldown", async () => {
    let nowMs = 10_000;
    const sent: Array<{ event?: string; title?: string; summary?: string }> = [];
    const bus = new ClusterEventBus({
      nodeName: "Undie",
      defaultCooldownMs: 60_000,
      now: () => nowMs,
      relaySink: {
        sendMessage: async params => {
          sent.push({ event: params.event, title: params.title, summary: params.summary });
          return { ok: true, sentCount: 1, failedCount: 0, results: [] };
        }
      }
    });

    const first = await bus.emitAlert({
      key: "node-offline:mac",
      title: "Node Offline",
      summary: "mac went offline",
      level: "warn"
    });
    expect(first.dispatched).toBe(true);
    expect(first.throttled).toBe(false);
    expect(first.sentCount).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.event).toBe("cluster.alert");

    nowMs += 30_000;
    const second = await bus.emitAlert({
      key: "node-offline:mac",
      title: "Node Offline",
      summary: "mac still offline"
    });
    expect(second.dispatched).toBe(false);
    expect(second.throttled).toBe(true);
    expect(sent).toHaveLength(1);

    nowMs += 31_000;
    const third = await bus.emitAlert({
      key: "node-offline:mac",
      title: "Node Offline",
      summary: "mac offline again"
    });
    expect(third.dispatched).toBe(true);
    expect(sent).toHaveLength(2);
    expect(bus.recentAlerts()).toHaveLength(2);
  });
});

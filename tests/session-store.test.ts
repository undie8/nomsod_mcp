import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RemoteComputerHub } from "../src/gateway/hub-client.js";
import { ClusterSessionStore, validateSessionId } from "../src/supervisor/session-store.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startPeerHttpServer(store: ClusterSessionStore): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (await store.servePeerHttp(req, res, url)) return;
    res.writeHead(404);
    res.end("not_found");
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral port");
  }
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Session ID validation", () => {
  it("accepts valid IDs and rejects traversal and Windows reserved names", () => {
    expect(validateSessionId("20261205-nomsod_mcp-a1b2")).toBe("20261205-nomsod_mcp-a1b2");
    expect(() => validateSessionId("../evil")).toThrow();
    expect(() => validateSessionId(".hidden")).toThrow();
    expect(() => validateSessionId("con")).toThrow();
    expect(() => validateSessionId("nul")).toThrow();
  });
});

describe("ClusterSessionStore concurrency, pagination, compact caps, and reopen guard", () => {
  it("serializes concurrent checkpoints without loss, supports pagination, and blocks silent reopen", async () => {
    const root = await makeTempDir("nomsod-session-local-");
    const store = new ClusterSessionStore({
      rootDir: root,
      nodeName: "Undie",
      maxFieldChars: 12_000,
      maxCheckpoints: 20
    });
    await store.initialize();

    const created = await store.saveSessionCheckpoint({
      title: "Large Migration Task",
      tags: ["nomsod", "Nomsod", "migration"],
      summary: "Migrating multi-node state cleanly.",
      currentState: "A".repeat(2_500),
      decisions: Array.from({ length: 14 }, (_, i) => `Decision ${i + 1}`),
      nextSteps: ["Run integration tests"],
      checkpointNote: "Step 1 complete"
    });
    expect(created.created).toBe(true);

    // Concurrent checkpoints on same sessionId MUST all be preserved (P1-3)
    await Promise.all([
      store.saveSessionCheckpoint({ sessionId: created.sessionId, checkpointNote: "Concurrent A" }),
      store.saveSessionCheckpoint({ sessionId: created.sessionId, checkpointNote: "Concurrent B" }),
      store.saveSessionCheckpoint({ sessionId: created.sessionId, checkpointNote: "Concurrent C" }),
      store.saveSessionCheckpoint({ sessionId: created.sessionId, checkpointNote: "Concurrent D" }),
      store.saveSessionCheckpoint({ sessionId: created.sessionId, checkpointNote: "Concurrent E" })
    ]);

    const compact = await store.getSession();
    expect(compact.found).toBe(true);
    expect(compact.checkpointsTotal).toBe(6);
    expect(compact.checkpointsReturned).toBe(5);
    expect(compact.hasMoreCheckpoints).toBe(true);
    expect(compact.session?.tags).toEqual(["nomsod", "migration"]);
    expect(compact.session?.decisions).toHaveLength(10); // Compact cap (P2-5)
    expect(compact.truncatedFields).toContain("decisions");
    expect(compact.truncatedFields).toContain("currentState");

    // Full mode returns all 14 decisions and all 6 checkpoints
    const full = await store.getSession({ sessionId: created.sessionId, mode: "full" });
    expect(full.truncatedFields).toEqual([]);
    expect(full.session?.decisions).toHaveLength(14);
    expect(full.checkpointsReturned).toBe(6);

    // Close session, then verify silent reopen is blocked unless reopen: true (P2-5)
    const closed = await store.closeSession({
      sessionId: created.sessionId,
      finalNote: "All done"
    });
    expect(closed.status).toBe("done");
    expect(closed.truncatedFields).toEqual([]);

    await expect(
      store.saveSessionCheckpoint({ sessionId: created.sessionId, checkpointNote: "Oops" })
    ).rejects.toThrow(/already done/);

    const reopened = await store.saveSessionCheckpoint({
      sessionId: created.sessionId,
      checkpointNote: "Explicit reopen",
      reopen: true
    });
    expect(reopened.status).toBe("active");

    // Prototype key "constructor" does not throw or crash (P2-2)
    const ctorCheck = await store.getSession({ sessionId: "constructor" });
    expect(ctorCheck.found).toBe(false);
  });

  it("returns checkpoints over HTTP control API when checkpointLimit is omitted (P0-1 regression)", async () => {
    const root = await makeTempDir("nomsod-session-http-");
    const store = new ClusterSessionStore({ rootDir: root, nodeName: "Undie" });
    await store.initialize();
    const saved = await store.saveSessionCheckpoint({
      title: "HTTP Integration Test",
      summary: "Verify omitted checkpointLimit",
      checkpointNote: "Checkpoint 1"
    });

    const controlKey = "test-control-key";
    const controlServer = http.createServer(async (req, res) => {
      if (req.headers["x-nomsod-control-key"] !== controlKey) {
        res.writeHead(401);
        res.end("{}");
        return;
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/sessions/get") {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        const modeRaw = url.searchParams.get("mode") || undefined;
        const mode = modeRaw === "full" || modeRaw === "compact" ? modeRaw : undefined;
        const limitParam = url.searchParams.get("checkpointLimit");
        const offsetParam = url.searchParams.get("checkpointOffset");
        const limitRaw = limitParam !== null && limitParam.trim() !== "" ? Number(limitParam) : NaN;
        const offsetRaw = offsetParam !== null && offsetParam.trim() !== "" ? Number(offsetParam) : NaN;
        const result = await store.getSession({
          sessionId,
          mode,
          checkpointLimit: Number.isFinite(limitRaw) && limitRaw >= 0 ? limitRaw : undefined,
          checkpointOffset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : undefined
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    servers.push(controlServer);
    await new Promise<void>(resolve => controlServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = controlServer.address();
    if (!addr || typeof addr === "string") throw new Error("No port");

    const hub = new RemoteComputerHub(`http://127.0.0.1:${addr.port}`, controlKey);
    const defaultRead = await hub.getSession({ sessionId: saved.sessionId });
    expect(defaultRead.found).toBe(true);
    expect(defaultRead.checkpointsReturned).toBe(1);
    expect(defaultRead.session?.checkpoints[0].note).toBe("Checkpoint 1");
  });
});

describe("ClusterSessionStore signed multi-master peer sync", () => {
  it("rejects unauthenticated peers (401) and syncs checkpoints bidirectionally", async () => {
    const rootA = await makeTempDir("nomsod-session-nodeA-");
    const rootB = await makeTempDir("nomsod-session-nodeB-");
    const clusterId = "nomsod-test-cluster";
    const clusterKey = "test-cluster-secret-key-1234567890";

    let peerUrlForA = "";
    let peerUrlForB = "";
    let clock = Date.now();
    const tick = () => {
      clock += 1000;
      return clock;
    };

    const nodeA = new ClusterSessionStore({
      rootDir: rootA,
      nodeName: "Undie",
      clusterId,
      clusterKey,
      resolvePeers: async () => (peerUrlForA ? [peerUrlForA] : []),
      now: tick,
      log: () => {}
    });
    const nodeB = new ClusterSessionStore({
      rootDir: rootB,
      nodeName: "mac",
      clusterId,
      clusterKey,
      resolvePeers: async () => (peerUrlForB ? [peerUrlForB] : []),
      now: tick,
      log: () => {}
    });

    await nodeA.initialize();
    await nodeB.initialize();

    const urlA = await startPeerHttpServer(nodeA);
    const urlB = await startPeerHttpServer(nodeB);
    peerUrlForA = urlB;
    peerUrlForB = urlA;

    const unauth = await fetch(`${urlA}/internal/sessions/manifest`);
    expect(unauth.status).toBe(401);

    const saved = await nodeA.saveSessionCheckpoint({
      title: "Quota Handoff Test",
      summary: "Working on Undie before quota ran out",
      nextSteps: ["Continue on new account via Mac"],
      checkpointNote: "Saved on Undie"
    });
    expect(saved.syncedPeers).toBe(1);

    await nodeB.syncWithPeers();
    const resumedOnB = await nodeB.getSession();
    expect(resumedOnB.found).toBe(true);
    expect(resumedOnB.session?.sessionId).toBe(saved.sessionId);
    expect(resumedOnB.checkpointsReturned).toBe(1);

    await nodeB.closeSession({
      sessionId: saved.sessionId,
      summary: "Completed on Mac",
      finalNote: "Finished seamlessly"
    });
    await nodeA.syncWithPeers();
    const onA = await nodeA.getSession({ sessionId: saved.sessionId });
    expect(onA.session?.status).toBe("done");
    expect(onA.session?.summary).toBe("Completed on Mac");
  });
});

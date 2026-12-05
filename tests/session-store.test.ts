import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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
  it("accepts valid IDs and rejects traversal", () => {
    expect(validateSessionId("20261205-nomsod_mcp-a1b2")).toBe("20261205-nomsod_mcp-a1b2");
    expect(() => validateSessionId("../evil")).toThrow();
    expect(() => validateSessionId(".hidden")).toThrow();
  });
});

describe("ClusterSessionStore rolling snapshot, pagination, and configurable large caps", () => {
  it("supports partial updates, compact vs full views, checkpoint pagination, and closing", async () => {
    const root = await makeTempDir("nomsod-session-local-");
    const store = new ClusterSessionStore({
      rootDir: root,
      nodeName: "Undie",
      maxFieldChars: 12_000,
      maxCheckpoints: 20
    });
    await store.initialize();

    const longState = "A".repeat(2_500);
    const created = await store.saveSessionCheckpoint({
      title: "Large Migration Task",
      tags: ["nomsod", "migration"],
      summary: "Migrating multi-node state cleanly.",
      currentState: longState,
      decisions: ["Use multi-master sync", "Separate storage and read caps"],
      nextSteps: ["Run integration tests", "Publish v0.4.37"],
      checkpointNote: "Step 1 complete"
    });
    expect(created.created).toBe(true);
    expect(created.truncatedFields).toEqual([]);

    // Append 7 more checkpoints via partial updates without wiping existing summary/decisions
    for (let i = 2; i <= 8; i++) {
      await store.saveSessionCheckpoint({
        sessionId: created.sessionId,
        checkpointNote: `Step ${i} complete`
      });
    }

    // Default compact view clips long currentState and returns 5 latest checkpoints
    const compact = await store.getSession();
    expect(compact.found).toBe(true);
    expect(compact.mode).toBe("compact");
    expect(compact.checkpointsReturned).toBe(5);
    expect(compact.checkpointsTotal).toBe(8);
    expect(compact.hasMoreCheckpoints).toBe(true);
    expect(compact.truncatedFields).toContain("currentState");
    expect(compact.session?.decisions).toEqual([
      "Use multi-master sync",
      "Separate storage and read caps"
    ]);
    expect(compact.session?.checkpoints.map(c => c.note)).toEqual([
      "Step 4 complete",
      "Step 5 complete",
      "Step 6 complete",
      "Step 7 complete",
      "Step 8 complete"
    ]);

    // Paginate older checkpoints
    const older = await store.getSession({
      sessionId: created.sessionId,
      checkpointLimit: 5,
      checkpointOffset: 5
    });
    expect(older.session?.checkpoints.map(c => c.note)).toEqual([
      "Step 1 complete",
      "Step 2 complete",
      "Step 3 complete"
    ]);
    expect(older.hasMoreCheckpoints).toBe(false);

    // Full view preserves entire 2,500-char currentState and all 8 checkpoints
    const full = await store.getSession({ sessionId: created.sessionId, mode: "full" });
    expect(full.truncatedFields).toEqual([]);
    expect(full.session?.currentState.length).toBe(2_500);
    expect(full.checkpointsReturned).toBe(8);

    // Close session
    const closed = await store.closeSession({
      sessionId: created.sessionId,
      finalNote: "All done"
    });
    expect(closed.status).toBe("done");

    const activeList = await store.listSessions({ status: "active" });
    expect(activeList.sessions).toEqual([]);
    const allList = await store.listSessions({ status: "all" });
    expect(allList.sessions).toHaveLength(1);
    expect(allList.sessions[0].status).toBe("done");
  });
});

describe("ClusterSessionStore multi-master peer sync", () => {
  it("syncs checkpoints and closures bidirectionally between nodes", async () => {
    const rootA = await makeTempDir("nomsod-session-nodeA-");
    const rootB = await makeTempDir("nomsod-session-nodeB-");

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
      resolvePeers: async () => (peerUrlForA ? [peerUrlForA] : []),
      now: tick,
      log: () => {}
    });
    const nodeB = new ClusterSessionStore({
      rootDir: rootB,
      nodeName: "mac",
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
    expect(resumedOnB.session?.summary).toBe("Working on Undie before quota ran out");

    // Continue and close on Node B -> syncs back to Node A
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

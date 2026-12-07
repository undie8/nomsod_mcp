import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointNudgeTracker } from "../src/gateway/mcp.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterMemoryStore, validateMemoryId } from "../src/supervisor/memory-store.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMemoryPeerServer(store: ClusterMemoryStore): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (await store.servePeerHttp(req, res, url)) return;
    res.writeHead(404);
    res.end("not_found");
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind port");
  return `http://127.0.0.1:${addr.port}`;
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

describe("Slice 1 & 2: Session search and stale active session alerts", () => {
  it("searches across title, decisions, and checkpoints and defaults status to all when query is set", async () => {
    const root = await makeTempDir("nomsod-session-search-");
    let clock = 1_790_000_000_000;
    const store = new ClusterSessionStore({
      rootDir: root,
      nodeName: "Undie",
      now: () => clock
    });

    const s1 = await store.saveSessionCheckpoint({
      title: "Windows Auto-Logon Investigation",
      tags: ["windows", "autologon"],
      summary: "Fixed LSA secret disarm race",
      decisions: ["Use AutoLogonCount=1 for one-shot reboot"],
      checkpointNote: "Verified on MATH node"
    });
    await store.closeSession({ sessionId: s1.sessionId, finalNote: "Released v0.4.57" });

    clock += 1000;
    await store.saveSessionCheckpoint({
      title: "KKSM QR Code Modal",
      tags: ["kksm", "ui"],
      summary: "ปรับปุ่มสแกน QR Code ในหน้าออเดอร์",
      checkpointNote: "ทดสอบการเปิด modal ผ่านแล้ว"
    });

    // Query without explicit status finds completed ("done") session
    const foundDone = await store.listSessions({ query: "AutoLogonCount" });
    expect(foundDone.total).toBe(1);
    expect(foundDone.query).toBe("AutoLogonCount");
    expect(foundDone.sessions[0].sessionId).toBe(s1.sessionId);
    expect(foundDone.sessions[0].status).toBe("done");
    expect(foundDone.sessions[0].matchedFields).toContain("decisions");
    expect(foundDone.sessions[0].matchScore).toBeGreaterThan(0);
    expect(foundDone.sessions[0].matchSnippet).toContain("AutoLogonCount");

    // Multi-word AND query across Thai + English
    const foundThai = await store.listSessions({ query: "สแกน modal" });
    expect(foundThai.total).toBe(1);
    expect(foundThai.sessions[0].title).toBe("KKSM QR Code Modal");

    // Explicit status filter still respected with query
    const onlyActive = await store.listSessions({ status: "active", query: "AutoLogonCount" });
    expect(onlyActive.total).toBe(0);
  });

  it("flags active sessions older than 7 days as stale", async () => {
    const root = await makeTempDir("nomsod-session-stale-");
    let clock = 1_790_000_000_000;
    const store = new ClusterSessionStore({
      rootDir: root,
      nodeName: "Undie",
      now: () => clock
    });

    const oldActive = await store.saveSessionCheckpoint({
      title: "Old Forgotten Task",
      checkpointNote: "Started long ago"
    });

    // Advance 9 days
    clock += 9 * 24 * 60 * 60 * 1000;
    const freshActive = await store.saveSessionCheckpoint({
      title: "Fresh Active Task",
      checkpointNote: "Just started"
    });

    const list = await store.listSessions({ status: "active" });
    expect(list.staleActiveCount).toBe(1);
    expect(list.staleActiveSessionIds).toEqual([oldActive.sessionId]);
    const oldItem = list.sessions.find(s => s.sessionId === oldActive.sessionId);
    const freshItem = list.sessions.find(s => s.sessionId === freshActive.sessionId);
    expect(oldItem?.staleDays).toBe(9);
    expect(freshItem?.staleDays).toBeUndefined();
  });
});

describe("Slice 2: CheckpointNudgeTracker", () => {
  it("nudges at threshold multiples, ignores read-only tools, resets on checkpoint or idle timeout", () => {
    let clock = 1_000_000;
    const tracker = new CheckpointNudgeTracker({
      threshold: 3,
      idleResetMs: 10_000,
      now: () => clock
    });

    // Read-only tools do not increment
    expect(tracker.recordToolSuccess("read_text_file")).toBeNull();
    expect(tracker.recordToolSuccess("list_sessions")).toBeNull();
    expect(tracker.count).toBe(0);

    // Mutating tools increment and nudge at 3
    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    expect(tracker.recordToolSuccess("execute_command")).toBeNull();
    const nudge3 = tracker.recordToolSuccess("write_text_file");
    expect(nudge3).toContain("3 mutating operations");

    // Does not spam on 4 or 5, nudges again on 6
    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    expect(tracker.recordToolSuccess("patch_text_file")).toContain("6 mutating operations");

    // Resets on save_session_checkpoint
    expect(tracker.recordToolSuccess("save_session_checkpoint")).toBeNull();
    expect(tracker.count).toBe(0);

    // Resets after idle timeout
    expect(tracker.recordToolSuccess("execute_command")).toBeNull();
    expect(tracker.count).toBe(1);
    clock += 15_000;
    expect(tracker.recordToolSuccess("execute_command")).toBeNull();
    expect(tracker.count).toBe(1);
  });

  it("can be disabled with threshold 0", () => {
    const tracker = new CheckpointNudgeTracker({ threshold: 0 });
    for (let i = 0; i < 10; i++) {
      expect(tracker.recordToolSuccess("execute_command")).toBeNull();
    }
  });
});

describe("Slice 3: ClusterMemoryStore CRUD, search, SHA guard, and peer sync", () => {
  it("validates memoryId strictly", () => {
    expect(validateMemoryId("cluster-topology")).toBe("cluster-topology");
    expect(() => validateMemoryId("../secret")).toThrow();
    expect(() => validateMemoryId("con")).toThrow();
    expect(() => validateMemoryId(".hidden")).toThrow();
  });

  it("supports save, get, search, SHA-256 guard, and delete", async () => {
    const root = await makeTempDir("nomsod-mem-crud-");
    const store = new ClusterMemoryStore({ rootDir: root, nodeName: "Undie" });

    const saved = await store.saveMemory({
      memoryId: "cluster-nodes",
      title: "Cluster Topology (Undie & mac)",
      category: "environment",
      tags: ["cluster", "tailscale"],
      content: "Undie runs Windows 11 x64; mac runs macOS arm64. Both sync over Tailscale."
    });
    expect(saved.ok).toBe(true);
    expect(saved.created).toBe(true);
    expect(saved.sha256).toHaveLength(64);

    // Read back
    const got = await store.getMemory({ memoryId: "cluster-nodes" });
    expect(got.found).toBe(true);
    expect(got.memory?.title).toBe("Cluster Topology (Undie & mac)");
    expect(got.sha256).toBe(saved.sha256);

    // Reject stale expectedSha256
    await expect(
      store.saveMemory({
        memoryId: "cluster-nodes",
        title: "Stale write",
        content: "Should fail",
        expectedSha256: "0".repeat(64)
      })
    ).rejects.toThrow(/SHA-256 mismatch/);

    // Update with matching expectedSha256
    const updated = await store.saveMemory({
      memoryId: "cluster-nodes",
      title: "Cluster Topology Updated",
      category: "environment",
      tags: ["cluster", "tailscale", "math"],
      content: "Undie, mac, and MATH nodes.",
      expectedSha256: saved.sha256
    });
    expect(updated.created).toBe(false);
    expect(updated.sha256).not.toBe(saved.sha256);

    // Search by query & category
    const searchRes = await store.searchMemories({ query: "MATH", category: "environment" });
    expect(searchRes.total).toBe(1);
    expect(searchRes.memories[0].memoryId).toBe("cluster-nodes");
    expect(searchRes.memories[0].matchedFields).toContain("tags");

    // Delete
    const del = await store.deleteMemory({ memoryId: "cluster-nodes" });
    expect(del.deleted).toBe(true);
    const afterDel = await store.getMemory({ memoryId: "cluster-nodes" });
    expect(afterDel.found).toBe(false);
  });

  it("syncs created, updated, and deleted memories across two peer nodes with HMAC auth", async () => {
    const rootA = await makeTempDir("nomsod-mem-peer-a-");
    const rootB = await makeTempDir("nomsod-mem-peer-b-");
    const clusterKey = "test-cluster-secret-key-1234567890";
    let peerBUrl = "";
    let peerAUrl = "";

    const storeA = new ClusterMemoryStore({
      rootDir: rootA,
      nodeName: "Undie",
      clusterId: "test-cluster",
      clusterKey,
      resolvePeers: async () => (peerBUrl ? [peerBUrl] : [])
    });
    const storeB = new ClusterMemoryStore({
      rootDir: rootB,
      nodeName: "mac",
      clusterId: "test-cluster",
      clusterKey,
      resolvePeers: async () => (peerAUrl ? [peerAUrl] : [])
    });

    await storeA.initialize();
    await storeB.initialize();
    peerAUrl = await startMemoryPeerServer(storeA);
    peerBUrl = await startMemoryPeerServer(storeB);

    // Save on A, sync to B
    const saved = await storeA.saveMemory({
      memoryId: "thai-encoding-rule",
      title: "Always use UTF-8 without BOM on Windows",
      category: "lesson",
      tags: ["windows", "utf8"],
      content: "Use EncodedCommand in PowerShell to prevent Thai mojibake."
    });
    expect(saved.syncedPeers).toBe(1);

    const syncB1 = await storeB.syncWithPeers();
    expect(syncB1.peersReached).toBe(1);
    const onB = await storeB.getMemory({ memoryId: "thai-encoding-rule" });
    expect(onB.found).toBe(true);
    expect(onB.memory?.originNode).toBe("Undie");

    // Delete on B, sync tombstone to A
    await storeB.deleteMemory({ memoryId: "thai-encoding-rule" });
    const syncA = await storeA.syncWithPeers();
    expect(syncA.peersReached).toBe(1);
    const onAAfterDel = await storeA.getMemory({ memoryId: "thai-encoding-rule" });
    expect(onAAfterDel.found).toBe(false);
  });
});

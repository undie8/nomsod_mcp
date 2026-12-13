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
    expect(tracker.recordToolSuccess("reload_runtime")).toBeNull();
    expect(tracker.recordToolSuccess("reload_device_runtime")).toBeNull();
  });

  it("escalates reminder urgency at 1x, 2x, and 3x+ threshold multiples", () => {
    const tracker = new CheckpointNudgeTracker({ threshold: 2 });
    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    const tier1 = tracker.recordToolSuccess("patch_text_file");
    expect(tier1).toMatch(/^Soft reminder: 2 mutating operations/);

    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    const tier2 = tracker.recordToolSuccess("patch_text_file");
    expect(tier2).toMatch(/^Overdue reminder: 4 mutating operations/);
    expect(tier2).toContain("Relay");

    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    const tier3 = tracker.recordToolSuccess("patch_text_file");
    expect(tier3).toMatch(/^Urgent checkpoint reminder: 6 mutating operations/);

    expect(tracker.recordToolSuccess("patch_text_file")).toBeNull();
    const tier4 = tracker.recordToolSuccess("patch_text_file");
    expect(tier4).toMatch(/^Urgent checkpoint reminder: 8 mutating operations/);
  });

  it("emits immediate non-blocking reminder after reload milestone tools", () => {
    const tracker = new CheckpointNudgeTracker({ threshold: 6 });
    const m1 = tracker.recordToolSuccess("reload_runtime");
    expect(m1).toMatch(/^Milestone reminder: reload_runtime succeeded \(1 mutating operation/);

    const m2 = tracker.recordToolSuccess("reload_device_runtime");
    expect(m2).toMatch(/^Milestone reminder: reload_device_runtime succeeded \(2 mutating operations/);

    expect(tracker.recordToolSuccess("save_session_checkpoint")).toBeNull();
    expect(tracker.count).toBe(0);
  });
});

describe("Session note limit separation and truncationDetails", () => {
  it("defaults checkpointNote/finalNote limit to 1200 while keeping list items at 600 and emitting truncationDetails only when clipped", async () => {
    const root = await makeTempDir("nomsod-note-limit-");
    const store = new ClusterSessionStore({ rootDir: root, nodeName: "Undie" });

    const note1100 = "n".repeat(1_100);
    const clean = await store.saveSessionCheckpoint({
      sessionId: "note-limit-ok",
      title: "Note Limit Check",
      decisions: ["d".repeat(550)],
      checkpointNote: note1100
    });
    expect(clean.truncatedFields).toEqual([]);
    expect(clean.truncationDetails).toBeUndefined();

    const clipped = await store.saveSessionCheckpoint({
      sessionId: "note-limit-ok",
      decisions: ["d".repeat(650)],
      checkpointNote: "c".repeat(1_350)
    });
    expect(clipped.truncatedFields).toEqual(["decisions", "checkpointNote"]);
    expect(clipped.truncationDetails).toEqual({
      decisions: { originalLength: 650, limit: 600 },
      checkpointNote: { originalLength: 1_350, limit: 1_200 }
    });

    const closedOk = await store.closeSession({
      sessionId: "note-limit-ok",
      finalNote: "f".repeat(1_200)
    });
    expect(closedOk.truncatedFields).toEqual([]);
    expect(closedOk.truncationDetails).toBeUndefined();
  });

  it("clamps maxCheckpointNoteChars to 200..4000 and reports close finalNote & list-count overflow", async () => {
    const lowRoot = await makeTempDir("nomsod-note-low-");
    const lowStore = new ClusterSessionStore({
      rootDir: lowRoot,
      nodeName: "Undie",
      maxListItems: 5,
      maxCheckpointNoteChars: 50
    });
    const savedLow = await lowStore.saveSessionCheckpoint({
      sessionId: "clamp-low",
      decisions: ["1", "2", "3", "4", "5", "6", "7"],
      checkpointNote: "x".repeat(250)
    });
    expect(savedLow.truncationDetails).toEqual({
      decisions: { originalLength: 7, limit: 5 },
      checkpointNote: { originalLength: 250, limit: 200 }
    });
    const closedLow = await lowStore.closeSession({
      sessionId: "clamp-low",
      finalNote: "y".repeat(260)
    });
    expect(closedLow.truncationDetails).toEqual({
      finalNote: { originalLength: 260, limit: 200 }
    });

    const highRoot = await makeTempDir("nomsod-note-high-");
    const highStore = new ClusterSessionStore({
      rootDir: highRoot,
      nodeName: "Undie",
      maxCheckpointNoteChars: 9_999
    });
    const savedHigh = await highStore.saveSessionCheckpoint({
      sessionId: "clamp-high",
      checkpointNote: "z".repeat(4_100)
    });
    expect(savedHigh.truncationDetails).toEqual({
      checkpointNote: { originalLength: 4_100, limit: 4_000 }
    });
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

  it("tracks major.minor revisions, bounds history, excludes history from search, and supports on-demand revision lookup", async () => {
    const root = await makeTempDir("nomsod-mem-rev-");
    const store = new ClusterMemoryStore({
      rootDir: root,
      nodeName: "Undie",
      maxRevisions: 5
    });
    await store.initialize();

    // 1. Initial creation -> v1.0
    const v10 = await store.saveMemory({
      memoryId: "cluster-ports",
      title: "Cluster Ports Reference",
      category: "architecture",
      tags: ["ports", "network"],
      content: "Gateway runs on port 3219. Supervisor runs on port 3220. Legacy alphaTokenOnlyInV10 is retired."
    });
    expect(v10.revision).toBe("1.0");
    expect(v10.previousRevision).toBeUndefined();
    expect(v10.historyCount).toBe(0);

    // 2. Small tweak -> auto-detects minor bump -> v1.1
    const v11 = await store.saveMemory({
      memoryId: "cluster-ports",
      title: "Cluster Ports Reference",
      category: "architecture",
      tags: ["ports", "network"],
      content: "Gateway runs on port 3219. Supervisor runs on port 3220. Legacy proxy is retired.",
      changeNote: "Remove old alphaToken note"
    });
    expect(v11.revision).toBe("1.1");
    expect(v11.previousRevision).toBe("1.0");
    expect(v11.historyCount).toBe(1);

    // 3. Search must NOT match text that only existed in old revision v1.0
    const oldTermSearch = await store.searchMemories({ query: "alphaTokenOnlyInV10" });
    expect(oldTermSearch.total).toBe(0);

    // Search returns revision and historyCount metadata
    const activeSearch = await store.searchMemories({ query: "3219" });
    expect(activeSearch.total).toBe(1);
    expect(activeSearch.memories[0].revision).toBe("1.1");
    expect(activeSearch.memories[0].historyCount).toBe(1);

    // 4. getMemory omits history by default, includes historyCount, and supports targeted revision lookup
    const defaultGet = await store.getMemory({ memoryId: "cluster-ports" });
    expect(defaultGet.found).toBe(true);
    expect(defaultGet.memory?.revision).toBe("1.1");
    expect(defaultGet.memory?.history).toBeUndefined();
    expect(defaultGet.historyCount).toBe(1);

    const targetedGet = await store.getMemory({ memoryId: "cluster-ports", revision: "1.0" });
    expect(targetedGet.memory?.history).toBeUndefined();
    expect(targetedGet.requestedRevision?.revision).toBe("1.0");
    expect(targetedGet.requestedRevision?.content).toContain("alphaTokenOnlyInV10");

    // 5. Metadata-only save (no content/title/category/tags change) does not bump or duplicate history
    const sameSave = await store.saveMemory({
      memoryId: "cluster-ports",
      title: "Cluster Ports Reference",
      category: "architecture",
      tags: ["ports", "network"],
      content: "Gateway runs on port 3219. Supervisor runs on port 3220. Legacy proxy is retired.",
      lastVerifiedAtMs: Date.now()
    });
    expect(sameSave.revision).toBe("1.1");
    expect(sameSave.historyCount).toBe(1);

    // 6. Explicit major bump or large rewrite -> v2.0
    const v20 = await store.saveMemory({
      memoryId: "cluster-ports",
      title: "Cluster Ports Reference",
      category: "architecture",
      tags: ["ports", "network"],
      content: "Completely rewritten topology using Unix domain sockets and encrypted peer tunnels.",
      changeNote: "Major rewrite for new transport"
    });
    expect(v20.revision).toBe("2.0");
    expect(v20.previousRevision).toBe("1.1");
    expect(v20.historyCount).toBe(2);

    // 7. Rolling window cap (maxRevisions = 5): 6 more minor updates -> capped at 5
    for (let i = 1; i <= 6; i++) {
      await store.saveMemory({
        memoryId: "cluster-ports",
        title: "Cluster Ports Reference",
        category: "architecture",
        tags: ["ports", "network"],
        content: `Completely rewritten topology using Unix domain sockets and encrypted peer tunnels. Note ${i}.`,
        bump: "minor"
      });
    }
    const fullGet = await store.getMemory({ memoryId: "cluster-ports", includeHistory: true });
    expect(fullGet.memory?.revision).toBe("2.6");
    expect(fullGet.historyCount).toBe(5);
    expect(fullGet.memory?.history?.map(h => h.revision)).toEqual(["2.5", "2.4", "2.3", "2.2", "2.1"]);

    // 8. Invalid revision returns requestedRevision: null instead of coercing to 1.0
    const badRevGet = await store.getMemory({ memoryId: "cluster-ports", revision: "v1.1" });
    expect(badRevGet.requestedRevision).toBeNull();
  });

  it("segments Thai text accurately for minor/major bump, preserves changeNote on metadata-only save, trims history on maxFileBytes, and syncs history across peers", async () => {
    const rootA = await makeTempDir("nomsod-mem-th-a-");
    const rootB = await makeTempDir("nomsod-mem-th-b-");
    const clusterKey = "test-cluster-key-rev-sync";
    let peerAUrl = "";
    let peerBUrl = "";

    const storeA = new ClusterMemoryStore({
      rootDir: rootA,
      nodeName: "Undie",
      clusterId: "test-cluster",
      clusterKey,
      maxFileBytes: 4096,
      resolvePeers: async () => (peerBUrl ? [peerBUrl] : [])
    });
    const storeB = new ClusterMemoryStore({
      rootDir: rootB,
      nodeName: "mac",
      clusterId: "test-cluster",
      clusterKey,
      maxFileBytes: 4096,
      resolvePeers: async () => (peerAUrl ? [peerAUrl] : [])
    });
    await storeA.initialize();
    await storeB.initialize();
    peerAUrl = await startMemoryPeerServer(storeA);
    peerBUrl = await startMemoryPeerServer(storeB);

    // Thai minor edit should bump 1.0 -> 1.1 (not 2.0)
    const th1 = await storeA.saveMemory({
      memoryId: "thai-notes",
      title: "คู่มือการตั้งค่าคลัสเตอร์นมสด",
      category: "environment",
      tags: ["thai", "cluster"],
      content: "ระบบคลัสเตอร์นมสดทำงานบนพอร์ต 3219 และซิงค์ข้อมูลอัตโนมัติระหว่างเครื่องหลักกับเครื่องแมคทุกสามสิบวินาทีผ่านเครือข่ายส่วนตัว",
      changeNote: "บันทึกครั้งแรก"
    });
    expect(th1.revision).toBe("1.0");

    const th2 = await storeA.saveMemory({
      memoryId: "thai-notes",
      title: "คู่มือการตั้งค่าคลัสเตอร์นมสด",
      category: "environment",
      tags: ["cluster", "thai"], // reordered tags + small Thai edit
      content: "ระบบคลัสเตอร์นมสดทำงานบนพอร์ต 34100 และซิงค์ข้อมูลอัตโนมัติระหว่างเครื่องหลักกับเครื่องแมคทุกสามสิบวินาทีผ่านเครือข่ายส่วนตัว",
      changeNote: "อัปเดตเลขพอร์ต"
    });
    expect(th2.revision).toBe("1.1");

    // Metadata-only save (same content/title/category and same tag set in different order) preserves changeNote & revision
    const thMeta = await storeA.saveMemory({
      memoryId: "thai-notes",
      title: "คู่มือการตั้งค่าคลัสเตอร์นมสด",
      category: "environment",
      tags: ["thai", "cluster"],
      content: "ระบบคลัสเตอร์นมสดทำงานบนพอร์ต 34100 และซิงค์ข้อมูลอัตโนมัติระหว่างเครื่องหลักกับเครื่องแมคทุกสามสิบวินาทีผ่านเครือข่ายส่วนตัว",
      lastVerifiedAtMs: Date.now()
    });
    expect(thMeta.revision).toBe("1.1");
    expect(thMeta.historyCount).toBe(1);
    const metaRead = await storeA.getMemory({ memoryId: "thai-notes" });
    expect(metaRead.memory?.changeNote).toBe("อัปเดตเลขพอร์ต");

    // Peer sync replicates revision, changeNote, and history
    await storeB.syncWithPeers();
    const onB = await storeB.getMemory({ memoryId: "thai-notes", includeHistory: true });
    expect(onB.found).toBe(true);
    expect(onB.memory?.revision).toBe("1.1");
    expect(onB.memory?.changeNote).toBe("อัปเดตเลขพอร์ต");
    expect(onB.historyCount).toBe(1);
    expect(onB.memory?.history?.[0].revision).toBe("1.0");

    // maxFileBytes trimming drops oldest history and records "history" in truncatedFields
    const bigBody = "A".repeat(1600);
    await storeA.saveMemory({ memoryId: "big-mem", title: "Big", content: `${bigBody} v1` });
    await storeA.saveMemory({ memoryId: "big-mem", title: "Big", content: `${bigBody} v2` });
    const big3 = await storeA.saveMemory({ memoryId: "big-mem", title: "Big", content: `${bigBody} v3` });
    expect(big3.truncatedFields).toContain("history");
    expect(big3.historyCount).toBeLessThan(2);
  });
});

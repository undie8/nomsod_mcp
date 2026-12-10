import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { prepareSearchDocument, searchWeightedDocuments } from "../src/supervisor/search-index.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("BM25 + Character Trigram Search Index", () => {
  it("ranks rare/specific terms higher than common terms via BM25 IDF", () => {
    const docs = [
      {
        item: "common-only",
        fallbackText: "fix system bug",
        buckets: [
          { field: "title", weight: 10, values: ["Fix system bug"] },
          { field: "content", weight: 4, values: ["General fix for system"] }
        ]
      },
      {
        item: "rare-match",
        fallbackText: "fix tailscale wireguard",
        buckets: [
          { field: "title", weight: 10, values: ["Fix Tailscale WireGuard MTU"] },
          { field: "content", weight: 4, values: ["Resolved WireGuard packet drop"] }
        ]
      },
      {
        item: "filler-1",
        fallbackText: "fix build",
        buckets: [{ field: "title", weight: 10, values: ["Fix build script"] }]
      },
      {
        item: "filler-2",
        fallbackText: "fix tests",
        buckets: [{ field: "title", weight: 10, values: ["Fix unit tests"] }]
      }
    ];

    const hits = searchWeightedDocuments(docs, "fix wireguard");
    expect(hits).toHaveLength(1);
    expect(hits[0].item).toBe("rare-match");
    expect(hits[0].score).toBeGreaterThan(0);
  });

  it("matches Thai continuous text and minor typos via trigram fallback", () => {
    const docs = [
      {
        item: "thai-doc",
        fallbackText: "การตั้งค่าระบบสแกนคิวอาร์โค้ด",
        buckets: [
          { field: "title", weight: 10, values: ["การตั้งค่าระบบสแกนคิวอาร์โค้ด"] },
          { field: "content", weight: 4, values: ["เปิดหน้าต่างสแกนคิวอาร์โค้ดในหน้าออเดอร์"] }
        ]
      },
      {
        item: "unrelated",
        fallbackText: "ตั้งค่าฐานข้อมูล",
        buckets: [{ field: "title", weight: 10, values: ["ตั้งค่าฐานข้อมูล PostgreSQL"] }]
      }
    ];

    // Slight spelling variation ("คิวอาร์โค้ต" vs "คิวอาร์โค้ด") still matches via trigrams
    const hits = searchWeightedDocuments(docs, "คิวอาร์โค้ต");
    expect(hits).toHaveLength(1);
    expect(hits[0].item).toBe("thai-doc");
  });
});

describe("In-Memory Record Cache performance & consistency", () => {
  it("serves repeated searches over 150 memories from RAM cache in < 50ms", async () => {
    const root = await makeTempDir("nomsod-mem-cache-perf-");
    const store = new ClusterMemoryStore({ rootDir: root, nodeName: "Undie" });
    await store.initialize();

    for (let i = 0; i < 150; i++) {
      await store.saveMemory({
        memoryId: `mem-${String(i).padStart(3, "0")}`,
        title: i === 77 ? "Nomsod Special Tailscale Topology" : `General Environment Note ${i}`,
        category: i % 2 === 0 ? "environment" : "lesson",
        tags: i === 77 ? ["tailscale", "special"] : ["general"],
        content: `Detailed observation number ${i} for performance verification.`
      });
    }

    const start = performance.now();
    const res = await store.searchMemories({ query: "Tailscale Topology" });
    const elapsedMs = performance.now() - start;

    expect(res.total).toBe(1);
    expect(res.memories[0].memoryId).toBe("mem-077");
    expect(elapsedMs).toBeLessThan(50);

    // Update & delete keep cache immediately consistent
    await store.deleteMemory({ memoryId: "mem-077" });
    const afterDel = await store.searchMemories({ query: "Tailscale Topology" });
    expect(afterDel.total).toBe(0);
  }, 20_000);

  it("keeps ClusterSessionStore cache consistent across save, update, and close", async () => {
    const root = await makeTempDir("nomsod-session-cache-");
    const store = new ClusterSessionStore({ rootDir: root, nodeName: "Undie" });
    await store.initialize();

    const saved = await store.saveSessionCheckpoint({
      title: "Cache Consistency Check",
      summary: "Initial summary with quantumflux keyword",
      checkpointNote: "Step 1"
    });

    const hit1 = await store.listSessions({ query: "quantumflux" });
    expect(hit1.total).toBe(1);
    expect(hit1.sessions[0].status).toBe("active");

    await store.closeSession({
      sessionId: saved.sessionId,
      summary: "Closed summary with quantumflux keyword",
      finalNote: "All done"
    });

    const hit2 = await store.listSessions({ query: "quantumflux" });
    expect(hit2.total).toBe(1);
    expect(hit2.sessions[0].status).toBe("done");
  });

  it("falls back to partial-token matches when strict AND returns zero results", () => {
    const buckets = [
      { field: "title", weight: 10, values: ["Tailscale MTU Fix on Windows"] },
      { field: "content", weight: 4, values: ["Adjusted WireGuard packet size for stability"] }
    ];
    const docs = [
      {
        item: "ts-doc",
        fallbackText: "Tailscale MTU Fix",
        buckets,
        prepared: prepareSearchDocument(buckets)
      },
      {
        item: "other",
        fallbackText: "Unrelated note",
        buckets: [{ field: "title", weight: 10, values: ["PostgreSQL Backup"] }]
      }
    ];

    // 2 of 3 tokens match ("tailscale", "wireguard"), "nonexistent" misses -> partial fallback returns ts-doc
    const partial = searchWeightedDocuments(docs, "tailscale wireguard nonexistent");
    expect(partial).toHaveLength(1);
    expect(partial[0].item).toBe("ts-doc");

    // 2-token query with 1 unmatched token must NOT trigger noisy 1-token partial fallback
    const noisyTwoToken = searchWeightedDocuments(docs, "tailscale nonexistent");
    expect(noisyTwoToken).toHaveLength(0);

    // Exact full match still scores higher than partial match
    const exact = searchWeightedDocuments(docs, "tailscale wireguard");
    expect(exact).toHaveLength(1);
    expect(exact[0].score).toBeGreaterThan(partial[0].score);
  });

  it("returns inline content and sha256 when includeContent=true with 32k total budget", async () => {
    const root = await makeTempDir("nomsod-mem-inline-content-");
    let tick = 1_700_000_000_000;
    const store = new ClusterMemoryStore({
      rootDir: root,
      nodeName: "Undie",
      now: () => (tick += 1_000)
    });
    await store.initialize();

    const longBody = "A".repeat(15_999);
    // Save m3 oldest so newest-first order is m1 (15999) -> m2 (15999) -> m3 (remaining=2 < 4)
    await store.saveMemory({ memoryId: "m3", title: "Gamma Note", content: "Gamma full body" });
    await store.saveMemory({ memoryId: "m2", title: "Beta Note", content: longBody });
    await store.saveMemory({ memoryId: "m1", title: "Alpha Note", content: longBody });

    const withoutContent = await store.searchMemories({ limit: 10 });
    expect(withoutContent.memories[0].content).toBeUndefined();
    expect(withoutContent.memories[0].sha256).toBeUndefined();

    const withContent = await store.searchMemories({ limit: 10, includeContent: true });
    expect(withContent.memories).toHaveLength(3);
    expect(withContent.memories[0].content).toBe(longBody);
    expect(withContent.memories[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(withContent.memories[1].content).toBe(longBody);
    // Remaining budget is 2 chars (< 4) -> 3rd item omits content instead of emitting "..."
    expect(withContent.memories[2].content).toBeUndefined();
    expect(withContent.memories[2].contentTruncated).toBe(true);
  });

  it("reads updated or deleted single files via O(1) getMemory without full directory reconcile", async () => {
    const root = await makeTempDir("nomsod-mem-get-o1-");
    const store = new ClusterMemoryStore({
      rootDir: root,
      nodeName: "Undie",
      reconcileIntervalMs: 60_000
    });
    await store.initialize();

    const saved = await store.saveMemory({
      memoryId: "single-check",
      title: "Original Title",
      content: "Original Content"
    });
    const hit1 = await store.getMemory({ memoryId: "single-check" });
    expect(hit1.found).toBe(true);
    expect(hit1.sha256).toBe(saved.sha256);

    // Corrupt JSON on disk evicts stale cache and returns found=false
    await fs.writeFile(path.join(store.memoriesDir, "single-check.json"), "{broken json", "utf8");
    const corrupt = await store.getMemory({ memoryId: "single-check" });
    expect(corrupt.found).toBe(false);
    expect(corrupt.memory).toBeNull();

    // Tombstone protection: deleted memory stays found=false even if file lingers on disk
    await store.saveMemory({
      memoryId: "tombstone-check",
      title: "Will Delete",
      content: "Temp"
    });
    const rawCopy = await fs.readFile(path.join(store.memoriesDir, "tombstone-check.json"), "utf8");
    await store.deleteMemory({ memoryId: "tombstone-check" });
    await fs.writeFile(path.join(store.memoriesDir, "tombstone-check.json"), rawCopy, "utf8");
    const afterTombstone = await store.getMemory({ memoryId: "tombstone-check" });
    expect(afterTombstone.found).toBe(false);

    // Externally created file discovered by getMemory syncs manifest so expectedSha256 save works
    const externalRecord = {
      version: 1,
      memoryId: "ext-file",
      title: "External",
      category: "general",
      tags: [],
      content: "Added outside store",
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      originNode: "Undie"
    };
    await fs.writeFile(
      path.join(store.memoriesDir, "ext-file.json"),
      JSON.stringify(externalRecord, null, 2),
      "utf8"
    );
    const extHit = await store.getMemory({ memoryId: "ext-file" });
    expect(extHit.found).toBe(true);
    const extUpdated = await store.saveMemory({
      memoryId: "ext-file",
      title: "External Updated",
      content: "CAS succeeded",
      expectedSha256: extHit.sha256
    });
    expect(extUpdated.ok).toBe(true);
  });

  it("does not block or fail saveMemory/deleteMemory when peers are slow or resolvePeers throws", async () => {
    const root = await makeTempDir("nomsod-mem-nonblock-notify-");
    const slowServer = http.createServer((_req, res) => {
      const t = setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }, 2_000);
      t.unref();
    });
    await new Promise<void>(resolve => slowServer.listen(0, "127.0.0.1", resolve));
    const addr = slowServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const store = new ClusterMemoryStore({
        rootDir: root,
        nodeName: "Undie",
        clusterKey: "test-cluster-key",
        notifyWaitMs: 120,
        resolvePeers: async () => [`http://127.0.0.1:${port}`]
      });
      await store.initialize();

      const start = performance.now();
      const saved = await store.saveMemory({
        memoryId: "fast-write",
        title: "Non-blocking Write",
        content: "Should not stall on slow peer"
      });
      const elapsedMs = performance.now() - start;

      expect(saved.ok).toBe(true);
      expect(saved.syncedPeers).toBe(0);
      expect(elapsedMs).toBeLessThan(800);

      const delStart = performance.now();
      const deleted = await store.deleteMemory({ memoryId: "fast-write" });
      expect(deleted.deleted).toBe(true);
      expect(performance.now() - delStart).toBeLessThan(800);
    } finally {
      slowServer.close();
    }

    // Throwing resolvePeers must not reject committed writes
    const root2 = await makeTempDir("nomsod-mem-throw-peers-");
    const throwingStore = new ClusterMemoryStore({
      rootDir: root2,
      nodeName: "Undie",
      clusterKey: "test-cluster-key",
      notifyWaitMs: 0,
      resolvePeers: async () => {
        throw new Error("peer discovery unavailable");
      }
    });
    await throwingStore.initialize();
    const saved2 = await throwingStore.saveMemory({
      memoryId: "safe-write",
      title: "Survives peer error",
      content: "OK"
    });
    expect(saved2.ok).toBe(true);
    expect(saved2.syncedPeers).toBe(0);
  });
});

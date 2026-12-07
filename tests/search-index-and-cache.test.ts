import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { searchWeightedDocuments } from "../src/supervisor/search-index.js";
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
  });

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
});

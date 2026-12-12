import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryManifest, MemoryManifestEntry, MemoryRecord } from "../src/shared/memory-types.js";
import { nullProtoRecord, readBoundedUtf8File, sha256Utf8 } from "../src/supervisor/cluster-sync-utils.js";
import {
  MANIFEST_FILENAME,
  createCachedMemoryEntry,
  loadMemoryManifest,
  parseMemoryJson,
  pruneMemoryTombstones,
  reconcileMemoryDiskLocked,
  saveMemoryManifest,
  type MemoryDiskContext
} from "../src/supervisor/memory-store-disk.js";
import {
  findSimilarMemories,
  formatMemoryGetResult,
  searchLoadedMemories,
  type LoadedMemoryEntry
} from "../src/supervisor/memory-store-query.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    version: 1,
    memoryId: "env-windows-setup",
    title: "Windows Boot Setup",
    category: "environment",
    tags: ["windows", "boot"],
    content: "Boot mode uses Windows Scheduled Tasks and LSA Secrets.",
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_100_000,
    originNode: "undie",
    revision: "1.1",
    ...overrides
  };
}

function makeLoaded(record: MemoryRecord): LoadedMemoryEntry {
  const raw = JSON.stringify(record);
  const entry = createCachedMemoryEntry(record, sha256Utf8(raw), record.updatedAtMs, raw.length);
  return {
    record: entry.record,
    sha256: entry.sha256,
    preparedSearch: entry.preparedSearch
  };
}

describe("Phase 24: memory-store-disk and memory-store-query modules", () => {
  it("parses memory JSON, prunes expired tombstones, and reconciles local disk", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mem-disk-"));
    tempDirs.push(dir);

    const rec = makeRecord({
      history: [
        {
          revision: "1.0",
          title: "Initial Boot Setup",
          category: "environment",
          tags: ["windows"],
          content: "Old content",
          updatedAtMs: 1_700_000_000_000,
          originNode: "undie"
        }
      ]
    });
    const parsed = parseMemoryJson(JSON.stringify(rec), {
      expectedId: rec.memoryId,
      nodeName: "undie",
      maxRevisions: 5
    });
    expect(parsed?.memoryId).toBe("env-windows-setup");
    expect(parsed?.history).toHaveLength(1);
    expect(
      parseMemoryJson(JSON.stringify(rec), {
        expectedId: "other-id",
        nodeName: "undie",
        maxRevisions: 5
      })
    ).toBeNull();

    const manifest: MemoryManifest = {
      version: 1,
      nodeName: "undie",
      updatedAtMs: 0,
      entries: nullProtoRecord<MemoryManifestEntry>()
    };
    manifest.entries["old-deleted"] = {
      memoryId: "old-deleted",
      sha256: "",
      bytes: 0,
      updatedAtMs: 1_000,
      originNode: "undie",
      deleted: true
    };
    manifest.entries["fresh-deleted"] = {
      memoryId: "fresh-deleted",
      sha256: "",
      bytes: 0,
      updatedAtMs: 9_500,
      originNode: "undie",
      deleted: true
    };
    pruneMemoryTombstones(manifest, 10_000, 1_000);
    expect(manifest.entries["old-deleted"]).toBeUndefined();
    expect(manifest.entries["fresh-deleted"]?.deleted).toBe(true);

    const manifestPath = path.join(dir, MANIFEST_FILENAME);
    await saveMemoryManifest(manifest, manifestPath, dir, "undie", 10_000, 1_000);
    const reloaded = await loadMemoryManifest(manifestPath, dir, "undie");
    expect(reloaded?.entries["fresh-deleted"]?.deleted).toBe(true);

    // Write a memory file and reconcile
    const memPath = path.join(dir, `${rec.memoryId}.json`);
    await fs.writeFile(memPath, JSON.stringify(rec, null, 2), "utf8");
    const ctx: MemoryDiskContext = {
      memoriesDir: dir,
      nodeName: "undie",
      maxFileBytes: 256 * 1024,
      maxRevisions: 10,
      recordCache: new Map(),
      manifest: reloaded!,
      now: () => 1_700_000_200_000,
      memoryFilePath: id => path.join(dir, `${id}.json`),
      tryReadBounded: async (p, max) => readBoundedUtf8File(p, dir, max).catch(() => null)
    };

    const first = await reconcileMemoryDiskLocked(ctx);
    expect(first.changed).toBe(true);
    expect(ctx.manifest.entries[rec.memoryId]?.deleted).toBeUndefined();
    expect(ctx.recordCache.has(rec.memoryId)).toBe(true);

    // Delete file externally -> reconcile marks tombstone & evicts cache
    await fs.unlink(memPath);
    const second = await reconcileMemoryDiskLocked(ctx);
    expect(second.changed).toBe(true);
    expect(ctx.manifest.entries[rec.memoryId]?.deleted).toBe(true);
    expect(ctx.recordCache.has(rec.memoryId)).toBe(false);
  });

  it("filters, ranks, formats revisions, and finds similar memories cleanly", () => {
    const recA = makeRecord({
      memoryId: "env-windows-setup",
      title: "Windows Boot Setup",
      category: "environment",
      tags: ["windows", "boot"],
      accountEmail: "gunnctm@gmail.com",
      expiresAtMs: 1_700_000_050_000,
      history: [
        {
          revision: "1.0",
          title: "Old Title",
          category: "environment",
          tags: ["windows"],
          content: "Original",
          updatedAtMs: 1_700_000_000_000,
          originNode: "undie"
        }
      ]
    });
    const recB = makeRecord({
      memoryId: "pref-deploy-style",
      title: "Deployment Preference",
      category: "preference",
      tags: ["deploy"],
      content: "Always publish via publish.ps1 -SyncPeers.",
      updatedAtMs: 1_700_000_200_000
    });

    const loadedA = makeLoaded(recA);
    const loadedB = makeLoaded(recB);

    const filtered = searchLoadedMemories(
      [loadedA, loadedB],
      { category: "environment", accountEmail: "gunnctm@gmail.com", includeContent: true },
      { nodeName: "undie", nowMs: 1_700_000_100_000 }
    );
    expect(filtered.total).toBe(1);
    expect(filtered.memories[0].memoryId).toBe("env-windows-setup");
    expect(filtered.memories[0].expired).toBe(true);
    expect(filtered.memories[0].content).toContain("LSA Secrets");

    const searched = searchLoadedMemories(
      [loadedA, loadedB],
      { query: "publish.ps1" },
      { nodeName: "undie", nowMs: 1_700_000_100_000 }
    );
    expect(searched.memories[0].memoryId).toBe("pref-deploy-style");
    expect(searched.memories[0].matchScore).toBeGreaterThan(0);

    const getWithRev = formatMemoryGetResult(recA, loadedA.sha256, {
      memoryId: recA.memoryId,
      includeHistory: false,
      revision: "1.0"
    });
    expect(getWithRev.memory?.history).toBeUndefined();
    expect(getWithRev.requestedRevision?.title).toBe("Old Title");
    expect(getWithRev.historyCount).toBe(1);

    const similar = findSimilarMemories(
      [
        { item: recA, fallbackText: recA.title, prepared: loadedA.preparedSearch },
        { item: recB, fallbackText: recB.title, prepared: loadedB.preparedSearch }
      ],
      "Windows Boot",
      3
    );
    expect(similar?.[0]?.memoryId).toBe("env-windows-setup");
  });
});

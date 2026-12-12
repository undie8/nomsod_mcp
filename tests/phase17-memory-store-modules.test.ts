import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../src/shared/memory-types.js";
import { AsyncMutex } from "../src/supervisor/cluster-sync-utils.js";
import {
  bumpRevision,
  detectMemoryBump,
  mergeMemoryRevisionHistory,
  normalizeCategory,
  normalizeRevision,
  parseRevision,
  validateMemoryId
} from "../src/supervisor/memory-store-helpers.js";
import {
  serveMemoryPeerHttp,
  type MemoryPeerSyncContext
} from "../src/supervisor/memory-store-peer-sync.js";

function makeMemoryRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    version: 1,
    memoryId: "arch-notes-1",
    title: "Architecture Notes",
    category: "architecture",
    tags: ["cluster", "sync"],
    content: "Initial architecture decisions for Nomsod MCP cluster sync.",
    revision: "1.0",
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_001_000,
    originNode: "Undie",
    ...overrides
  };
}

function makeMockPeerContext(clusterKey: string): MemoryPeerSyncContext {
  return {
    memoriesDir: "D:\\tmp\\memories",
    nodeName: "Undie",
    clusterId: "nomsod-test",
    clusterKey,
    maxFileBytes: 256 * 1024,
    maxMemories: 500,
    maxRevisions: 10,
    tombstoneRetentionMs: 90 * 24 * 60 * 60 * 1000,
    notifyWaitMs: 0,
    mutex: new AsyncMutex(),
    inFlightNotifyPeers: new Set<string>(),
    now: () => 1_700_000_010_000,
    log: () => {},
    resolvePeers: async () => [],
    isStopped: () => false,
    getManifest: () => ({ version: 1, nodeName: "Undie", updatedAtMs: 1_700_000_010_000, entries: {} }),
    initializeLocked: async () => {},
    saveManifestLocked: async () => {},
    reconcileLocalDisk: async () => {},
    syncWithPeers: async () => ({ peersReached: 0, applied: 0 }),
    memoryFilePath: id => `D:\\tmp\\memories\\${id}.json`,
    tryReadBounded: async () => null,
    parseMemoryJson: () => null,
    readMemoryRecord: async () => null,
    setCachedRecord: () => {},
    deleteCachedRecord: () => {}
  };
}

function makeMockResponse(): {
  res: ServerResponse;
  getStatus: () => number;
  getBody: () => string;
} {
  let statusCode = 0;
  let body = "";
  const res = {
    writeHead(status: number) {
      statusCode = status;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString();
      return this;
    }
  } as unknown as ServerResponse;
  return { res, getStatus: () => statusCode, getBody: () => body };
}

describe("phase17 memory-store extracted modules", () => {
  it("parses, normalizes, bumps revisions and detects minor vs major diffs (including Thai)", () => {
    expect(parseRevision("02.05")).toBe("2.5");
    expect(parseRevision("invalid")).toBeNull();
    expect(normalizeRevision(undefined)).toBe("1.0");
    expect(bumpRevision("1.2", "minor")).toBe("1.3");
    expect(bumpRevision("1.2", "major")).toBe("2.0");

    // Category change always triggers major bump
    expect(
      detectMemoryBump(
        { title: "A", category: "ops", content: "same text" },
        { title: "A", category: "architecture", content: "same text" }
      )
    ).toBe("major");

    // Small Thai text edit stays minor; full rewrite becomes major
    expect(
      detectMemoryBump(
        {
          title: "บันทึกการตั้งค่าระบบ",
          category: "ops",
          content: "เซิร์ฟเวอร์หลักทำงานบนเครื่อง Undie และซิงก์ข้อมูลไปยังเครื่อง mac ทุกสามสิบวินาทีอย่างต่อเนื่อง"
        },
        {
          title: "บันทึกการตั้งค่าระบบ",
          category: "ops",
          content: "เซิร์ฟเวอร์หลักทำงานบนเครื่อง Undie และซิงก์ข้อมูลไปยังเครื่อง mac ทุกสิบห้าวินาทีอย่างต่อเนื่อง"
        }
      )
    ).toBe("minor");

    expect(
      detectMemoryBump(
        {
          title: "บันทึกการตั้งค่าระบบ",
          category: "ops",
          content: "เซิร์ฟเวอร์หลักทำงานบนเครื่อง Undie"
        },
        {
          title: "แผนการย้ายฐานข้อมูลใหม่",
          category: "ops",
          content: "ย้ายข้อมูลทั้งหมดไปใช้ระบบจัดเก็บแบบกระจายศูนย์แทนของเดิม"
        }
      )
    ).toBe("major");
  });

  it("validates memory IDs and normalizes categories safely", () => {
    expect(validateMemoryId("  My_Memory-01 ")).toBe("my_memory-01");
    expect(() => validateMemoryId("../escape")).toThrow(/Invalid memoryId/);
    expect(() => validateMemoryId("con")).toThrow(/Invalid memoryId/);
    expect(normalizeCategory("  Ops / Deploy! ")).toBe("ops-deploy");
    expect(normalizeCategory("!!!")).toBe("general");
  });

  it("preserves concurrent edits when merging memory revision history", () => {
    const winner = makeMemoryRecord({
      revision: "1.1",
      content: "Updated content from mac peer",
      updatedAtMs: 1_700_000_005_000,
      originNode: "mac"
    });
    const loser = makeMemoryRecord({
      revision: "1.1",
      content: "Concurrent local edit on Undie",
      updatedAtMs: 1_700_000_004_000,
      originNode: "Undie"
    });

    const merged = mergeMemoryRevisionHistory(winner, loser, 5);
    expect(merged.changed).toBe(true);
    expect(merged.history).toHaveLength(1);
    expect(merged.history[0].originNode).toBe("Undie");
    expect(merged.history[0].content).toBe("Concurrent local edit on Undie");
    expect(merged.history[0].changeNote).toContain("Merged concurrent edit from Undie");
  });

  it("handles unrelated paths, missing clusterKey (503), and unauthorized peer requests (403)", async () => {
    const req = { method: "GET", headers: {} } as unknown as IncomingMessage;

    const unrelated = makeMockResponse();
    const handledUnrelated = await serveMemoryPeerHttp(
      makeMockPeerContext("secret-key"),
      req,
      unrelated.res,
      new URL("http://localhost/peer/sessions/manifest")
    );
    expect(handledUnrelated).toBe(false);

    const noKey = makeMockResponse();
    const handledNoKey = await serveMemoryPeerHttp(
      makeMockPeerContext(""),
      req,
      noKey.res,
      new URL("http://localhost/peer/memories/manifest")
    );
    expect(handledNoKey).toBe(true);
    expect(noKey.getStatus()).toBe(503);
    expect(JSON.parse(noKey.getBody())).toEqual({ error: "cluster_sync_not_configured" });

    const unauth = makeMockResponse();
    const handledUnauth = await serveMemoryPeerHttp(
      makeMockPeerContext("secret-key"),
      req,
      unauth.res,
      new URL("http://localhost/peer/memories/manifest")
    );
    expect(handledUnauth).toBe(true);
    expect(unauth.getStatus()).toBe(403);
    expect(JSON.parse(unauth.getBody())).toEqual({ error: "unauthorized_peer" });
  });
});

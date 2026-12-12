import { describe, expect, it } from "vitest";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { computeNodeStaggerMs, isSshRelayFailoverError } from "../src/supervisor/ssh-target-dispatcher.js";
import { searchFiles } from "../src/agent/search-helper.js";
import { probeNativeHelper } from "../src/agent/native-helper.js";

function makeTmpDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startToggleablePeerServer(
  handler: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>
): Promise<{ baseUrl: string; setOnline: (v: boolean) => void; close: () => Promise<void> }> {
  let online = true;
  const server = http.createServer((req, res) => {
    if (!online) {
      res.destroy();
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    void handler(req, res, url)
      .then(handled => {
        if (!handled && !res.writableEnded) {
          res.statusCode = 404;
          res.end("not found");
        }
      })
      .catch(err => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end(err instanceof Error ? err.message : String(err));
        }
      });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setOnline: v => {
      online = v;
    },
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

describe("Phase 7 — Multi-Node Offline Recovery, Parallel Native Search & Dispatcher Helpers", () => {
  it("recovers and converges memory + session stores cleanly after a network partition", async () => {
    const dirA = makeTmpDir("nomsod-p7-rec-a-");
    const dirB = makeTmpDir("nomsod-p7-rec-b-");
    let serverA: Awaited<ReturnType<typeof startToggleablePeerServer>> | null = null;
    let serverB: Awaited<ReturnType<typeof startToggleablePeerServer>> | null = null;
    try {
      const key = "phase7-partition-recovery-key";
      let clockA = 1_750_000_000_000;
      let clockB = 1_750_000_000_000;
      let peerAUrl = "";
      let peerBUrl = "";

      const memA = new ClusterMemoryStore({
        rootDir: dirA,
        nodeName: "Undie",
        clusterId: "cluster-p7",
        clusterKey: key,
        now: () => clockA,
        resolvePeers: async () => (peerBUrl ? [peerBUrl] : [])
      });
      const memB = new ClusterMemoryStore({
        rootDir: dirB,
        nodeName: "mac",
        clusterId: "cluster-p7",
        clusterKey: key,
        now: () => clockB,
        resolvePeers: async () => (peerAUrl ? [peerAUrl] : [])
      });
      const sessA = new ClusterSessionStore({
        rootDir: dirA,
        nodeName: "Undie",
        clusterId: "cluster-p7",
        clusterKey: key,
        now: () => clockA,
        resolvePeers: async () => (peerBUrl ? [peerBUrl] : [])
      });
      const sessB = new ClusterSessionStore({
        rootDir: dirB,
        nodeName: "mac",
        clusterId: "cluster-p7",
        clusterKey: key,
        now: () => clockB,
        resolvePeers: async () => (peerAUrl ? [peerAUrl] : [])
      });

      await Promise.all([memA.initialize(), memB.initialize(), sessA.initialize(), sessB.initialize()]);

      serverA = await startToggleablePeerServer(async (req, res, url) => {
        if (await memA.servePeerHttp(req, res, url)) return true;
        return sessA.servePeerHttp(req, res, url);
      });
      serverB = await startToggleablePeerServer(async (req, res, url) => {
        if (await memB.servePeerHttp(req, res, url)) return true;
        return sessB.servePeerHttp(req, res, url);
      });
      peerAUrl = serverA.baseUrl;
      peerBUrl = serverB.baseUrl;

      // Simulate full network partition (both peers unreachable)
      serverA.setOnline(false);
      serverB.setOnline(false);

      clockA += 1_000;
      await memA.saveMemory({
        memoryId: "offline-from-undie",
        title: "Offline Undie Fact",
        content: "Created while partitioned on Undie"
      });
      await sessA.saveSessionCheckpoint({
        sessionId: "sess-partition-01",
        title: "Partition Test Session",
        summary: "Undie checkpoint while offline",
        checkpointNote: "Checkpoint from Undie"
      });

      clockB += 5_000;
      await memB.saveMemory({
        memoryId: "offline-from-mac",
        title: "Offline Mac Fact",
        content: "Created while partitioned on mac"
      });
      await sessB.saveSessionCheckpoint({
        sessionId: "sess-partition-02",
        title: "Mac Offline Session",
        summary: "Mac checkpoint while offline",
        checkpointNote: "Checkpoint from mac"
      });

      // Sync attempts during partition must fail gracefully without crashing
      const offlineSyncA = await memA.syncWithPeers();
      expect(offlineSyncA.peersReached).toBe(0);

      // Heal partition: both nodes come back online
      serverA.setOnline(true);
      serverB.setOnline(true);

      await Promise.all([
        memA.syncWithPeers(),
        memB.syncWithPeers(),
        sessA.syncWithPeers(),
        sessB.syncWithPeers()
      ]);

      // Both nodes now hold both memories and both sessions
      expect((await memA.getMemory({ memoryId: "offline-from-mac" }))?.memory?.content).toBe(
        "Created while partitioned on mac"
      );
      expect((await memB.getMemory({ memoryId: "offline-from-undie" }))?.memory?.content).toBe(
        "Created while partitioned on Undie"
      );
      expect((await sessA.getSession({ sessionId: "sess-partition-02" }))?.session?.title).toBe(
        "Mac Offline Session"
      );
      expect((await sessB.getSession({ sessionId: "sess-partition-01" }))?.session?.title).toBe(
        "Partition Test Session"
      );

      // Idempotent convergence check: repeat sync applies 0 changes
      const repeatMemA = await memA.syncWithPeers();
      const repeatMemB = await memB.syncWithPeers();
      expect(repeatMemA.applied).toBe(0);
      expect(repeatMemB.applied).toBe(0);
    } finally {
      if (serverA) await serverA.close();
      if (serverB) await serverB.close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("runs parallel nomsod-native search across 36 files with exact TS fallback parity", async () => {
    const tmp = makeTmpDir("nomsod-p7-parallel-");
    const prevEnv = process.env.NOMSOD_NATIVE_BIN;
    try {
      for (let i = 0; i < 36; i++) {
        const sub = path.join(tmp, `pkg-${String(i % 4).padStart(2, "0")}`);
        mkdirSync(sub, { recursive: true });
        const content = [
          `// file index ${i}`,
          i % 3 === 0 ? `const marker = "PARALLEL_NEEDLE_${i}"; // ภาษาไทย` : `const filler = ${i};`,
          `export const ok = true;`
        ].join("\n");
        writeFileSync(path.join(sub, `mod-${String(i).padStart(2, "0")}.ts`), content, "utf8");
      }

      delete process.env.NOMSOD_NATIVE_BIN;
      const probe = await probeNativeHelper();
      expect(probe.available).toBe(true);
      expect(probe.capabilities).toContain("search_parallel");

      const nativeRes = await searchFiles({
        path: tmp,
        query: "PARALLEL_NEEDLE_",
        pattern: "*.ts",
        maxResults: 50
      });
      expect(nativeRes.totalMatches).toBe(12);
      expect(nativeRes.totalFilesScanned).toBe(36);
      expect(nativeRes.truncated).toBe(false);

      // Verify maxResults truncation under parallel workers
      const cappedRes = await searchFiles({
        path: tmp,
        query: "PARALLEL_NEEDLE_",
        pattern: "*.ts",
        maxResults: 5
      });
      expect(cappedRes.totalMatches).toBe(5);
      expect(cappedRes.truncated).toBe(true);

      // Compare match set against TS fallback
      process.env.NOMSOD_NATIVE_BIN = "off";
      const tsRes = await searchFiles({
        path: tmp,
        query: "PARALLEL_NEEDLE_",
        pattern: "*.ts",
        maxResults: 50
      });
      expect(tsRes.totalMatches).toBe(nativeRes.totalMatches);
      const nativeSet = new Set(nativeRes.matches.map(m => `${m.file}:${m.line}:${m.column}`));
      const tsSet = new Set(tsRes.matches.map(m => `${m.file}:${m.line}:${m.column}`));
      expect(nativeSet).toEqual(tsSet);

      // Asymmetric early large file (>2048 lines, match near EOF) + many small late files with low maxResults
      const bigLines = Array.from({ length: 2200 }, (_, idx) => `const pad_${idx} = ${idx};`);
      bigLines.push(`const lateHit = "ASYMMETRIC_EOF_NEEDLE";`);
      writeFileSync(path.join(tmp, "000-big-early.ts"), bigLines.join("\n"), "utf8");
      for (let j = 0; j < 15; j++) {
        writeFileSync(
          path.join(tmp, `zzz-small-${String(j).padStart(2, "0")}.ts`),
          `const smallHit = "ASYMMETRIC_EOF_NEEDLE";\n`,
          "utf8"
        );
      }
      const asymNative = await searchFiles({
        path: tmp,
        query: "ASYMMETRIC_EOF_NEEDLE",
        pattern: "*.ts",
        maxResults: 3
      });
      expect(asymNative.totalMatches).toBe(3);
      expect(asymNative.truncated).toBe(true);
      expect(asymNative.matches[0]?.file).toBe("000-big-early.ts");
      expect(asymNative.matches[0]?.line).toBe(2201);
    } finally {
      if (prevEnv === undefined) delete process.env.NOMSOD_NATIVE_BIN;
      else process.env.NOMSOD_NATIVE_BIN = prevEnv;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("computes deterministic node stagger and classifies SSH relay failover errors", () => {
    const s1 = computeNodeStaggerMs("Undie", 12_000);
    const s2 = computeNodeStaggerMs("Undie", 12_000);
    expect(s1).toBe(s2);
    expect(s1).toBeGreaterThanOrEqual(0);
    expect(s1).toBeLessThan(12_000);

    expect(isSshRelayFailoverError("Connection refused", "exec")).toBe(true);
    expect(isSshRelayFailoverError("Permission denied (publickey)", "exec")).toBe(true);
    expect(isSshRelayFailoverError("Permission denied", "ssh.probe")).toBe(true);
    expect(isSshRelayFailoverError("Permission denied", "file.read")).toBe(false);
    expect(isSshRelayFailoverError("Syntax error in bash command", "exec")).toBe(false);
  });
});

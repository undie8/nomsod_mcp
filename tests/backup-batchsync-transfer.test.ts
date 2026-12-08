import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { captureFileBackup, listFileBackups, restoreFileBackup } from "../src/agent/file-backup.js";
import { executeAction } from "../src/agent/actions.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startPeerServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>
): Promise<{ url: string; hitPaths: string[] }> {
  const hitPaths: string[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    hitPaths.push(url.pathname);
    if (await handler(req, res, url)) return;
    res.writeHead(404);
    res.end("not_found");
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind port");
  return { url: `http://127.0.0.1:${addr.port}`, hitPaths };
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

describe("Slice 1: File Auto-Backup & Restore", () => {
  it("captures rolling backups, prunes excess, verifies SHA-256, and restores cleanly", async () => {
    const dir = await makeTempDir("nomsod-backup-test-");
    const backupDir = path.join(dir, "backups");
    const file = path.join(dir, "config.txt");

    await fs.writeFile(file, "version-1\n", "utf8");
    const b1 = await captureFileBackup(file, "fs.patch", { backupDir, maxBackups: 2 });
    expect(b1).not.toBeNull();

    await fs.writeFile(file, "version-2\n", "utf8");
    const b2 = await captureFileBackup(file, "fs.write", { backupDir, maxBackups: 2 });
    expect(b2).not.toBeNull();

    await fs.writeFile(file, "version-3\n", "utf8");
    const b3 = await captureFileBackup(file, "fs.patch", { backupDir, maxBackups: 2 });
    expect(b3).not.toBeNull();

    // Rolling limit of 2 prunes oldest (b1)
    const listed = await listFileBackups({ path: file, backupDir });
    expect(listed.total).toBe(2);
    expect(listed.backups.map(b => b.backupId)).toEqual([b3!.backupId, b2!.backupId]);

    // Restore b2 ("version-2\n")
    const restored = await restoreFileBackup(b2!.backupId, { backupDir });
    expect(restored.ok).toBe(true);
    expect(restored.preRestoreBackupId).toBeTruthy();
    expect(await fs.readFile(file, "utf8")).toBe("version-2\n");
  });
});

describe("Slice 2: Batch Peer Sync for Memory & Session stores", () => {
  it("syncs multiple memories using /peer/memories/batch instead of per-item requests", async () => {
    const rootA = await makeTempDir("nomsod-batch-mem-a-");
    const rootB = await makeTempDir("nomsod-batch-mem-b-");
    const clusterKey = "batch-test-secret-key-0123456789";

    const storeA = new ClusterMemoryStore({
      rootDir: rootA,
      nodeName: "Undie",
      clusterId: "batch-cluster",
      clusterKey
    });
    await storeA.initialize();

    for (let i = 0; i < 10; i++) {
      await storeA.saveMemory({
        memoryId: `batch-mem-${i}`,
        title: `Batch Memory ${i}`,
        category: "lesson",
        content: `Content for batch memory ${i}`
      });
    }

    const peerA = await startPeerServer((req, res, url) => storeA.servePeerHttp(req, res, url));
    const storeB = new ClusterMemoryStore({
      rootDir: rootB,
      nodeName: "mac",
      clusterId: "batch-cluster",
      clusterKey,
      resolvePeers: async () => [peerA.url]
    });
    await storeB.initialize();

    const res = await storeB.syncWithPeers();
    expect(res.peersReached).toBe(1);
    expect(res.applied).toBe(10);
    expect(peerA.hitPaths).toContain("/peer/memories/batch");
    expect(peerA.hitPaths.filter(p => p === "/peer/memories/item")).toHaveLength(0);

    const check = await storeB.getMemory({ memoryId: "batch-mem-9" });
    expect(check.found).toBe(true);
  });

  it("syncs multiple sessions using /internal/sessions/batch instead of per-file requests", async () => {
    const rootA = await makeTempDir("nomsod-batch-sess-a-");
    const rootB = await makeTempDir("nomsod-batch-sess-b-");
    const clusterKey = "batch-session-secret-key-0123456789";

    const storeA = new ClusterSessionStore({
      rootDir: rootA,
      nodeName: "Undie",
      clusterId: "batch-cluster",
      clusterKey
    });
    await storeA.initialize();

    for (let i = 0; i < 6; i++) {
      await storeA.saveSessionCheckpoint({
        title: `Batch Session ${i}`,
        summary: `Summary ${i}`,
        checkpointNote: `Note ${i}`
      });
    }

    const peerA = await startPeerServer((req, res, url) => storeA.servePeerHttp(req, res, url));
    const storeB = new ClusterSessionStore({
      rootDir: rootB,
      nodeName: "mac",
      clusterId: "batch-cluster",
      clusterKey,
      resolvePeers: async () => [peerA.url]
    });
    await storeB.initialize();

    const res = await storeB.syncWithPeers();
    expect(res.peersReached).toBe(1);
    expect(res.applied).toBe(6);
    expect(peerA.hitPaths).toContain("/internal/sessions/batch");
    expect(peerA.hitPaths.filter(p => p === "/internal/sessions/file")).toHaveLength(0);

    const listB = await storeB.listSessions({ status: "all", limit: 20 });
    expect(listB.total).toBe(6);
  });
});

describe("Slice 3: Chunked Cross-Node Binary File Transfer", () => {
  it("transfers a multi-chunk binary file with SHA-256 verification and overwrite protection", async () => {
    const dir = await makeTempDir("nomsod-xfer-test-");
    const srcFile = path.join(dir, "source.bin");
    const dstFile = path.join(dir, "dest.bin");

    // 1.2 MB random binary payload (> 2 chunks of 512 KB)
    const payload = randomBytes(1_200_000);
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    await fs.writeFile(srcFile, payload);

    const tempId = randomBytes(12).toString("hex");
    let offset = 0;
    let totalBytes = 0;
    let fileSha256 = "";
    let chunks = 0;

    while (true) {
      const readRes = (await executeAction("fs.read_chunk", {
        path: srcFile,
        offset,
        length: 512 * 1024
      })) as any;

      if (offset === 0) {
        totalBytes = readRes.totalBytes;
        fileSha256 = readRes.fileSha256;
      }

      const writeRes = (await executeAction("fs.write_chunk", {
        path: dstFile,
        tempId,
        offset,
        totalBytes,
        dataBase64: readRes.dataBase64,
        expectedFileSha256: fileSha256,
        overwrite: false,
        finalize: readRes.eof
      })) as any;

      chunks += 1;
      if (readRes.eof) {
        expect(writeRes.ok).toBe(true);
        expect(writeRes.finalized).toBe(true);
        expect(writeRes.sha256).toBe(expectedSha);
        expect(writeRes.bytes).toBe(payload.length);
        break;
      }
      offset = readRes.nextOffset;
    }

    expect(chunks).toBe(3);
    const copied = await fs.readFile(dstFile);
    expect(copied.equals(payload)).toBe(true);

    // Rejects overwrite when overwrite=false
    await expect(
      executeAction("fs.write_chunk", {
        path: dstFile,
        tempId: randomBytes(12).toString("hex"),
        offset: 0,
        totalBytes: 4,
        dataBase64: Buffer.from("test").toString("base64"),
        overwrite: false,
        finalize: true
      })
    ).rejects.toThrow(/already exists/i);

    // Allows transfer sizes > 50 MB (up to 100 MB) and rejects > 100 MB
    const bigTarget = path.join(dir, "big.bin");
    const bigTempId = randomBytes(12).toString("hex");
    const sixtyMbRes = (await executeAction("fs.write_chunk", {
      path: bigTarget,
      tempId: bigTempId,
      offset: 0,
      totalBytes: 60 * 1024 * 1024,
      dataBase64: Buffer.from("abcd").toString("base64"),
      overwrite: true,
      finalize: false
    })) as any;
    expect(sixtyMbRes.ok).toBe(true);
    expect(sixtyMbRes.finalized).toBe(false);

    await expect(
      executeAction("fs.write_chunk", {
        path: bigTarget,
        tempId: randomBytes(12).toString("hex"),
        offset: 0,
        totalBytes: 100 * 1024 * 1024 + 1,
        dataBase64: Buffer.from("abcd").toString("base64"),
        overwrite: true,
        finalize: false
      })
    ).rejects.toThrow(/exceeds maximum size of 104857600 bytes/i);
  });
});

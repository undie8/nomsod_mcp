import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { ClusterRelayStore } from "../src/supervisor/relay-store.js";
import { ClusterUpstreamMcpStore } from "../src/supervisor/upstream-mcp-store.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { serveDistribution } from "../src/supervisor/distribution.js";
import { TempMediaStore } from "../src/supervisor/temp-media.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; port: number; baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const s of activeServers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Round 18 Slice B: Supervisor hardening", () => {
  describe("Fix 1: Tombstone preservation during local disk reconciliation", () => {
    it("relay-store: preserves tombstone and unlinks stale on-disk file (older or equal updatedAtMs)", async () => {
      const rootDir = await makeTempDir("r18-relay-");
      const storeDir = path.join(rootDir, "data", "relays");
      await fs.mkdir(storeDir, { recursive: true });

      const nowMs = Date.now();
      const tombstoneTs = nowMs - 10_000;
      const staleTs = tombstoneTs - 5_000;
      const equalTs = tombstoneTs;
      const newerTs = tombstoneTs + 5_000;

      await fs.writeFile(
        path.join(storeDir, ".relays-manifest.json"),
        JSON.stringify(
          {
            version: 1,
            nodeName: "node-a",
            updatedAtMs: tombstoneTs,
            entries: {
              "stale-relay": {
                id: "stale-relay",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              },
              "equal-relay": {
                id: "equal-relay",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              },
              "newer-relay": {
                id: "newer-relay",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );

      const makeRelayRecord = (id: string, updatedAtMs: number) =>
        JSON.stringify(
          {
            version: 1,
            id,
            name: id,
            description: "test",
            provider: "webhook",
            enabled: true,
            events: ["session.close"],
            config: { url: "https://example.com/hook", method: "POST" },
            tags: [],
            originNode: "node-a",
            createdAtMs: updatedAtMs - 1000,
            updatedAtMs
          },
          null,
          2
        );

      const stalePath = path.join(storeDir, "stale-relay.json");
      const equalPath = path.join(storeDir, "equal-relay.json");
      const newerPath = path.join(storeDir, "newer-relay.json");

      await fs.writeFile(stalePath, makeRelayRecord("stale-relay", staleTs), "utf8");
      await fs.writeFile(equalPath, makeRelayRecord("equal-relay", equalTs), "utf8");
      await fs.writeFile(newerPath, makeRelayRecord("newer-relay", newerTs), "utf8");

      const store = new ClusterRelayStore({
        rootDir,
        nodeName: "node-a",
        now: () => nowMs
      });
      await store.initialize();

      expect(await exists(stalePath)).toBe(false);
      expect(await exists(equalPath)).toBe(false);
      expect(await exists(newerPath)).toBe(true);

      expect(await store.get("stale-relay")).toBeNull();
      expect(await store.get("equal-relay")).toBeNull();
      expect((await store.get("newer-relay"))?.id).toBe("newer-relay");

      const list = await store.list();
      expect(list.map(r => r.id)).toEqual(["newer-relay"]);
      expect(store.status().totalRelays).toBe(1);
      expect(store.status().enabledRelays).toBe(1);

      const manifest = JSON.parse(
        await fs.readFile(path.join(storeDir, ".relays-manifest.json"), "utf8")
      );
      expect(manifest.entries["stale-relay"]?.deleted).toBe(true);
      expect(manifest.entries["equal-relay"]?.deleted).toBe(true);
      expect(manifest.entries["newer-relay"]?.deleted).toBeUndefined();
    });

    it("upstream-mcp-store: preserves tombstone and unlinks stale on-disk file", async () => {
      const rootDir = await makeTempDir("r18-upstream-");
      const storeDir = path.join(rootDir, "data", "upstream-mcps");
      await fs.mkdir(storeDir, { recursive: true });

      const nowMs = Date.now();
      const tombstoneTs = nowMs - 10_000;

      await fs.writeFile(
        path.join(storeDir, ".upstream-mcps-manifest.json"),
        JSON.stringify(
          {
            version: 1,
            nodeName: "node-a",
            updatedAtMs: tombstoneTs,
            entries: {
              "stale-mcp": {
                id: "stale-mcp",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              },
              "equal-mcp": {
                id: "equal-mcp",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );

      const makeMcpRecord = (id: string, updatedAtMs: number) =>
        JSON.stringify(
          {
            version: 1,
            id,
            name: id,
            description: "test mcp",
            transport: "stdio",
            enabled: true,
            command: "node",
            args: ["-v"],
            tags: [],
            originNode: "node-a",
            createdAtMs: updatedAtMs - 1000,
            updatedAtMs
          },
          null,
          2
        );

      const stalePath = path.join(storeDir, "stale-mcp.json");
      const equalPath = path.join(storeDir, "equal-mcp.json");
      await fs.writeFile(stalePath, makeMcpRecord("stale-mcp", tombstoneTs - 2000), "utf8");
      await fs.writeFile(equalPath, makeMcpRecord("equal-mcp", tombstoneTs), "utf8");

      const store = new ClusterUpstreamMcpStore({
        rootDir,
        nodeName: "node-a",
        now: () => nowMs
      });
      await store.initialize();

      expect(await exists(stalePath)).toBe(false);
      expect(await exists(equalPath)).toBe(false);
      expect(await store.get("stale-mcp")).toBeNull();
      expect(await store.get("equal-mcp")).toBeNull();
      expect(await store.list()).toEqual([]);
      expect(store.status().totalMcps).toBe(0);

      const manifest = JSON.parse(
        await fs.readFile(path.join(storeDir, ".upstream-mcps-manifest.json"), "utf8")
      );
      expect(manifest.entries["stale-mcp"]?.deleted).toBe(true);
      expect(manifest.entries["equal-mcp"]?.deleted).toBe(true);
    });

    it("session-store: preserves tombstone and unlinks stale on-disk file (uncached and cached paths)", async () => {
      const rootDir = await makeTempDir("r18-session-");
      const sessionsDir = path.join(rootDir, "data", "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });

      const nowMs = Date.now();
      const tombstoneTs = nowMs - 10_000;

      await fs.writeFile(
        path.join(sessionsDir, ".sessions-manifest.json"),
        JSON.stringify(
          {
            version: 1,
            nodeName: "node-a",
            updatedAtMs: tombstoneTs,
            entries: {
              "stale-session": {
                sessionId: "stale-session",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              },
              "equal-session": {
                sessionId: "equal-session",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );

      const makeSessionRecord = (sessionId: string, updatedAtMs: number) =>
        JSON.stringify(
          {
            version: 1,
            sessionId,
            title: sessionId,
            status: "active",
            tags: [],
            relatedRepos: [],
            devices: [],
            summary: "summary",
            currentState: "state",
            decisions: [],
            nextSteps: [],
            checkpoints: [],
            totalCheckpointsRecorded: 0,
            createdAtMs: updatedAtMs - 1000,
            updatedAtMs,
            closedAtMs: null,
            originNode: "node-a"
          },
          null,
          2
        );

      const stalePath = path.join(sessionsDir, "stale-session.json");
      const equalPath = path.join(sessionsDir, "equal-session.json");
      await fs.writeFile(stalePath, makeSessionRecord("stale-session", tombstoneTs - 3000), "utf8");
      await fs.writeFile(equalPath, makeSessionRecord("equal-session", tombstoneTs), "utf8");

      const store = new ClusterSessionStore({
        rootDir,
        nodeName: "node-a",
        now: () => nowMs
      });
      await store.initialize();

      expect(await exists(stalePath)).toBe(false);
      expect(await exists(equalPath)).toBe(false);
      expect((await store.getSession({ sessionId: "stale-session" })).found).toBe(false);
      expect((await store.getSession({ sessionId: "equal-session" })).found).toBe(false);
      expect((await store.listSessions({ status: "all" })).sessions).toEqual([]);
      expect(store.status().totalSessions).toBe(0);

      const manifest = await store.getManifest();
      expect(manifest.entries["stale-session"]?.deleted).toBe(true);
      expect(manifest.entries["equal-session"]?.deleted).toBe(true);
    });

    it("memory-store: preserves tombstone and unlinks stale on-disk file (both uncached and cached branches)", async () => {
      const rootDir = await makeTempDir("r18-memory-");
      const memoriesDir = path.join(rootDir, "data", "memories");
      await fs.mkdir(memoriesDir, { recursive: true });

      const nowMs = Date.now();
      const tombstoneTs = nowMs - 10_000;

      await fs.writeFile(
        path.join(memoriesDir, ".memories-manifest.json"),
        JSON.stringify(
          {
            version: 1,
            nodeName: "node-a",
            updatedAtMs: tombstoneTs,
            entries: {
              "stale-mem": {
                memoryId: "stale-mem",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              },
              "equal-mem": {
                memoryId: "equal-mem",
                sha256: "",
                bytes: 0,
                updatedAtMs: tombstoneTs,
                originNode: "node-b",
                deleted: true
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );

      const makeMemoryRecord = (memoryId: string, updatedAtMs: number) =>
        JSON.stringify(
          {
            version: 1,
            memoryId,
            title: memoryId,
            category: "general",
            tags: [],
            content: "stale content",
            createdAtMs: updatedAtMs - 1000,
            updatedAtMs,
            originNode: "node-a"
          },
          null,
          2
        );

      const stalePath = path.join(memoriesDir, "stale-mem.json");
      const equalPath = path.join(memoriesDir, "equal-mem.json");
      await fs.writeFile(stalePath, makeMemoryRecord("stale-mem", tombstoneTs - 3000), "utf8");
      await fs.writeFile(equalPath, makeMemoryRecord("equal-mem", tombstoneTs), "utf8");

      const store = new ClusterMemoryStore({
        rootDir,
        nodeName: "node-a",
        reconcileIntervalMs: 0,
        now: () => nowMs
      });
      await store.initialize();

      expect(await exists(stalePath)).toBe(false);
      expect(await exists(equalPath)).toBe(false);
      expect((await store.getMemory({ memoryId: "stale-mem" })).found).toBe(false);
      expect((await store.getMemory({ memoryId: "equal-mem" })).found).toBe(false);
      expect((await store.searchMemories({})).memories).toEqual([]);
      expect(store.status().totalMemories).toBe(0);

      // Now test the cached-sha branch: save a live memory so it populates recordCache,
      // then inject a newer tombstone into manifest while keeping the file on disk with same mtime/size.
      const saved = await store.saveMemory({
        memoryId: "cached-mem",
        title: "Cached Memory",
        content: "cached content"
      });
      expect(saved.ok).toBe(true);
      const cachedPath = path.join(memoriesDir, "cached-mem.json");
      expect(await exists(cachedPath)).toBe(true);

      const internal = store as unknown as {
        manifest: { entries: Record<string, { memoryId: string; sha256: string; bytes: number; updatedAtMs: number; originNode: string; deleted?: boolean }> };
        recordCache: Map<string, unknown>;
      };
      expect(internal.recordCache.has("cached-mem")).toBe(true);
      internal.manifest.entries["cached-mem"] = {
        memoryId: "cached-mem",
        sha256: "",
        bytes: 0,
        updatedAtMs: saved.updatedAtMs + 5_000,
        originNode: "node-b",
        deleted: true
      };

      // Trigger reconciliation via searchMemories (reconcileIntervalMs: 0)
      const searchAfter = await store.searchMemories({});
      expect(searchAfter.memories).toEqual([]);
      expect(await exists(cachedPath)).toBe(false);
      expect(internal.recordCache.has("cached-mem")).toBe(false);
      expect(internal.manifest.entries["cached-mem"]?.deleted).toBe(true);
    });
  });

  describe("Fix 2: Premature upstream close in peer streaming proxies", () => {
    it("proxyPeerFile (distribution.ts) destroys client response when upstream closes mid-body", async () => {
      const rootDir = await makeTempDir("r18-dist-");
      const upstream = await startServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "application/zip",
          "content-length": "10000"
        });
        res.write(Buffer.from("partial-zip-bytes"));
        setTimeout(() => {
          res.socket?.destroy();
        }, 25);
      });

      const proxy = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        void serveDistribution(req, res, url, rootDir, async () => [upstream.baseUrl]);
      });

      const outcome = await new Promise<{
        statusCode?: number;
        complete?: boolean;
        errored: boolean;
        aborted: boolean;
        bytes: number;
      }>((resolve) => {
        let errored = false;
        let aborted = false;
        let bytes = 0;
        let settled = false;
        const done = (statusCode?: number, complete?: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ statusCode, complete, errored, aborted, bytes });
        };

        const timer = setTimeout(() => done(undefined, false), 3_000);
        const req = http.get(`${proxy.baseUrl}/releases/v1.0.0/nomsod.zip`, res => {
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
          });
          res.on("aborted", () => {
            aborted = true;
          });
          res.on("error", () => {
            errored = true;
            done(res.statusCode, res.complete);
          });
          res.on("close", () => {
            done(res.statusCode, res.complete);
          });
        });
        req.on("error", () => {
          errored = true;
          done(undefined, false);
        });
      });

      expect(outcome.statusCode).toBe(200);
      expect(outcome.complete).toBe(false);
      expect(outcome.aborted || outcome.errored).toBe(true);
      expect(outcome.bytes).toBeLessThan(10_000);
    });

    it("proxyPeerMedia (temp-media.ts) destroys client response when upstream closes mid-body", async () => {
      const token = "AbCdEfGhIjKlMnOpQrStUvWx";
      const upstream = await startServer((_req, res) => {
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": "10000"
        });
        res.write(Buffer.from("partial-png-bytes"));
        setTimeout(() => {
          res.socket?.destroy();
        }, 25);
      });

      const store = new TempMediaStore({
        publicBase: "http://127.0.0.1",
        sweepIntervalMs: 0
      });

      const proxy = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        void store.serveHttp(req, res, url, async () => [upstream.baseUrl]);
      });

      const outcome = await new Promise<{
        statusCode?: number;
        complete?: boolean;
        errored: boolean;
        aborted: boolean;
        bytes: number;
      }>((resolve) => {
        let errored = false;
        let aborted = false;
        let bytes = 0;
        let settled = false;
        const done = (statusCode?: number, complete?: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ statusCode, complete, errored, aborted, bytes });
        };

        const timer = setTimeout(() => done(undefined, false), 3_000);
        const req = http.get(`${proxy.baseUrl}/m/${token}`, res => {
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
          });
          res.on("aborted", () => {
            aborted = true;
          });
          res.on("error", () => {
            errored = true;
            done(res.statusCode, res.complete);
          });
          res.on("close", () => {
            done(res.statusCode, res.complete);
          });
        });
        req.on("error", () => {
          errored = true;
          done(undefined, false);
        });
      });

      store.stop();
      expect(outcome.statusCode).toBe(200);
      expect(outcome.complete).toBe(false);
      expect(outcome.aborted || outcome.errored).toBe(true);
      expect(outcome.bytes).toBeLessThan(10_000);
    });
  });
});

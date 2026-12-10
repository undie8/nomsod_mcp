import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { ClusterUpstreamMcpStore } from "../src/supervisor/upstream-mcp-store.js";
import { ClusterSecretsStore } from "../src/supervisor/cluster-secrets-store.js";
import { RuntimeManager } from "../src/supervisor/runtime-manager.js";
import type { ReleaseManager, RuntimeRelease } from "../src/supervisor/release-manager.js";
import { signPeerResponse, verifyPeerAuthRequest } from "../src/supervisor/cluster-sync-utils.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<void>
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    try {
      await handler(req, res, url);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(String(err));
      }
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  activeServers.push(server);
  const port = (server.address() as { port: number }).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const srv of activeServers.splice(0)) {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 14 Slice B: Supervisor & Cluster Sync hardening", () => {
  describe("Fix #1: reconcileLocalDiskLocked manifest rebuild timestamp seeding", () => {
    it("ClusterSessionStore seeds updatedAtMs & originNode from parsed record on manifest rebuild, and only bumps on local change", async () => {
      const dir = await makeTempDir("nomsod-r14-sess-rebuild-");
      const sessionsDir = path.join(dir, "data", "sessions");
      const oldTs = 1_700_000_000_000;
      const rebuildNow = 1_700_050_000_000;

      const writer = new ClusterSessionStore({
        rootDir: dir,
        nodeName: "peer-origin",
        now: () => oldTs
      });
      await writer.initialize();
      await writer.saveSessionCheckpoint({
        sessionId: "rebuilt-session",
        title: "Old Session",
        checkpointNote: "Initial milestone"
      });

      // Delete manifest to simulate manifest rebuild on another node later
      await fs.unlink(path.join(sessionsDir, ".sessions-manifest.json"));

      let clock = rebuildNow;
      const rebuilder = new ClusterSessionStore({
        rootDir: dir,
        nodeName: "node-rebuilder",
        now: () => clock
      });
      await rebuilder.initialize();
      const manifest = await rebuilder.getManifest();
      expect(manifest.entries["rebuilt-session"].updatedAtMs).toBe(oldTs);
      expect(manifest.entries["rebuilt-session"].originNode).toBe("peer-origin");

      // Now modify the tracked file locally on disk -> should bump updatedAtMs to clock & originNode to node-rebuilder
      clock = rebuildNow + 10_000;
      const filePath = path.join(sessionsDir, "rebuilt-session.json");
      const raw = JSON.parse(await fs.readFile(filePath, "utf8"));
      raw.title = "Locally Edited";
      await fs.writeFile(filePath, JSON.stringify(raw, null, 2) + "\n", "utf8");

      const afterEdit = await rebuilder.getManifest();
      expect(afterEdit.entries["rebuilt-session"].updatedAtMs).toBe(clock);
      expect(afterEdit.entries["rebuilt-session"].originNode).toBe("node-rebuilder");
    });

    it("ClusterProfileStore seeds updatedAtMs from clamped mtime on manifest rebuild instead of forcing nowMs", async () => {
      const dir = await makeTempDir("nomsod-r14-prof-rebuild-");
      const profileDir = path.join(dir, "data", "profile");
      await fs.mkdir(profileDir, { recursive: true });
      const agentsPath = path.join(profileDir, "AGENTS.md");
      await fs.writeFile(agentsPath, "# Global Policy\n", "utf8");

      const oldMtimeSec = Math.floor(1_700_000_000_000 / 1000);
      await fs.utimes(agentsPath, oldMtimeSec, oldMtimeSec);

      let clock = 1_700_100_000_000;
      const store = new ClusterProfileStore({
        rootDir: dir,
        nodeName: "node-a",
        now: () => clock
      });
      await store.initialize();
      const manifest = await store.getManifest();
      expect(manifest.entries["AGENTS.md"].updatedAtMs).toBeLessThan(clock);
      expect(Math.abs(manifest.entries["AGENTS.md"].updatedAtMs - oldMtimeSec * 1000)).toBeLessThanOrEqual(2_000);

      // Modify tracked file locally -> updatedAtMs bumps to clock
      clock += 5_000;
      await fs.writeFile(agentsPath, "# Global Policy v2\n", "utf8");
      const afterEdit = await store.getManifest();
      expect(afterEdit.entries["AGENTS.md"].updatedAtMs).toBe(clock);
    });

    it("ClusterUpstreamMcpStore seeds updatedAtMs & originNode from parsed record on manifest rebuild", async () => {
      const dir = await makeTempDir("nomsod-r14-mcp-rebuild-");
      const storeDir = path.join(dir, "data", "upstream-mcps");
      const oldTs = 1_700_000_000_000;
      const rebuildNow = 1_700_080_000_000;

      const writer = new ClusterUpstreamMcpStore({
        rootDir: dir,
        nodeName: "mac",
        now: () => oldTs
      });
      await writer.initialize();
      await writer.save({
        id: "demo-mcp",
        name: "Demo MCP",
        transport: "stdio",
        command: "node",
        args: ["server.js"]
      });

      await fs.unlink(path.join(storeDir, ".upstream-mcps-manifest.json"));

      const rebuilder = new ClusterUpstreamMcpStore({
        rootDir: dir,
        nodeName: "undie",
        now: () => rebuildNow
      });
      await rebuilder.initialize();
      const rawManifest = JSON.parse(
        await fs.readFile(path.join(storeDir, ".upstream-mcps-manifest.json"), "utf8")
      );
      expect(rawManifest.entries["demo-mcp"].updatedAtMs).toBe(oldTs);
      expect(rawManifest.entries["demo-mcp"].originNode).toBe("mac");
    });
  });

  describe("Fix #2: RuntimeManager concurrency races", () => {
    it("aborts reload/rollback when shuttingDown and kills in-flight candidate process on shutdown()", async () => {
      const dir = await makeTempDir("nomsod-r14-rt-");
      const dummyScript = path.join(dir, "sleeper.mjs");
      await fs.writeFile(dummyScript, "setInterval(() => {}, 60_000);\n", "utf8");

      const release: RuntimeRelease = {
        id: "rel-test-1",
        dir,
        main: dummyScript,
        createdAt: new Date().toISOString()
      };

      const fakeReleaseManager = {
        initialize: async () => {},
        getLastGood: async () => release,
        getPreviousGood: async () => release,
        runTypecheck: async () => ({ ok: true, stdout: "", stderr: "" }),
        createSnapshot: async () => release,
        markLastGood: async () => {}
      } as unknown as ReleaseManager;

      const mgr = new RuntimeManager(dir, 39991, "test-key", [39992, 39993], fakeReleaseManager, 5_000);

      // Start reload (candidate will never become healthy, stays in waitHealthy)
      const reloadPromise = mgr.reload();
      // Give reload a moment to spawn the candidate
      await new Promise(r => setTimeout(r, 200));

      // Trigger shutdown while candidate is in-flight
      await mgr.shutdown();
      const reloadResult = await reloadPromise;
      expect(reloadResult.ok).toBe(false);
      expect(reloadResult.switched).toBe(false);
      expect(reloadResult.stage).toBe("shutting-down");

      // Subsequent reload/rollback calls after shutdown must immediately return shutting-down
      const afterReload = await mgr.reload();
      expect(afterReload.stage).toBe("shutting-down");
      const afterRollback = await mgr.rollback();
      expect(afterRollback.stage).toBe("shutting-down");
    });
  });

  describe("Fix #3: ClusterSecretsStore & ClusterUpstreamMcpStore tombstones and manifest validation", () => {
    it("ClusterSecretsStore.delete() does not create ghost tombstones, prunes expired tombstones, and rejects stale remote tombstones", async () => {
      const dir = await makeTempDir("nomsod-r14-sec-");
      const clusterId = "r14-sec-cluster";
      const clusterKey = "r14-secret-cluster-key-0123456789abcdef";
      let clock = 1_700_000_000_000;
      const THIRTY_ONE_DAYS_MS = 31 * 24 * 60 * 60 * 1000;

      // Fake peer serving an expired remote tombstone (>30 days old)
      const { baseUrl } = await startHttpServer(async (req, res, url) => {
        const auth = verifyPeerAuthRequest(req, url.pathname + url.search, clusterId, clusterKey);
        if (!auth.ok) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (url.pathname === "/internal/cluster-secrets/manifest") {
          const body = JSON.stringify({
            version: 1,
            updatedAtMs: clock - THIRTY_ONE_DAYS_MS,
            entries: {
              STALE_REMOTE_KEY: {
                key: "STALE_REMOTE_KEY",
                sha256: "",
                bytes: 0,
                updatedAtMs: clock - THIRTY_ONE_DAYS_MS,
                originNode: "old-peer",
                deleted: true
              }
            }
          });
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
          res.end(body);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const store = new ClusterSecretsStore({
        rootDir: dir,
        nodeName: "undie",
        clusterId,
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => clock
      });
      await store.initialize();

      // Deleting a never-existed key returns deleted: false and creates NO ghost tombstone
      const delMissing = await store.delete("NEVER_EXISTED_KEY");
      expect(delMissing.deleted).toBe(false);

      // Create and delete a real key -> creates tombstone
      await store.set("REAL_KEY", "secret-val");
      const delReal = await store.delete("REAL_KEY");
      expect(delReal.deleted).toBe(true);

      const manifestPath = path.join(dir, "data", "cluster-secrets", ".cluster-secrets-manifest.json");
      let rawManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      expect(rawManifest.entries.NEVER_EXISTED_KEY).toBeUndefined();
      expect(rawManifest.entries.REAL_KEY?.deleted).toBe(true);

      // Advance clock past 30-day retention and sync -> prunes REAL_KEY tombstone AND rejects STALE_REMOTE_KEY
      clock += THIRTY_ONE_DAYS_MS;
      const syncRes = await store.syncWithPeers();
      expect(syncRes.peersReached).toBe(1);
      expect(syncRes.applied).toBe(0);

      rawManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      expect(rawManifest.entries.REAL_KEY).toBeUndefined();
      expect(rawManifest.entries.STALE_REMOTE_KEY).toBeUndefined();
    });

    it("ClusterUpstreamMcpStore prunes expired tombstones, rejects stale remote tombstones, and strips untrusted remote manifest fields", async () => {
      const dir = await makeTempDir("nomsod-r14-mcp-sync-");
      const clusterId = "r14-mcp-cluster";
      const clusterKey = "r14-mcp-cluster-key-0123456789abcdef";
      let clock = 1_700_000_000_000;
      const THIRTY_ONE_DAYS_MS = 31 * 24 * 60 * 60 * 1000;

      const remoteRec = {
        version: 1,
        id: "remote-mcp",
        name: "Remote MCP",
        description: "desc",
        transport: "stdio",
        enabled: true,
        command: "node",
        args: ["index.js"],
        tags: [],
        originNode: "peer-node",
        createdAtMs: clock,
        updatedAtMs: clock + 500
      };
      const remoteContent = JSON.stringify(remoteRec, null, 2) + "\n";
      const { createHash } = await import("node:crypto");
      const remoteSha = createHash("sha256").update(remoteContent, "utf8").digest("hex");

      const { baseUrl } = await startHttpServer(async (req, res, url) => {
        const auth = verifyPeerAuthRequest(req, url.pathname + url.search, clusterId, clusterKey);
        if (!auth.ok) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (url.pathname === "/internal/upstream-mcps/manifest") {
          const body = JSON.stringify({
            version: 1,
            nodeName: "peer-node",
            updatedAtMs: clock + 500,
            entries: {
              "remote-mcp": {
                id: "remote-mcp",
                sha256: remoteSha,
                bytes: Buffer.byteLength(remoteContent, "utf8"),
                updatedAtMs: clock + 500,
                originNode: "peer-node",
                extraUntrustedField: "should-not-persist"
              },
              "stale-deleted-mcp": {
                id: "stale-deleted-mcp",
                sha256: "",
                bytes: 0,
                updatedAtMs: clock - THIRTY_ONE_DAYS_MS,
                originNode: "peer-node",
                deleted: true,
                extraUntrustedField: "nope"
              }
            }
          });
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
          res.end(body);
          return;
        }
        if (url.pathname === "/internal/upstream-mcps/file") {
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, remoteContent);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
          res.end(remoteContent);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const store = new ClusterUpstreamMcpStore({
        rootDir: dir,
        nodeName: "undie",
        clusterId,
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => clock
      });
      await store.initialize();

      // Create & delete a local MCP to generate a tombstone, then advance time past retention
      await store.save({
        id: "old-local-mcp",
        name: "Old",
        transport: "stdio",
        command: "node"
      });
      await store.delete("old-local-mcp");

      clock += THIRTY_ONE_DAYS_MS;
      // Update remote timestamps relative to new clock for sync
      remoteRec.updatedAtMs = clock;
      const syncRes = await store.syncWithPeers();
      expect(syncRes.peersReached).toBe(1);
      expect(syncRes.applied).toBe(1); // Only remote-mcp, NOT stale-deleted-mcp

      const manifestPath = path.join(dir, "data", "upstream-mcps", ".upstream-mcps-manifest.json");
      const rawManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      expect(rawManifest.entries["old-local-mcp"]).toBeUndefined();
      expect(rawManifest.entries["stale-deleted-mcp"]).toBeUndefined();
      expect(rawManifest.entries["remote-mcp"]).toBeDefined();
      expect(rawManifest.entries["remote-mcp"].extraUntrustedField).toBeUndefined();
      expect(Object.keys(rawManifest.entries["remote-mcp"]).sort()).toEqual([
        "bytes",
        "id",
        "originNode",
        "sha256",
        "updatedAtMs"
      ]);
    });
  });

  describe("Fix #4: ClusterSessionStore does not resurrect deleted tags on non-divergent updates", () => {
    it("adopts remote tag removal verbatim when checkpoints did not diverge", async () => {
      const dirA = await makeTempDir("nomsod-r14-tagA-");
      const dirB = await makeTempDir("nomsod-r14-tagB-");
      const clusterId = "r14-tag-cluster";
      const clusterKey = "r14-tag-cluster-key-0123456789abcdef";

      let clock = 1_700_000_000_000;
      const storeB = new ClusterSessionStore({
        rootDir: dirB,
        nodeName: "node-b",
        clusterId,
        clusterKey,
        now: () => clock
      });
      await storeB.initialize();

      const { baseUrl: baseB } = await startHttpServer(async (req, res, url) => {
        if (!(await storeB.servePeerHttp(req, res, url))) {
          res.writeHead(404);
          res.end();
        }
      });

      const storeA = new ClusterSessionStore({
        rootDir: dirA,
        nodeName: "node-a",
        clusterId,
        clusterKey,
        resolvePeers: async () => [baseB],
        now: () => clock
      });
      await storeA.initialize();

      // Step 1: B creates session with two tags, A syncs it
      await storeB.saveSessionCheckpoint({
        sessionId: "tag-sync-session",
        title: "Tag Sync",
        tags: ["keep", "remove-me"],
        checkpointNote: "Initial"
      });
      await storeA.syncWithPeers();
      let gotA = await storeA.getSession({ sessionId: "tag-sync-session", mode: "full" });
      expect(gotA.session?.tags).toEqual(["keep", "remove-me"]);

      // Step 2: B removes "remove-me" tag (no divergent checkpoint on A)
      clock += 5_000;
      await storeB.saveSessionCheckpoint({
        sessionId: "tag-sync-session",
        tags: ["keep"],
        checkpointNote: "Removed obsolete tag"
      });

      // Step 3: A syncs from B -> "remove-me" must NOT resurrect
      const syncRes = await storeA.syncWithPeers();
      expect(syncRes.applied).toBe(1);
      gotA = await storeA.getSession({ sessionId: "tag-sync-session", mode: "full" });
      expect(gotA.session?.tags).toEqual(["keep"]);
      expect(gotA.session?.originNode).toBe("node-b");
    });
  });

  describe("Fix #5: ClusterProfileStore avoids O(N^2) disk scans during multi-file peer sync", () => {
    it("throttles reconcileLocalDisk on GET /internal/profile/file after manifest fetch", async () => {
      const dirSrc = await makeTempDir("nomsod-r14-prof-src-");
      const dirDst = await makeTempDir("nomsod-r14-prof-dst-");
      const clusterId = "r14-prof-cluster";
      const clusterKey = "r14-prof-cluster-key-0123456789abcdef";

      const clock = 1_700_000_000_000;
      const src = new ClusterProfileStore({
        rootDir: dirSrc,
        nodeName: "src-node",
        clusterId,
        clusterKey,
        reconcileIntervalMs: 5_000,
        now: () => clock
      });
      await src.initialize();

      // Create 8 skills so multi-file sync issues 8 GET /internal/profile/file requests
      for (let i = 1; i <= 8; i++) {
        await src.saveGlobalSkill({
          name: `skill-${i}`,
          content: `---\nname: skill-${i}\ndescription: Skill ${i}\n---\nBody ${i}\n`
        });
      }

      const { baseUrl } = await startHttpServer(async (req, res, url) => {
        if (!(await src.servePeerHttp(req, res, url))) {
          res.writeHead(404);
          res.end();
        }
      });

      const dst = new ClusterProfileStore({
        rootDir: dirDst,
        nodeName: "dst-node",
        clusterId,
        clusterKey,
        resolvePeers: async () => [baseUrl],
        now: () => clock
      });
      await dst.initialize();

      const readdirSpy = vi.spyOn(fs, "readdir");
      const syncRes = await dst.syncWithPeers();
      expect(syncRes.applied).toBe(8);

      // Count readdir calls targeting dirSrc's profileDir:
      // Only the single manifest scan (skills root + 8 skill subdirs = 9) should happen,
      // NOT 9 * (1 + 8) = 81 calls!
      const srcReaddirCalls = readdirSpy.mock.calls.filter(call =>
        String(call[0]).startsWith(src.profileDir)
      );
      expect(srcReaddirCalls.length).toBeLessThanOrEqual(12);
    });
  });

  describe("Fix #6: ClusterUpstreamMcpStore.setEnabled TOCTOU race", () => {
    it("serializes setEnabled with delete inside a single mutex critical section", async () => {
      const dir = await makeTempDir("nomsod-r14-mcp-toctou-");
      let clock = 1_700_000_000_000;
      const store = new ClusterUpstreamMcpStore({
        rootDir: dir,
        nodeName: "undie",
        now: () => clock
      });
      await store.initialize();

      await store.save({
        id: "race-mcp",
        name: "Race MCP",
        transport: "stdio",
        command: "node",
        enabled: true
      });

      // Normal toggle works atomically
      clock += 1000;
      const disabled = await store.setEnabled("race-mcp", false);
      expect(disabled.record.enabled).toBe(false);
      expect((await store.get("race-mcp"))?.enabled).toBe(false);

      // Concurrent delete + setEnabled: delete runs first in mutex, setEnabled sees it deleted and throws
      clock += 1000;
      const [delResult, toggleResult] = await Promise.allSettled([
        store.delete("race-mcp"),
        store.setEnabled("race-mcp", true)
      ]);
      expect(delResult.status).toBe("fulfilled");
      if (delResult.status === "fulfilled") {
        expect(delResult.value.deleted).toBe(true);
      }
      expect(toggleResult.status).toBe("rejected");
      if (toggleResult.status === "rejected") {
        expect(String(toggleResult.reason)).toMatch(/not found/i);
      }
      // Record must remain deleted (not resurrected)
      expect(await store.get("race-mcp")).toBeNull();
    });
  });
});

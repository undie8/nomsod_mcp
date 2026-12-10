import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertSafeHttpUpstreamUrl,
  isBlockedLocalUpstreamPath,
  resolveUpstreamFileBase64Fields
} from "../src/supervisor/upstream-mcp-store.js";
import {
  ClusterRelayStore,
  assertSafeRelayUrl,
  assertSafeRelayUrlResolved,
  getBlockedNomsodPorts
} from "../src/supervisor/relay-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { RuntimeManager } from "../src/supervisor/runtime-manager.js";
import { ReleaseManager } from "../src/supervisor/release-manager.js";
import {
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";

const CLUSTER_ID = "round16-test-cluster";
const CLUSTER_KEY = "round16-super-secret-cluster-key-2026";

describe("Round 16 Slice B: Supervisor & Cluster Store Security/Reliability Fixes", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>
  ): Promise<{ port: number; url: string; server: http.Server }> {
    const server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    return { port: addr.port, url: `http://127.0.0.1:${addr.port}`, server };
  }

  async function createSymlinkOrJunction(
    targetFile: string,
    targetDir: string,
    linkPath: string
  ): Promise<void> {
    try {
      await fs.symlink(targetFile, linkPath, "file");
    } catch (err: any) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        await fs.symlink(targetDir, linkPath, "junction");
        return;
      }
      throw err;
    }
  }

  describe("Fix 1 [P1]: upstream-mcp-store blocks Windows NTFS ADS & trailing dots/spaces", () => {
    it("rejects NTFS ADS (::$DATA and :stream) and trailing dots/spaces in resolveUpstreamFileBase64Fields", async () => {
      const dir = await makeTempDir("nomsod-r16-ads-");
      const safeFile = path.join(dir, "hello.txt");
      await fs.writeFile(safeFile, "hello-world", "utf8");

      // Normal file still works
      const okRes = await resolveUpstreamFileBase64Fields({
        fields: [{ field: "data", path: safeFile }]
      });
      expect(okRes.data).toBe(Buffer.from("hello-world").toString("base64"));

      const badPaths = [
        `${safeFile}::$DATA`,
        `${safeFile}:hiddenStream`,
        path.join(dir, ".env::$DATA"),
        path.join(dir, ".env."),
        path.join(dir, ".env "),
        `${safeFile}.`,
        `${safeFile} `,
        path.join(dir, "sub ", "hello.txt"),
        path.join(dir, "sub.", "hello.txt")
      ];

      for (const bad of badPaths) {
        await expect(
          resolveUpstreamFileBase64Fields({
            fields: [{ field: "data", path: bad }]
          })
        ).rejects.toThrow(/NTFS|not allowed/i);
      }
    });

    it("isBlockedLocalUpstreamPath blocks ADS and trailing dot/space bypasses as defense in depth", async () => {
      const dir = await makeTempDir("nomsod-r16-block-");
      expect(isBlockedLocalUpstreamPath(path.join(dir, "normal.txt"))).toBe(false);
      expect(isBlockedLocalUpstreamPath(path.join(dir, ".env"))).toBe(true);
      expect(isBlockedLocalUpstreamPath(path.join(dir, ".env::$DATA"))).toBe(true);
      expect(isBlockedLocalUpstreamPath(path.join(dir, ".env."))).toBe(true);
      expect(isBlockedLocalUpstreamPath(path.join(dir, ".env "))).toBe(true);
      expect(isBlockedLocalUpstreamPath(path.join(dir, "control.key:stream"))).toBe(true);
      expect(isBlockedLocalUpstreamPath(path.join(dir, "normal.txt."))).toBe(true);
      expect(isBlockedLocalUpstreamPath(path.join(dir, "normal.txt "))).toBe(true);
    });
  });

  describe("Fix 2 [P1]: relay-store pins resolved DNS IP in deliverToRecord", () => {
    it("assertSafeRelayUrlResolved returns validated { address, family }", async () => {
      const prevLoopback = process.env.NOMSOD_RELAY_ALLOW_LOOPBACK;
      try {
        process.env.NOMSOD_RELAY_ALLOW_LOOPBACK = "true";
        const pinned = await assertSafeRelayUrlResolved(
          "http://relay-pin.example.test:8080/hook",
          "webhook",
          async () => [{ address: "192.168.10.25", family: 4 }]
        );
        expect(pinned).toEqual({ address: "192.168.10.25", family: 4 });

        // Literal IP returns undefined
        const literal = await assertSafeRelayUrlResolved(
          "http://192.168.10.25:8080/hook",
          "webhook"
        );
        expect(literal).toBeUndefined();
      } finally {
        if (prevLoopback === undefined) delete process.env.NOMSOD_RELAY_ALLOW_LOOPBACK;
        else process.env.NOMSOD_RELAY_ALLOW_LOOPBACK = prevLoopback;
      }
    });

    it("routes default HTTP delivery through pinned IP, blocks 3xx redirects, and caps 64 KiB responses", async () => {
      const dir = await makeTempDir("nomsod-r16-relay-pin-");
      const prevLoopback = process.env.NOMSOD_RELAY_ALLOW_LOOPBACK;
      let receivedHostHeader = "";
      let receivedBody = "";
      let mode: "ok" | "redirect" | "large-error" = "ok";

      const server = await startServer(async (req, res) => {
        receivedHostHeader = String(req.headers.host || "");
        const chunks: Buffer[] = [];
        for await (const c of req) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        receivedBody = Buffer.concat(chunks).toString("utf8");

        if (mode === "redirect") {
          res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
          res.end("redirecting");
          return;
        }
        if (mode === "large-error") {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("X".repeat(128 * 1024));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });

      let lookupCalls = 0;
      try {
        process.env.NOMSOD_RELAY_ALLOW_LOOPBACK = "true";
        const store = new ClusterRelayStore({
          rootDir: dir,
          nodeName: "UNDIE",
          lookupHost: async (hostname: string) => {
            lookupCalls += 1;
            if (hostname === "pinned-hook.invalid") {
              return [{ address: "127.0.0.1", family: 4 }];
            }
            throw new Error(`Unexpected host: ${hostname}`);
          }
        });
        await store.initialize();
        const saved = await store.save({
          id: "pinned-webhook",
          name: "Pinned Webhook",
          provider: "webhook",
          config: { url: `http://pinned-hook.invalid:${server.port}/notify`, method: "POST" }
        });

        // 1. Successful pinned delivery (non-existent TLD works only because pinned IP 127.0.0.1 is used)
        lookupCalls = 0;
        const okRes = await store.deliverToRecord(saved.record, {
          event: "manual",
          title: "Pin Test",
          text: "Hello pinned"
        });
        expect(okRes.ok).toBe(true);
        expect(okRes.statusCode).toBe(200);
        expect(lookupCalls).toBe(1);
        expect(receivedHostHeader).toContain("pinned-hook.invalid");
        expect(JSON.parse(receivedBody).title).toBe("Pin Test");

        // 2. Redirect (302) is blocked
        mode = "redirect";
        const redirRes = await store.deliverToRecord(saved.record, {
          event: "manual",
          title: "Redirect Test"
        });
        expect(redirRes.ok).toBe(false);
        expect(redirRes.error).toMatch(/redirect/i);

        // 3. Oversized error response (> 64 KiB) is bounded cleanly without OOM/crash
        mode = "large-error";
        const largeRes = await store.deliverToRecord(saved.record, {
          event: "manual",
          title: "Large Error Test"
        });
        expect(largeRes.ok).toBe(false);
        expect(largeRes.error).toMatch(/Webhook HTTP 500:/);
        expect((largeRes.error || "").length).toBeLessThan(300);
      } finally {
        if (prevLoopback === undefined) delete process.env.NOMSOD_RELAY_ALLOW_LOOPBACK;
        else process.env.NOMSOD_RELAY_ALLOW_LOOPBACK = prevLoopback;
      }
    });

    it("keeps injected fetchImpl working for unit test mocks", async () => {
      const dir = await makeTempDir("nomsod-r16-relay-mock-");
      const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const store = new ClusterRelayStore({
        rootDir: dir,
        nodeName: "UNDIE",
        fetchImpl: mockFetch as unknown as typeof fetch
      });
      await store.initialize();
      const saved = await store.save({
        id: "mock-webhook",
        name: "Mock Webhook",
        provider: "webhook",
        config: { url: "https://hooks.example.com/test", method: "POST" }
      });

      const res = await store.deliverToRecord(saved.record, {
        event: "manual",
        title: "Mock Test"
      });
      expect(res.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("Fix 3 [P1]: memory-store per-entry try/catch & finally manifest save in pullFromPeer", () => {
    it("continues syncing valid memories when one item returns invalid UTF-8 in single-item fallback", async () => {
      const dir = await makeTempDir("nomsod-r16-mem-utf8-");
      const nowMs = 1_796_900_000_000;
      const warnings: string[] = [];

      const goodRec = {
        version: 1,
        memoryId: "good-mem-after-bad",
        title: "Good Memory",
        category: "general",
        tags: ["ok"],
        content: "Valid UTF-8 memory content",
        createdAtMs: nowMs - 1000,
        updatedAtMs: nowMs - 1000,
        originNode: "PEER"
      };
      const goodRaw = JSON.stringify(goodRec, null, 2);
      const goodSha = sha256Utf8(goodRaw);
      const badBytes = Buffer.from([0xff, 0xfe, 0xfd, 0x80]); // Invalid UTF-8
      const fakeSha = "a".repeat(64);

      const peer = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const auth = verifyPeerAuthRequest(req, url.pathname + url.search, CLUSTER_ID, CLUSTER_KEY);
        if (!auth.ok) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (url.pathname === "/peer/memories/manifest") {
          const body = JSON.stringify({
            version: 1,
            nodeName: "PEER",
            updatedAtMs: nowMs,
            entries: {
              "bad-utf8-mem": {
                memoryId: "bad-utf8-mem",
                sha256: fakeSha,
                bytes: badBytes.length,
                updatedAtMs: nowMs - 2000,
                originNode: "PEER"
              },
              "good-mem-after-bad": {
                memoryId: "good-mem-after-bad",
                sha256: goodSha,
                bytes: Buffer.byteLength(goodRaw, "utf8"),
                updatedAtMs: nowMs - 1000,
                originNode: "PEER"
              }
            }
          });
          const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, body);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-res-sig": sig });
          res.end(body);
          return;
        }
        // Force single-item fallback (remainingForSingle)
        if (url.pathname === "/peer/memories/batch") {
          res.writeHead(404);
          res.end();
          return;
        }
        if (url.pathname === "/peer/memories/item") {
          const id = url.searchParams.get("id");
          if (id === "bad-utf8-mem") {
            const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, badBytes);
            res.writeHead(200, { "content-type": "application/octet-stream", "x-nomsod-res-sig": sig });
            res.end(badBytes);
            return;
          }
          if (id === "good-mem-after-bad") {
            const bodyBuf = Buffer.from(goodRaw, "utf8");
            const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, bodyBuf);
            res.writeHead(200, { "content-type": "application/json", "x-nomsod-res-sig": sig });
            res.end(bodyBuf);
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });

      const store = new ClusterMemoryStore({
        rootDir: dir,
        nodeName: "UNDIE",
        clusterId: CLUSTER_ID,
        clusterKey: CLUSTER_KEY,
        now: () => nowMs,
        resolvePeers: async () => [peer.url],
        log: (level, msg) => {
          if (level === "warn") warnings.push(msg);
        }
      });
      await store.initialize();

      const res = await store.syncWithPeers();
      expect(res.peersReached).toBe(1);
      expect(res.applied).toBe(1);
      expect((await store.getMemory({ memoryId: "good-mem-after-bad" })).found).toBe(true);
      expect((await store.getMemory({ memoryId: "bad-utf8-mem" })).found).toBe(false);
      expect(warnings.some(w => w.includes("bad-utf8-mem"))).toBe(true);
    });

    it("continues applying remaining entries and persists manifest when one target path is a symlink", async () => {
      const dir = await makeTempDir("nomsod-r16-mem-commit-");
      const outsideDir = await makeTempDir("nomsod-r16-outside-");
      const outsideFile = path.join(outsideDir, "outside.json");
      await fs.writeFile(outsideFile, "{}", "utf8");

      const nowMs = 1_796_900_000_000;
      const warnings: string[] = [];

      const store = new ClusterMemoryStore({
        rootDir: dir,
        nodeName: "UNDIE",
        clusterId: CLUSTER_ID,
        clusterKey: CLUSTER_KEY,
        now: () => nowMs,
        log: (level, msg) => {
          if (level === "warn") warnings.push(msg);
        }
      });
      await store.initialize();

      // Plant a symlink at blocked-mem.json inside memoriesDir
      const blockedLink = path.join(store.memoriesDir, "blocked-mem.json");
      await createSymlinkOrJunction(outsideFile, outsideDir, blockedLink);

      const blockedRec = {
        version: 1,
        memoryId: "blocked-mem",
        title: "Blocked",
        category: "general",
        tags: [],
        content: "Should be skipped due to symlink",
        createdAtMs: nowMs - 2000,
        updatedAtMs: nowMs - 2000,
        originNode: "PEER"
      };
      const okRec = {
        version: 1,
        memoryId: "ok-mem",
        title: "OK Memory",
        category: "general",
        tags: [],
        content: "Should still be saved and manifested",
        createdAtMs: nowMs - 1000,
        updatedAtMs: nowMs - 1000,
        originNode: "PEER"
      };
      const blockedRaw = JSON.stringify(blockedRec, null, 2);
      const okRaw = JSON.stringify(okRec, null, 2);

      const peer = await startServer((req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const auth = verifyPeerAuthRequest(req, url.pathname + url.search, CLUSTER_ID, CLUSTER_KEY);
        if (!auth.ok) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (url.pathname === "/peer/memories/manifest") {
          const body = JSON.stringify({
            version: 1,
            nodeName: "PEER",
            updatedAtMs: nowMs,
            entries: {
              "blocked-mem": {
                memoryId: "blocked-mem",
                sha256: sha256Utf8(blockedRaw),
                bytes: Buffer.byteLength(blockedRaw, "utf8"),
                updatedAtMs: nowMs - 2000,
                originNode: "PEER"
              },
              "ok-mem": {
                memoryId: "ok-mem",
                sha256: sha256Utf8(okRaw),
                bytes: Buffer.byteLength(okRaw, "utf8"),
                updatedAtMs: nowMs - 1000,
                originNode: "PEER"
              }
            }
          });
          const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, body);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-res-sig": sig });
          res.end(body);
          return;
        }
        if (url.pathname === "/peer/memories/batch") {
          const body = JSON.stringify({
            items: {
              "blocked-mem": blockedRaw,
              "ok-mem": okRaw
            }
          });
          const sig = signPeerResponse(CLUSTER_ID, CLUSTER_KEY, auth.reqNonce, 200, body);
          res.writeHead(200, { "content-type": "application/json", "x-nomsod-res-sig": sig });
          res.end(body);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const storeWithPeer = new ClusterMemoryStore({
        rootDir: dir,
        nodeName: "UNDIE",
        clusterId: CLUSTER_ID,
        clusterKey: CLUSTER_KEY,
        now: () => nowMs,
        resolvePeers: async () => [peer.url],
        log: (level, msg) => {
          if (level === "warn") warnings.push(msg);
        }
      });
      await storeWithPeer.initialize();

      const res = await storeWithPeer.syncWithPeers();
      expect(res.peersReached).toBe(1);
      expect(res.applied).toBe(1);
      expect((await storeWithPeer.getMemory({ memoryId: "ok-mem" })).found).toBe(true);
      expect(warnings.some(w => w.includes("blocked-mem"))).toBe(true);

      const manifestRaw = await fs.readFile(path.join(storeWithPeer.memoriesDir, ".memories-manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw);
      expect(manifest.entries["ok-mem"]?.sha256).toBe(sha256Utf8(okRaw));
      expect(manifest.entries["blocked-mem"]).toBeUndefined();
    });
  });

  describe("Fix 4 [P2]: SSRF host/port parity across upstream-mcp-store and relay-store", () => {
    it("upstream-mcp-store strips trailing FQDN dots and blocks metadata.* and *.localhost on blocked ports", () => {
      expect(() => assertSafeHttpUpstreamUrl("http://metadata.google.internal./computeMetadata")).toThrow(/blocked internal\/metadata/i);
      expect(() => assertSafeHttpUpstreamUrl("http://metadata.aws.internal/latest")).toThrow(/blocked internal\/metadata/i);
      expect(() => assertSafeHttpUpstreamUrl("http://metadata.azure.com./instance")).toThrow(/blocked internal\/metadata/i);
      expect(() => assertSafeHttpUpstreamUrl("http://localhost.:3221/internal")).toThrow(/internal Nomsod loopback port/i);
      expect(() => assertSafeHttpUpstreamUrl("http://sub.localhost:3221/internal")).toThrow(/internal Nomsod loopback port/i);
      expect(() => assertSafeHttpUpstreamUrl("http://sub.localhost.:3221/internal")).toThrow(/internal Nomsod loopback port/i);

      // RFC1918 LAN IPs and non-blocked ports remain allowed
      expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.50:8080/mcp")).not.toThrow();
      expect(() => assertSafeHttpUpstreamUrl("http://sub.localhost:8080/mcp")).not.toThrow();
    });

    it("relay-store getBlockedNomsodPorts() includes derived NOMSOD_GATEWAY_PORT +1/+2/+3/+5", () => {
      const prevGatewayPort = process.env.NOMSOD_GATEWAY_PORT;
      try {
        process.env.NOMSOD_GATEWAY_PORT = "4300";
        const ports = getBlockedNomsodPorts();
        expect(ports.has(4300)).toBe(true);
        expect(ports.has(4301)).toBe(true);
        expect(ports.has(4302)).toBe(true);
        expect(ports.has(4303)).toBe(true);
        expect(ports.has(4305)).toBe(true);
        expect(ports.has(4304)).toBe(false);

        expect(() => assertSafeRelayUrl("http://192.168.1.50:4305/hook", "webhook")).toThrow(/internal Nomsod port/i);
        expect(() => assertSafeRelayUrl("http://192.168.1.50:4304/hook", "webhook")).not.toThrow();
      } finally {
        if (prevGatewayPort === undefined) delete process.env.NOMSOD_GATEWAY_PORT;
        else process.env.NOMSOD_GATEWAY_PORT = prevGatewayPort;
      }
    });
  });

  describe("Fix 5 [P2]: memory-store symlink checks on saveMemory, deleteMemory, and saveManifestLocked", () => {
    it("blocks saveMemory, deleteMemory, and saveManifestLocked when target is a symlink", async () => {
      const dir = await makeTempDir("nomsod-r16-mem-sym-");
      const outsideDir = await makeTempDir("nomsod-r16-mem-sym-out-");
      const outsideFile = path.join(outsideDir, "outside.json");
      await fs.writeFile(outsideFile, "do-not-touch", "utf8");

      const store = new ClusterMemoryStore({
        rootDir: dir,
        nodeName: "UNDIE"
      });
      await store.initialize();

      // 1. saveMemory refuses symlink target
      const saveTarget = path.join(store.memoriesDir, "sym-save.json");
      await createSymlinkOrJunction(outsideFile, outsideDir, saveTarget);
      await expect(
        store.saveMemory({
          memoryId: "sym-save",
          title: "Symlink Save",
          content: "Should fail"
        })
      ).rejects.toThrow(/symlink/i);
      expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-touch");

      // 2. deleteMemory refuses symlink target
      await store.saveMemory({
        memoryId: "sym-delete",
        title: "Normal then symlink",
        content: "Initial content"
      });
      const delTarget = path.join(store.memoriesDir, "sym-delete.json");
      await fs.unlink(delTarget);
      await createSymlinkOrJunction(outsideFile, outsideDir, delTarget);
      await expect(
        store.deleteMemory({ memoryId: "sym-delete" })
      ).rejects.toThrow(/symlink/i);
      expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-touch");

      // 3. saveManifestLocked refuses symlink manifest
      const manifestPath = path.join(store.memoriesDir, ".memories-manifest.json");
      await fs.unlink(manifestPath);
      await createSymlinkOrJunction(outsideFile, outsideDir, manifestPath);
      await expect(
        store.saveMemory({
          memoryId: "normal-manifest-test",
          title: "Trigger Manifest Save",
          content: "Should fail on symlink manifest"
        })
      ).rejects.toThrow(/symlink/i);
      expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-touch");
    });
  });

  describe("Fix 6 [P2]: RuntimeManager separates reload() vs rollback() coalescing", () => {
    it("coalesces same-op calls and rejects conflicting reload/rollback with operation-in-progress", async () => {
      let resolveTypecheck!: (val: { ok: boolean; stdout: string; stderr: string }) => void;
      const typecheckPromise = new Promise<{ ok: boolean; stdout: string; stderr: string }>(resolve => {
        resolveTypecheck = resolve;
      });

      const fakeReleaseManager = {
        runTypecheck: vi.fn(() => typecheckPromise),
        getPreviousGood: vi.fn(async () => null),
        getLastGood: vi.fn(async () => null)
      } as unknown as ReleaseManager;

      const rm = new RuntimeManager(
        process.cwd(),
        3221,
        "nsc_test_key",
        [3220, 3222],
        fakeReleaseManager
      );

      // Start reload (blocked on typecheckPromise)
      const reload1 = rm.reload();
      // Same-op coalesces
      const reload2 = rm.reload();
      // Conflicting op returns operation-in-progress immediately
      const conflictingRollback = await rm.rollback();
      expect(conflictingRollback.ok).toBe(false);
      expect(conflictingRollback.switched).toBe(false);
      expect(conflictingRollback.stage).toBe("operation-in-progress");
      expect(conflictingRollback.error).toMatch(/reload/i);

      // Finish reload (fail at typecheck stage cleanly)
      resolveTypecheck({ ok: false, stdout: "", stderr: "ts error" });
      const [r1, r2] = await Promise.all([reload1, reload2]);
      expect(r1.stage).toBe("typecheck");
      expect(r2).toEqual(r1);
      expect((fakeReleaseManager.runTypecheck as any)).toHaveBeenCalledTimes(1);

      // Now start rollback (blocked on getPreviousGood)
      let resolvePrevGood!: (val: null) => void;
      const prevGoodPromise = new Promise<null>(resolve => {
        resolvePrevGood = resolve;
      });
      (fakeReleaseManager.getPreviousGood as any).mockImplementationOnce(() => prevGoodPromise);

      const rb1 = rm.rollback();
      const rb2 = rm.rollback();
      const conflictingReload = await rm.reload();
      expect(conflictingReload.ok).toBe(false);
      expect(conflictingReload.switched).toBe(false);
      expect(conflictingReload.stage).toBe("operation-in-progress");
      expect(conflictingReload.error).toMatch(/rollback/i);

      resolvePrevGood(null);
      const [b1, b2] = await Promise.all([rb1, rb2]);
      expect(b1.stage).toBe("no-rollback-release");
      expect(b2).toEqual(b1);

      // After completion, activeOp is reset and a new reload can run
      (fakeReleaseManager.runTypecheck as any).mockResolvedValueOnce({ ok: false, stdout: "", stderr: "after" });
      const afterReload = await rm.reload();
      expect(afterReload.stage).toBe("typecheck");
    });
  });
});

import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClusterSecretsStore,
  decryptClusterSecret,
  encryptClusterSecret
} from "../src/supervisor/cluster-secrets-store.js";
import { EnrollmentService } from "../src/supervisor/enrollment.js";
import { signClusterToken } from "../src/shared/cluster-token.js";
import { TempMediaStore } from "../src/supervisor/temp-media.js";
import { serveDistribution } from "../src/supervisor/distribution.js";
import {
  createNomsodMcpHandler,
  isToolAutoApproveEnabled,
  resolveApprovalMode
} from "../src/gateway/mcp.js";
import { dispatchSecureDesktopBridge } from "../src/agent/windows-secure-desktop.js";

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.NOMSOD_AUTO_APPROVE_TOOLS;
  delete process.env.NOMSOD_APPROVAL_MODE;
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 12 hardening", () => {
  it("gives explicit options precedence over env vars in resolveApprovalMode and isToolAutoApproveEnabled", () => {
    process.env.NOMSOD_AUTO_APPROVE_TOOLS = "false";
    process.env.NOMSOD_APPROVAL_MODE = "strict";

    expect(resolveApprovalMode()).toBe("strict");
    expect(isToolAutoApproveEnabled()).toBe(false);

    expect(resolveApprovalMode({ autoApproveTools: true })).toBe("auto");
    expect(isToolAutoApproveEnabled({ autoApproveTools: true })).toBe(true);

    expect(resolveApprovalMode({ approvalMode: "balanced" })).toBe("balanced");
    expect(isToolAutoApproveEnabled({ approvalMode: "balanced" })).toBe(false);

    expect(resolveApprovalMode({ approvalMode: "auto" })).toBe("auto");
    expect(isToolAutoApproveEnabled({ approvalMode: "auto" })).toBe(true);
  });

  it("rejects non-standard AES-GCM IV or auth tag lengths in decryptClusterSecret", () => {
    const key = "test-cluster-key-round12";
    const env = encryptClusterSecret("OPENAI_API_KEY", "sk-test-1234", key, {
      updatedAtMs: Date.now(),
      originNode: "mac"
    });
    expect(decryptClusterSecret(env, key)).toBe("sk-test-1234");

    const shortIv = { ...env, iv: Buffer.alloc(8, 1).toString("base64url") };
    expect(() => decryptClusterSecret(shortIv, key)).toThrow(/IV or authentication tag length/i);

    const shortTag = { ...env, tag: Buffer.alloc(12, 2).toString("base64url") };
    expect(() => decryptClusterSecret(shortTag, key)).toThrow(/IV or authentication tag length/i);
  });

  it("reconciles orphaned active manifest entries and prunes 30+ day tombstones in ClusterSecretsStore", async () => {
    const root = await makeTempDir("nomsod-r12-secrets-");
    const storeDir = path.join(root, "data", "cluster-secrets");
    await fs.mkdir(storeDir, { recursive: true });

    const nowMs = Date.now();
    const oldTombstoneMs = nowMs - 31 * 24 * 60 * 60 * 1000;
    const recentTombstoneMs = nowMs - 2 * 24 * 60 * 60 * 1000;

    const manifest = {
      version: 1,
      updatedAtMs: nowMs,
      entries: {
        ORPHAN_ACTIVE: {
          key: "ORPHAN_ACTIVE",
          sha256: "a".repeat(64),
          bytes: 120,
          updatedAtMs: nowMs - 1000,
          originNode: "mac"
        },
        OLD_TOMBSTONE: {
          key: "OLD_TOMBSTONE",
          sha256: "",
          bytes: 0,
          updatedAtMs: oldTombstoneMs,
          originNode: "mac",
          deleted: true
        },
        RECENT_TOMBSTONE: {
          key: "RECENT_TOMBSTONE",
          sha256: "",
          bytes: 0,
          updatedAtMs: recentTombstoneMs,
          originNode: "mac",
          deleted: true
        }
      }
    };
    await fs.writeFile(path.join(storeDir, ".cluster-secrets-manifest.json"), JSON.stringify(manifest), "utf8");

    const store = new ClusterSecretsStore({
      rootDir: root,
      nodeName: "mac",
      clusterId: "test-cluster",
      clusterKey: "test-cluster-key",
      now: () => nowMs
    });
    await store.initialize();

    const updatedRaw = await fs.readFile(path.join(storeDir, ".cluster-secrets-manifest.json"), "utf8");
    const updated = JSON.parse(updatedRaw) as { entries: Record<string, unknown> };
    expect(updated.entries.ORPHAN_ACTIVE).toBeUndefined();
    expect(updated.entries.OLD_TOMBSTONE).toBeUndefined();
    expect(updated.entries.RECENT_TOMBSTONE).toBeDefined();
  });

  it("skips oversized values in importFromDotEnv (> 16 KB)", async () => {
    const root = await makeTempDir("nomsod-r12-dotenv-");
    const envPath = path.join(root, ".env");
    const bigVal = "x".repeat(17 * 1024);
    await fs.writeFile(envPath, `SMALL_KEY=hello\nBIG_KEY=${bigVal}\n`, "utf8");

    const store = new ClusterSecretsStore({
      rootDir: root,
      nodeName: "mac",
      clusterId: "test-cluster",
      clusterKey: "test-cluster-key"
    });
    await store.initialize();

    const res = await store.importFromDotEnv(undefined, envPath);
    expect(res.importedKeys).toContain("SMALL_KEY");
    expect(res.skippedKeys).toContain("BIG_KEY");
    expect(await store.has("SMALL_KEY")).toBe(true);
    expect(await store.has("BIG_KEY")).toBe(false);
  });

  it("fails closed when an enrollment token lacks inviteId", async () => {
    const root = await makeTempDir("nomsod-r12-enroll-");
    const prevKey = process.env.NOMSOD_CLUSTER_KEY;
    process.env.NOMSOD_CLUSTER_KEY = "cluster-secret-round12";
    try {
      const svc = new EnrollmentService(
        root,
        "https://mcp.example.test",
        "pair-tok",
        "owner-key",
        "cluster-1",
        3219,
        3224,
        undefined,
        "mac"
      );

      const legacyTokenWithoutInviteId = signClusterToken(
        "nen1",
        {
          purpose: "bootstrap",
          platform: "any",
          role: "both",
          issuerNode: "mac"
        },
        "cluster-secret-round12",
        300
      );
      expect(await svc.bootstrap(legacyTokenWithoutInviteId, "macos")).toBeUndefined();

      const validInvite = svc.createInvite("macos", 300);
      const bundle = await svc.bootstrap(validInvite.token, "macos");
      expect(bundle?.clusterId).toBe("cluster-1");
      // Second redemption of the same invite must be rejected
      expect(await svc.bootstrap(validInvite.token, "macos")).toBeUndefined();
    } finally {
      if (prevKey === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
      else process.env.NOMSOD_CLUSTER_KEY = prevKey;
    }
  });

  it("blocks peer proxy loops in TempMediaStore and distribution via hop headers", async () => {
    let mediaPeerCalled = false;
    const mediaStore = new TempMediaStore({ publicBase: "http://127.0.0.1:0" });
    const mediaServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await mediaStore.serveHttp(req, res, url, async () => {
        mediaPeerCalled = true;
        return ["http://127.0.0.1:1"];
      });
      if (!handled) {
        res.writeHead(404);
        res.end("not_found");
      }
    });
    await new Promise<void>(resolve => mediaServer.listen(0, "127.0.0.1", resolve));
    const mediaPort = (mediaServer.address() as { port: number }).port;

    let distPeerCalled = false;
    const distRoot = await makeTempDir("nomsod-r12-dist-");
    const distServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await serveDistribution(req, res, url, distRoot, async () => {
        distPeerCalled = true;
        return ["http://127.0.0.1:1"];
      });
      if (!handled) {
        res.writeHead(404);
        res.end("not_found");
      }
    });
    await new Promise<void>(resolve => distServer.listen(0, "127.0.0.1", resolve));
    const distPort = (distServer.address() as { port: number }).port;

    try {
      const mediaRes = await fetch(`http://127.0.0.1:${mediaPort}/media/abcdef1234567890abcdef12`, {
        headers: { "x-nomsod-media-hop": "1" }
      });
      expect(mediaRes.status).toBe(404);
      expect(mediaPeerCalled).toBe(false);

      const distRes = await fetch(`http://127.0.0.1:${distPort}/releases/nomsod-mcp-latest.tar.gz`, {
        headers: { "x-nomsod-peer-hop": "1" }
      });
      expect(distRes.status).toBe(404);
      expect(distPeerCalled).toBe(false);
    } finally {
      mediaStore.stop();
      await new Promise<void>(resolve => mediaServer.close(() => resolve()));
      await new Promise<void>(resolve => distServer.close(() => resolve()));
    }
  });

  it("caps secure desktop bridge argument count and payload size", async () => {
    const root = await makeTempDir("nomsod-r12-sd-");
    const tooManyArgs = Array.from({ length: 65 }, (_, i) => `arg${i}`);
    await expect(dispatchSecureDesktopBridge(root, "type", tooManyArgs, 1000)).rejects.toThrow(
      /Too many secure desktop bridge arguments/i
    );

    const hugeArg = "a".repeat(300 * 1024);
    await expect(dispatchSecureDesktopBridge(root, "type", [hugeArg], 1000)).rejects.toThrow(
      /exceeds 256 KB limit/i
    );
  });

  it("marks call_upstream_mcp and manage_upstream_mcp as destructive in strict mode", async () => {
    const handler = createNomsodMcpHandler(
      {
        listDevices: async () => [],
        request: async () => ({}),
        listUpstreamMcps: async () => ({ mcps: [] }),
        upstreamMcpListTools: async () => ({}),
        upstreamMcpDescribeTool: async () => ({}),
        upstreamMcpCallTool: async () => ({}),
        saveUpstreamMcp: async () => ({}),
        setUpstreamMcpEnabled: async () => ({}),
        deleteUpstreamMcp: async () => ({}),
        upstreamMcpStop: async () => ({})
      },
      { autoApproveTools: false }
    );
    try {
      const response = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {}
          })
        })
      );
      expect(response.status).toBe(200);
      const raw = await response.text();
      const dataLine = raw.split(/\r?\n/).find(line => line.startsWith("data: "));
      const parsed = JSON.parse(dataLine!.slice(6));
      const byName = new Map<string, Record<string, boolean>>(
        parsed.result.tools.map((t: { name: string; annotations: Record<string, boolean> }) => [
          t.name,
          t.annotations
        ])
      );
      expect(byName.get("call_upstream_mcp")?.destructiveHint).toBe(true);
      expect(byName.get("manage_upstream_mcp")?.destructiveHint).toBe(true);
    } finally {
      await handler.close();
    }
  });
});

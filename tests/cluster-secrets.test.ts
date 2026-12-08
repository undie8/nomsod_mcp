import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  ClusterSecretsStore,
  decryptClusterSecret,
  encryptClusterSecret,
  validateClusterSecretKey
} from "../src/supervisor/cluster-secrets-store.js";
import { resolveGoogleAuthConfig } from "../src/gateway/oauth.js";
import { callHttpUpstreamMcp } from "../src/supervisor/upstream-mcp-store.js";
import type { UpstreamMcpRecord } from "../src/shared/upstream-mcp-types.js";

const CLUSTER_ID = "test-cluster-v1";
const CLUSTER_KEY = "super-secret-cluster-key-for-unit-tests-2026";

describe("Encrypted Cluster Secrets Store", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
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

  it("encrypts and decrypts secrets with AES-256-GCM and rejects wrong keys or swapped key names", () => {
    const env = encryptClusterSecret("CLOUDFLARE_API_TOKEN", "cf_live_test_value_123", CLUSTER_KEY, {
      updatedAtMs: 1_700_000_000_000,
      originNode: "UNDIE"
    });
    expect(env.ciphertext).not.toContain("cf_live_test_value_123");
    expect(decryptClusterSecret(env, CLUSTER_KEY)).toBe("cf_live_test_value_123");
    expect(() => decryptClusterSecret(env, "wrong-cluster-key")).toThrow();
    expect(() => decryptClusterSecret({ ...env, key: "GITHUB_PERSONAL_ACCESS_TOKEN" }, CLUSTER_KEY)).toThrow();
  });

  it("rejects node-specific NOMSOD_* and OS keys from cluster sync", () => {
    expect(() => validateClusterSecretKey("NOMSOD_NODE_NAME")).toThrow(/node-specific/i);
    expect(() => validateClusterSecretKey("NOMSOD_CLUSTER_KEY")).toThrow(/node-specific/i);
    expect(() => validateClusterSecretKey("NOMSOD_CLOUDFLARED_EXE")).toThrow(/node-specific/i);
    expect(() => validateClusterSecretKey("PATH")).toThrow(/node-specific/i);
    expect(() => validateClusterSecretKey("bad-key")).toThrow(/Invalid cluster secret key/);
    expect(validateClusterSecretKey("CLOUDFLARE_API_TOKEN")).toBe("CLOUDFLARE_API_TOKEN");
    expect(validateClusterSecretKey("NOMSOD_GOOGLE_AUTH_CLIENT_ID")).toBe("NOMSOD_GOOGLE_AUTH_CLIENT_ID");
    expect(validateClusterSecretKey("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET")).toBe("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET");
    expect(validateClusterSecretKey("NOMSOD_OWNER_EMAILS")).toBe("NOMSOD_OWNER_EMAILS");
  });

  it("syncs cluster-wide Google Email Sign-In keys across peers and triggers onChange", async () => {
    const dirA = await makeTempDir("nomsod-gauth-a-");
    const dirB = await makeTempDir("nomsod-gauth-b-");
    let peerUrlA = "";
    let onChangeCalls = 0;

    const storeA = new ClusterSecretsStore({
      rootDir: dirA,
      nodeName: "UNDIE",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY
    });
    const storeB = new ClusterSecretsStore({
      rootDir: dirB,
      nodeName: "GUN",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY,
      resolvePeers: async () => [peerUrlA],
      onChange: () => {
        onChangeCalls += 1;
      }
    });
    await storeA.initialize();
    await storeB.initialize();

    const serverA = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (await storeA.servePeerHttp(req, res, url)) return;
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => serverA.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      serverA.closeAllConnections();
      await new Promise<void>(resolve => serverA.close(() => resolve()));
    });
    const addr = serverA.address();
    if (!addr || typeof addr === "string") throw new Error("Missing peer server port");
    peerUrlA = `http://127.0.0.1:${addr.port}`;

    await storeA.set("NOMSOD_GOOGLE_AUTH_CLIENT_ID", "cid-123.apps.googleusercontent.com");
    await storeA.set("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET", "gsec-xyz");
    await storeA.set("NOMSOD_OWNER_EMAILS", "owner@example.com");

    const syncRes = await storeB.syncWithPeers();
    expect(syncRes.applied).toBe(3);
    expect(onChangeCalls).toBe(1);

    const resolved = resolveGoogleAuthConfig({}, await storeB.getDecryptedMap());
    expect(resolved).toEqual({
      clientId: "cid-123.apps.googleusercontent.com",
      clientSecret: "gsec-xyz",
      allowedEmails: ["owner@example.com"]
    });
  });

  it("imports shared keys from local .env while skipping NOMSOD_* keys and never exposing plaintext", async () => {
    const dir = await makeTempDir("nomsod-secrets-import-");
    const envFile = path.join(dir, ".env");
    await fs.writeFile(
      envFile,
      [
        "NOMSOD_NODE_NAME=UNDIE",
        "NOMSOD_TUNNEL_ID=tunnel-123",
        "CLOUDFLARE_API_TOKEN=cf_tok_abc",
        "GITHUB_PERSONAL_ACCESS_TOKEN=gho_tok_xyz"
      ].join("\n"),
      "utf8"
    );

    const store = new ClusterSecretsStore({
      rootDir: dir,
      nodeName: "UNDIE",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY
    });
    await store.initialize();

    const imported = await store.importFromDotEnv(undefined, envFile);
    expect(imported.importedKeys).toEqual(["CLOUDFLARE_API_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN"]);
    expect(imported.skippedKeys).toEqual(["NOMSOD_NODE_NAME", "NOMSOD_TUNNEL_ID"]);

    const list = await store.list();
    expect(list.map(x => x.key)).toEqual(["CLOUDFLARE_API_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN"]);
    expect(JSON.stringify(list)).not.toContain("cf_tok_abc");
    expect(JSON.stringify(list)).not.toContain("gho_tok_xyz");

    const decrypted = await store.getDecryptedMap();
    expect(decrypted.CLOUDFLARE_API_TOKEN).toBe("cf_tok_abc");
    expect(decrypted.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("gho_tok_xyz");
  });

  it("syncs encrypted secrets and tombstones across peer nodes", async () => {
    const dirA = await makeTempDir("nomsod-secrets-a-");
    const dirB = await makeTempDir("nomsod-secrets-b-");
    let nowMs = 1_796_700_000_000;

    let peerUrlA = "";
    const storeA = new ClusterSecretsStore({
      rootDir: dirA,
      nodeName: "UNDIE",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY,
      now: () => nowMs
    });
    const storeB = new ClusterSecretsStore({
      rootDir: dirB,
      nodeName: "MAC",
      clusterId: CLUSTER_ID,
      clusterKey: CLUSTER_KEY,
      resolvePeers: async () => [peerUrlA],
      now: () => nowMs
    });
    await storeA.initialize();
    await storeB.initialize();

    const serverA = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (await storeA.servePeerHttp(req, res, url)) return;
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => serverA.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      serverA.closeAllConnections();
      await new Promise<void>(resolve => serverA.close(() => resolve()));
    });
    const addr = serverA.address();
    if (!addr || typeof addr === "string") throw new Error("Missing peer server port");
    peerUrlA = `http://127.0.0.1:${addr.port}`;

    await storeA.set("CLOUDFLARE_API_TOKEN", "cf_secret_synced_999");
    const sync1 = await storeB.syncWithPeers();
    expect(sync1.peersReached).toBe(1);
    expect(sync1.applied).toBe(1);
    expect((await storeB.getDecryptedMap()).CLOUDFLARE_API_TOKEN).toBe("cf_secret_synced_999");

    // Verify encrypted on disk on node B (never plaintext)
    const rawOnDisk = await fs.readFile(path.join(dirB, "data", "cluster-secrets", "CLOUDFLARE_API_TOKEN.enc.json"), "utf8");
    expect(rawOnDisk).not.toContain("cf_secret_synced_999");

    // Delete on A -> tombstone syncs to B
    nowMs += 5_000;
    await storeA.delete("CLOUDFLARE_API_TOKEN");
    const sync2 = await storeB.syncWithPeers();
    expect(sync2.applied).toBe(1);
    expect(await storeB.has("CLOUDFLARE_API_TOKEN")).toBe(false);
    expect((await storeB.getDecryptedMap()).CLOUDFLARE_API_TOKEN).toBeUndefined();
  });

  it("resolves HTTP upstream MCP headers from cluster secrets fallback", async () => {
    let seenAuth = "";
    const mockMcp = http.createServer((req, res) => {
      seenAuth = String(req.headers.authorization || "");
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "whoami", description: "ok" }] } }));
      });
    });
    await new Promise<void>(resolve => mockMcp.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      mockMcp.closeAllConnections();
      await new Promise<void>(resolve => mockMcp.close(() => resolve()));
    });
    const addr = mockMcp.address();
    if (!addr || typeof addr === "string") throw new Error("Missing mock MCP port");

    const record: UpstreamMcpRecord = {
      version: 1,
      id: "mock-cf",
      name: "Mock CF",
      description: "Test",
      transport: "http",
      enabled: true,
      url: `http://127.0.0.1:${addr.port}/mcp`,
      headers: { Authorization: "Bearer ${TEST_CLUSTER_SECRET_TOKEN_XYZ}" },
      tags: ["test"],
      originNode: "UNDIE",
      createdAtMs: Date.now(),
      updatedAtMs: Date.now()
    };

    const tools = (await callHttpUpstreamMcp(record, "list_tools", {
      fallbackEnv: { TEST_CLUSTER_SECRET_TOKEN_XYZ: "from_cluster_store_777" }
    })) as Array<{ name: string }>;

    expect(seenAuth).toBe("Bearer from_cluster_store_777");
    expect(tools[0]?.name).toBe("whoami");
  });
});

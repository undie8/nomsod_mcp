import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { executeAction } from "../src/agent/actions.js";
import { JobManager } from "../src/agent/job-manager.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { isSameOriginAction } from "../src/supervisor/dashboard.js";
import { EnrollmentService } from "../src/supervisor/enrollment.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = "";

  writeHead(statusCode: number, headers: Record<string, string> = {}) {
    this.statusCode = statusCode;
    Object.assign(this.headers, headers);
    return this;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit("finish");
    return this;
  }
}

function createMockReq(options: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = Readable.from(options.body ? [Buffer.from(options.body)] : []);
  const req = stream as any;
  req.method = options.method || "GET";
  req.url = options.url;
  req.headers = options.headers || {};
  req.socket = { remoteAddress: "127.0.0.1" };
  return req as http.IncomingMessage;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Round 10 hardening", () => {
  it("EnrollmentService binds invites to issuerNode and rejects omitted platform on platform-scoped invites", async () => {
    const dirA = await makeTempDir("nomsod-r10-enroll-a-");
    const dirB = await makeTempDir("nomsod-r10-enroll-b-");
    const prevKey = process.env.NOMSOD_CLUSTER_KEY;
    process.env.NOMSOD_CLUSTER_KEY = "test-cluster-key-round10-1234567890";
    try {
      const nodeA = new EnrollmentService(
        dirA,
        "https://mcp.example.com",
        "pair-token-1",
        "owner-key-1",
        "cluster-1",
        3219,
        3220,
        undefined,
        "node-alpha"
      );
      const nodeB = new EnrollmentService(
        dirB,
        "https://mcp.example.com",
        "pair-token-1",
        "owner-key-1",
        "cluster-1",
        3219,
        3220,
        undefined,
        "node-beta"
      );

      const invite = nodeA.createInvite("windows", 300);

      // Cross-node redemption must fail
      expect(await nodeB.bootstrap(invite.token, "windows")).toBeUndefined();

      // Omitting platform on a platform-scoped invite must fail
      expect(await nodeA.bootstrap(invite.token)).toBeUndefined();
      expect(await nodeA.bootstrap(invite.token, "macos")).toBeUndefined();

      // Same-node + matching platform succeeds once, then replay is rejected
      const ok = await nodeA.bootstrap(invite.token, "windows");
      expect(ok).toBeDefined();
      expect(ok!.pairingToken).toBe("pair-token-1");
      expect(await nodeA.bootstrap(invite.token, "windows")).toBeUndefined();

      // Cross-node redemption forwards over authenticated peer mesh to issuerNode and enforces single-use
      const peerServer = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if (await nodeA.servePeerHttp(req, res, url)) return;
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", resolve));
      const peerPort = (peerServer.address() as { port: number }).port;
      try {
        const nodeBWithPeers = new EnrollmentService(
          dirB,
          "https://mcp.example.com",
          "pair-token-1",
          "owner-key-1",
          "cluster-1",
          3219,
          peerPort,
          undefined,
          "node-beta",
          async () => [`http://127.0.0.1:${peerPort}`]
        );
        const crossInvite = nodeA.createInvite("macos", 300);
        const forwarded = await nodeBWithPeers.bootstrap(crossInvite.token, "macos");
        expect(forwarded).toBeDefined();
        expect(forwarded!.pairingToken).toBe("pair-token-1");
        // Replay on either nodeB or nodeA must fail
        expect(await nodeBWithPeers.bootstrap(crossInvite.token, "macos")).toBeUndefined();
        expect(await nodeA.bootstrap(crossInvite.token, "macos")).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => peerServer.close(() => resolve()));
      }
    } finally {
      if (prevKey === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
      else process.env.NOMSOD_CLUSTER_KEY = prevKey;
    }
  });

  it("ClusterSshMeshStore lets remote revocation win even under peer clock skew", async () => {
    const dir = await makeTempDir("nomsod-r10-sshmesh-");
    const store = new ClusterSshMeshStore({
      rootDir: dir,
      nodeName: "Undie",
      clusterId: "cluster-1",
      clusterKey: "cluster-key-round10-1234567890",
      resolvePeers: async () => [],
      enabled: true
    });
    await store.initialize();

    const now = Date.now();
    const baseRecord = {
      deviceId: "device_mac_peer_1",
      displayName: "Mac Peer",
      alias: "mac-peer",
      hostname: "mac-peer.local",
      platform: "darwin",
      sshUser: "gunn",
      sshPort: 22,
      lanIps: ["192.168.1.50"],
      clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForRound10SshMeshRevocation000001 mac-peer",
      hostPublicKeys: [],
      sshdListening: true,
      updatedAtMs: now + 60_000, // local clock ahead by 60s
      revoked: false
    };

    expect(await store.mergeRemoteNodes([baseRecord])).toBe(1);
    expect(Boolean(store.listNodes().find((n) => n.deviceId === "device_mac_peer_1")?.revoked)).toBe(false);

    // Remote revocation arrives with an older timestamp (clock skew)
    const revokedRecord = {
      ...baseRecord,
      updatedAtMs: now,
      revoked: true
    };
    expect(await store.mergeRemoteNodes([revokedRecord])).toBe(1);
    const merged = store.listNodes().find((n) => n.deviceId === "device_mac_peer_1");
    expect(merged?.revoked).toBe(true);
    expect(merged!.updatedAtMs).toBeGreaterThan(baseRecord.updatedAtMs);
  });

  it("POST /oauth/register enforces redirect_uris count (<=16), URI length (<=2048), and client_name length (<=128)", async () => {
    const dir = await makeTempDir("nomsod-r10-oauth-");
    const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster-key-round10-1234567890", dir);
    await store.load();
    const service = new OAuthService("https://mcp.example.com", "owner-secret-round10", store);

    const postRegister = async (payload: Record<string, unknown>) => {
      const req = createMockReq({
        method: "POST",
        url: "/oauth/register",
        headers: {
          host: "mcp.example.com",
          "content-type": "application/json"
        },
        body: JSON.stringify(payload)
      });
      const res = new MockResponse();
      await service.handle(req, res as unknown as http.ServerResponse, new URL("https://mcp.example.com/oauth/register"));
      return res;
    };

    // >16 redirect_uris rejected
    const tooMany = await postRegister({
      client_name: "Test Client",
      redirect_uris: Array.from({ length: 17 }, (_, i) => `https://example.com/cb/${i}`)
    });
    expect(tooMany.statusCode).toBe(400);

    // >2048 char redirect_uri rejected
    const tooLongUri = await postRegister({
      client_name: "Test Client",
      redirect_uris: [`https://example.com/cb/${"a".repeat(2050)}`]
    });
    expect(tooLongUri.statusCode).toBe(400);

    // >128 char client_name rejected
    const tooLongName = await postRegister({
      client_name: "x".repeat(129),
      redirect_uris: ["https://example.com/cb"]
    });
    expect(tooLongName.statusCode).toBe(400);

    // Valid registration succeeds
    const valid = await postRegister({
      client_name: "Valid Client",
      redirect_uris: ["https://example.com/cb"]
    });
    expect(valid.statusCode).toBe(201);
  });

  it("fs.write_chunk abort=true removes partial temp file cleanly", async () => {
    const dir = await makeTempDir("nomsod-r10-xfer-");
    const targetPath = path.join(dir, "target.bin");
    const tempId = "abcdef1234567890";
    const tempPath = path.join(dir, `.nomsod-xfer-${tempId}.tmp`);

    await executeAction("fs.write_chunk", {
      path: targetPath,
      tempId,
      offset: 0,
      totalBytes: 100,
      dataBase64: Buffer.from("hello").toString("base64"),
      overwrite: true,
      finalize: false
    });
    expect(await fs.stat(tempPath)).toBeTruthy();

    const abortRes = (await executeAction("fs.write_chunk", {
      path: targetPath,
      tempId,
      abort: true
    })) as { ok: boolean; aborted: boolean };
    expect(abortRes.ok).toBe(true);
    expect(abortRes.aborted).toBe(true);
    await expect(fs.stat(tempPath)).rejects.toThrow();
  });

  it("JobManager clamps timeoutMs > 2_147_483_647 so commands are not killed immediately by 32-bit timer overflow", async () => {
    const jm = new JobManager();
    const result = await jm.executeSync({
      command: "node -e \"setTimeout(() => console.log('r10-ok'), 120)\"",
      timeoutMs: 3_000_000_000
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("r10-ok");
  });

  it("ClusterProfileStore.getGlobalContext respects maxSkills: 0", async () => {
    const dir = await makeTempDir("nomsod-r10-profile-");
    const store = new ClusterProfileStore({
      rootDir: dir,
      profileDir: dir,
      nodeName: "Undie"
    });
    await store.initialize();
    await store.saveGlobalSkill({
      name: "sample-skill",
      content: "---\nname: sample-skill\ndescription: Test skill\n---\nBody\n"
    });

    const ctxZero = await store.getGlobalContext({ maxSkills: 0 });
    expect(ctxZero.skills).toEqual([]);

    const ctxOne = await store.getGlobalContext({ maxSkills: 1 });
    expect(ctxOne.skills.length).toBe(1);
  });

  it("isSameOriginAction rejects spoofed X-Forwarded-Host on loopback while accepting configuredPublicBaseUrl and direct host", () => {
    const url = new URL("http://127.0.0.1:3219/dashboard/api/enroll");

    // Spoofed X-Forwarded-Host must be rejected
    const spoofedReq = createMockReq({
      method: "POST",
      url: "/dashboard/api/enroll",
      headers: {
        host: "127.0.0.1:3219",
        "x-forwarded-host": "evil.example.com",
        origin: "https://evil.example.com",
        "x-nomsod-action": "1"
      }
    });
    expect(isSameOriginAction(spoofedReq, url, true, "https://mcp.nomsod.net")).toBe(false);

    // Configured publicBaseUrl origin on loopback is accepted
    const publicReq = createMockReq({
      method: "POST",
      url: "/dashboard/api/enroll",
      headers: {
        host: "127.0.0.1:3219",
        origin: "https://mcp.nomsod.net",
        "x-nomsod-action": "1"
      }
    });
    expect(isSameOriginAction(publicReq, url, true, "https://mcp.nomsod.net")).toBe(true);

    // Direct loopback host match is accepted
    const directReq = createMockReq({
      method: "POST",
      url: "/dashboard/api/enroll",
      headers: {
        host: "127.0.0.1:3219",
        origin: "http://127.0.0.1:3219",
        "x-nomsod-action": "1"
      }
    });
    expect(isSameOriginAction(directReq, url, true, "https://mcp.nomsod.net")).toBe(true);
  });
});

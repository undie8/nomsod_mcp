import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DeviceRegistry } from "../src/gateway/registry.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { getMcpRequestContext, runWithMcpRequestContext } from "../src/gateway/mcp.js";
import { ClusterSessionStore } from "../src/supervisor/session-store.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { tokenizeQuery } from "../src/supervisor/search-index.js";
import {
  isRemoteManifestEntryNewer,
  normalizeOptionalEmail,
  normalizeOptionalHttpsUrl
} from "../src/supervisor/cluster-sync-utils.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 11 hardening & Account Email / Checkpoint / Memory upgrades", () => {
  it("DeviceRegistry.verify rejects non-string or empty deviceId/token without throwing", async () => {
    const dir = await makeTempDir("nomsod-r11-reg-");
    const reg = new DeviceRegistry(path.join(dir, "devices.json"));
    await reg.load();
    expect(await reg.verify("", "abc")).toBe(false);
    expect(await reg.verify("dev-1", "")).toBe(false);
    expect(await reg.verify(null as unknown as string, "abc")).toBe(false);
    expect(await reg.verify("dev-1", 12345 as unknown as string)).toBe(false);
    expect(await reg.verify({} as unknown as string, [] as unknown as string)).toBe(false);
  });

  it("OAuthStore & OAuthService propagate account email through tokens, refresh rotation, and verifyBearerRequest", async () => {
    const dir = await makeTempDir("nomsod-r11-oauth-");
    const clusterKey = "test-cluster-key-round11-0123456789abcdef";
    const store = new OAuthStore(path.join(dir, "oauth.json"), clusterKey);
    await store.load();

    const resource = "https://mcp.example.com/mcp";
    const issued = await store.issueTokens("nomsod-mcp", "mcp offline_access", resource, "GunnCTM@Gmail.com ");
    const verified = await store.verifyAccessToken(issued.accessToken, resource, ["mcp"]);
    expect(verified?.email).toBe("gunnctm@gmail.com");

    const rotated = await store.rotateRefreshToken(issued.refreshToken, "nomsod-mcp", resource);
    expect(rotated).toBeDefined();
    const verifiedRotated = await store.verifyAccessToken(rotated!.accessToken, resource, ["mcp"]);
    expect(verifiedRotated?.email).toBe("gunnctm@gmail.com");

    const service = new OAuthService("https://mcp.example.com", "owner-key", store);
    const fakeReq = {
      headers: { authorization: `Bearer ${rotated!.accessToken}` }
    } as unknown as http.IncomingMessage;
    const identity = await service.verifyBearerRequest(fakeReq);
    expect(identity?.email).toBe("gunnctm@gmail.com");
    expect(identity?.tokenKey).toMatch(/^[a-f0-9]{16}$/);
  });

  it("runWithMcpRequestContext isolates async request identity per call", async () => {
    const [a, b] = await Promise.all([
      runWithMcpRequestContext({ accountEmail: "a@example.com", tokenKey: "aaa" }, async () => {
        await new Promise(r => setTimeout(r, 15));
        return getMcpRequestContext()?.accountEmail;
      }),
      runWithMcpRequestContext({ accountEmail: "b@example.com", tokenKey: "bbb" }, async () => {
        await new Promise(r => setTimeout(r, 5));
        return getMcpRequestContext()?.accountEmail;
      })
    ]);
    expect(a).toBe("a@example.com");
    expect(b).toBe("b@example.com");
    expect(getMcpRequestContext()).toBeUndefined();
  });

  it("ClusterSessionStore supports accountEmail/accountEmails, chat metadata, expectedSha256, additive updates, and filters", async () => {
    const dir = await makeTempDir("nomsod-r11-sess-");
    const store = new ClusterSessionStore({
      rootDir: dir,
      nodeName: "undie"
    });
    await store.initialize();

    const saved1 = await store.saveSessionCheckpoint({
      title: "Multi-account checkpoint rollout",
      tags: ["nomsod"],
      relatedRepos: ["D:\\Projects\\nomsod mcp"],
      devices: ["Undie"],
      decisions: ["Use AsyncLocalStorage"],
      nextSteps: ["Write tests"],
      checkpointNote: "Started from primary Gemini account",
      accountEmail: "GunnCTM@gmail.com",
      chatPlatform: "Gemini",
      chatTitle: "Checkpoint Email Upgrade",
      conversationUrl: "https://gemini.google.com/app/abc123?secret=drop#frag",
      relatedMemoryIds: ["mem-1"]
    });
    expect(saved1.ok).toBe(true);
    expect(saved1.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Reject stale expectedSha256
    await expect(
      store.saveSessionCheckpoint({
        sessionId: saved1.sessionId,
        expectedSha256: "0".repeat(64),
        checkpointNote: "Should fail"
      })
    ).rejects.toThrow(/SHA-256 mismatch/i);

    // Additive update from a second account with valid expectedSha256
    const saved2 = await store.saveSessionCheckpoint({
      sessionId: saved1.sessionId,
      expectedSha256: saved1.sha256,
      addTags: ["audit"],
      appendDecisions: ["Union-merge peer checkpoints"],
      appendNextSteps: ["Run diff review"],
      checkpointNote: "Continued from secondary account",
      accountEmail: "work@example.com"
    });
    expect(saved2.ok).toBe(true);

    const got = await store.getSession({ sessionId: saved1.sessionId, mode: "full" });
    expect(got.found).toBe(true);
    expect(got.sha256).toBe(saved2.sha256);
    expect(got.session?.accountEmail).toBe("work@example.com");
    expect(got.session?.accountEmails).toEqual(["gunnctm@gmail.com", "work@example.com"]);
    expect(got.session?.chatPlatform).toBe("gemini");
    expect(got.session?.chatTitle).toBe("Checkpoint Email Upgrade");
    expect(got.session?.conversationUrl).toBe("https://gemini.google.com/app/abc123");
    expect(got.session?.tags).toEqual(["nomsod", "audit"]);
    expect(got.session?.decisions).toEqual(["Use AsyncLocalStorage", "Union-merge peer checkpoints"]);
    expect(got.session?.nextSteps).toEqual(["Write tests", "Run diff review"]);
    expect(got.session?.checkpoints[0].accountEmail).toBe("gunnctm@gmail.com");
    expect(got.session?.checkpoints[1].accountEmail).toBe("work@example.com");

    // Filters
    const byEmail1 = await store.listSessions({ accountEmail: "gunnctm@gmail.com" });
    expect(byEmail1.sessions.map(s => s.sessionId)).toEqual([saved1.sessionId]);
    const byEmail2 = await store.listSessions({ accountEmail: "work@example.com" });
    expect(byEmail2.sessions.map(s => s.sessionId)).toEqual([saved1.sessionId]);
    const byPlatform = await store.listSessions({ chatPlatform: "gemini", repo: "nomsod", device: "Undie" });
    expect(byPlatform.sessions.map(s => s.sessionId)).toEqual([saved1.sessionId]);
    const byWrongEmail = await store.listSessions({ accountEmail: "other@example.com" });
    expect(byWrongEmail.sessions).toHaveLength(0);
  });

  it("ClusterSessionStore union-merges concurrent peer checkpoints without losing either side", async () => {
    const dirA = await makeTempDir("nomsod-r11-peerA-");
    const dirB = await makeTempDir("nomsod-r11-peerB-");
    const clusterId = "nomsod-test-r11";
    const clusterKey = "cluster-key-union-merge-test-0123456789";

    let nowA = 1_700_000_000_000;
    let nowB = 1_700_000_005_000; // Peer B has slightly newer timestamp

    const storeB = new ClusterSessionStore({
      rootDir: dirB,
      nodeName: "node-b",
      clusterId,
      clusterKey,
      now: () => nowB
    });
    await storeB.initialize();

    const serverB = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (!(await storeB.servePeerHttp(req, res, url))) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>(resolve => serverB.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(serverB);
    const portB = (serverB.address() as { port: number }).port;

    const storeA = new ClusterSessionStore({
      rootDir: dirA,
      nodeName: "node-a",
      clusterId,
      clusterKey,
      resolvePeers: async () => [`http://127.0.0.1:${portB}`],
      now: () => nowA
    });
    await storeA.initialize();

    // Concurrent checkpoints on the same sessionId on A and B before sync
    await storeA.saveSessionCheckpoint({
      sessionId: "shared-task",
      title: "Shared Task",
      tags: ["tag-a"],
      accountEmail: "a@example.com",
      checkpointNote: "Milestone from A"
    });
    await storeB.saveSessionCheckpoint({
      sessionId: "shared-task",
      title: "Shared Task",
      tags: ["tag-b"],
      accountEmail: "b@example.com",
      checkpointNote: "Milestone from B"
    });

    const syncRes = await storeA.syncWithPeers();
    expect(syncRes.applied).toBe(1);

    const merged = await storeA.getSession({ sessionId: "shared-task", mode: "full" });
    expect(merged.found).toBe(true);
    const notes = merged.session!.checkpoints.map(c => c.note);
    expect(notes).toContain("Milestone from A");
    expect(notes).toContain("Milestone from B");
    expect(merged.session!.accountEmails).toEqual(
      expect.arrayContaining(["a@example.com", "b@example.com"])
    );
    expect(merged.session!.tags).toEqual(expect.arrayContaining(["tag-a", "tag-b"]));
  });

  it("ClusterSessionStore does not re-emit merged record when capped checkpoints match remote", async () => {
    const dirA = await makeTempDir("nomsod-r11-capA-");
    const dirB = await makeTempDir("nomsod-r11-capB-");
    const clusterId = "nomsod-test-r11-cap";
    const clusterKey = "cluster-key-cap-convergence-0123456789";

    let nowA = 1_700_000_000_000;
    let nowB = 1_700_000_010_000;

    const storeB = new ClusterSessionStore({
      rootDir: dirB,
      nodeName: "node-b",
      clusterId,
      clusterKey,
      maxCheckpoints: 5,
      now: () => nowB
    });
    await storeB.initialize();

    const serverB = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (!(await storeB.servePeerHttp(req, res, url))) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>(resolve => serverB.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(serverB);
    const portB = (serverB.address() as { port: number }).port;

    const storeA = new ClusterSessionStore({
      rootDir: dirA,
      nodeName: "node-a",
      clusterId,
      clusterKey,
      maxCheckpoints: 5,
      resolvePeers: async () => [`http://127.0.0.1:${portB}`],
      now: () => nowA
    });
    await storeA.initialize();

    // Local has 1 older checkpoint; remote has 5 newer checkpoints (at cap)
    await storeA.saveSessionCheckpoint({
      sessionId: "capped-task",
      title: "Capped Task",
      checkpointNote: "Old local checkpoint"
    });
    for (let i = 1; i <= 5; i++) {
      nowB += 1000;
      await storeB.saveSessionCheckpoint({
        sessionId: "capped-task",
        title: "Capped Task",
        checkpointNote: `Remote checkpoint ${i}`
      });
    }

    const syncRes = await storeA.syncWithPeers();
    expect(syncRes.applied).toBe(1);
    const after = await storeA.getSession({ sessionId: "capped-task", mode: "full" });
    expect(after.found).toBe(true);
    // Should adopt remote verbatim without bumping originNode to node-a
    expect(after.session!.originNode).toBe("node-b");
    expect(after.session!.checkpoints.map(c => c.note)).toEqual([
      "Remote checkpoint 1",
      "Remote checkpoint 2",
      "Remote checkpoint 3",
      "Remote checkpoint 4",
      "Remote checkpoint 5"
    ]);
  });

  it("ClusterMemoryStore supports accountEmail filter, expiry flag, provenance, and similarMemories dedupe hint", async () => {
    const dir = await makeTempDir("nomsod-r11-mem-");
    let nowMs = 1_700_000_010_000;
    const store = new ClusterMemoryStore({
      rootDir: dir,
      nodeName: "undie",
      now: () => nowMs
    });
    await store.initialize();

    const m1 = await store.saveMemory({
      title: "Undie SSH mesh configuration",
      category: "infra",
      tags: ["ssh", "undie"],
      content: "Undie connects to mac and MATH over SSH mesh.",
      accountEmail: "gunnctm@gmail.com",
      chatPlatform: "gemini",
      sourceSessionId: "sess-1",
      lastVerifiedAtMs: nowMs - 1000,
      expiresAtMs: nowMs - 500
    });
    expect(m1.ok).toBe(true);
    expect(m1.similarMemories).toBeUndefined();

    // Creating a second memory with similar title returns similarMemories hint
    const m2 = await store.saveMemory({
      title: "Undie SSH mesh ports",
      category: "infra",
      content: "Port 22 is open on LAN.",
      accountEmail: "work@example.com"
    });
    expect(m2.similarMemories?.length).toBeGreaterThan(0);
    expect(m2.similarMemories?.[0].memoryId).toBe(m1.memoryId);

    const filtered = await store.searchMemories({ accountEmail: "gunnctm@gmail.com" });
    expect(filtered.memories).toHaveLength(1);
    expect(filtered.memories[0].memoryId).toBe(m1.memoryId);
    expect(filtered.memories[0].accountEmail).toBe("gunnctm@gmail.com");
    expect(filtered.memories[0].sourceSessionId).toBe("sess-1");
    expect(filtered.memories[0].expired).toBe(true);
  });

  it("tokenizeQuery segments Thai text and cluster-sync-utils normalizes email/https URLs and LWW tie-breaking", () => {
    const tokens = tokenizeQuery("ระบบเช็คพอยท์อีเมล");
    expect(tokens.length).toBeGreaterThanOrEqual(2);
    expect(tokens.some(t => t.includes("อีเมล"))).toBe(true);

    expect(normalizeOptionalEmail("  User@Example.COM ")).toBe("user@example.com");
    expect(normalizeOptionalEmail("not-an-email")).toBeUndefined();

    expect(normalizeOptionalHttpsUrl("https://gemini.google.com/app/123?foo=bar#baz")).toBe(
      "https://gemini.google.com/app/123"
    );
    expect(normalizeOptionalHttpsUrl("https://user:pass@gemini.google.com/app/123")).toBeUndefined();
    expect(normalizeOptionalHttpsUrl("https://user@gemini.google.com/app/123")).toBeUndefined();
    expect(normalizeOptionalHttpsUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeOptionalHttpsUrl("http://insecure.example.com/a")).toBeUndefined();

    // LWW tie-breaker: deleted wins on identical timestamp
    expect(
      isRemoteManifestEntryNewer(
        { updatedAtMs: 100, originNode: "b", sha256: "fff", deleted: false },
        { updatedAtMs: 100, originNode: "a", sha256: "000", deleted: true }
      )
    ).toBe(true);
  });
});

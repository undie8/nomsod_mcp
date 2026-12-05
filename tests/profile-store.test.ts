import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClusterProfileStore,
  validateProfileRelativePath,
  validateSkillName,
  validateSkillSubpath
} from "../src/supervisor/profile-store.js";
import {
  createPeerRequestAuth,
  mapControlErrorStatus,
  safeEqualHex,
  signPeerHealthProof,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerHealthProof
} from "../src/supervisor/cluster-sync-utils.js";
import { isClusterPeer } from "../src/supervisor/distribution-peers.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startPeerHttpServer(store: ClusterProfileStore): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (await store.servePeerHttp(req, res, url)) return;
    res.writeHead(404);
    res.end("not_found");
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral port");
  }
  return `http://127.0.0.1:${address.port}`;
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

describe("Profile path and skill name validation", () => {
  it("accepts valid skill names and canonicalizes skill.md", () => {
    expect(validateSkillName("My-Skill_01")).toBe("my-skill_01");
    expect(validateSkillSubpath(undefined)).toBe("SKILL.md");
    expect(validateSkillSubpath("skill.md")).toBe("SKILL.md");
    expect(validateSkillSubpath("references/guide.md")).toBe("references/guide.md");
    expect(validateProfileRelativePath("AGENTS.md")).toBe("AGENTS.md");
    expect(validateProfileRelativePath("skills/deploy-flow/SKILL.md")).toBe("skills/deploy-flow/SKILL.md");
  });

  it("rejects traversal, hidden files, .tmp, Windows reserved names, and trailing dots", () => {
    expect(() => validateSkillName("../evil")).toThrow();
    expect(() => validateSkillName(".hidden")).toThrow();
    expect(() => validateSkillName("con")).toThrow();
    expect(() => validateSkillName("nul")).toThrow();
    expect(() => validateSkillSubpath("../secrets.txt")).toThrow();
    expect(() => validateSkillSubpath(".env")).toThrow();
    expect(() => validateSkillSubpath("nul.md")).toThrow();
    expect(() => validateSkillSubpath("foo.")).toThrow();
    expect(() => validateSkillSubpath("notes.tmp")).toThrow();
    expect(validateProfileRelativePath("../AGENTS.md")).toBeNull();
    expect(validateProfileRelativePath("skills/con/SKILL.md")).toBeNull();
    expect(validateProfileRelativePath("skills/bad/../SKILL.md")).toBeNull();
    expect(validateProfileRelativePath("other.md")).toBeNull();
  });
});

describe("ClusterProfileStore local operations, CAS, and slug preservation", () => {
  it("does not deadlock when mutating fresh uninitialized instances (P0-1 regression)", async () => {
    const root1 = await makeTempDir("nomsod-profile-uninit1-");
    const s1 = new ClusterProfileStore({ rootDir: root1, nodeName: "Undie" });
    expect((await s1.saveGlobalPolicy({ content: "# Uninitialized Policy\n" })).ok).toBe(true);

    const root2 = await makeTempDir("nomsod-profile-uninit2-");
    const s2 = new ClusterProfileStore({ rootDir: root2, nodeName: "Undie" });
    expect((await s2.saveGlobalSkill({ name: "quick", content: "# Quick\n" })).ok).toBe(true);

    // Fresh instance reading existing skill on disk and deleting without calling initialize()
    const s3 = new ClusterProfileStore({ rootDir: root2, nodeName: "Undie" });
    expect((await s3.deleteGlobalSkill({ name: "quick" })).ok).toBe(true);
  });

  it("enforces safeEqualHex without throwing on non-ASCII and binds health proofs to responder + body", () => {
    const validHex = "a".repeat(64);
    expect(safeEqualHex(validHex, validHex)).toBe(true);
    expect(() => safeEqualHex(validHex, "\u00e9" + "0".repeat(63))).not.toThrow();
    expect(safeEqualHex(validHex, "\u00e9" + "0".repeat(63))).toBe(false);

    const nonce = "abcdef0123456789ABCD";
    const body = JSON.stringify({ ok: true, clusterId: "c1" });
    const proof = signPeerHealthProof("c1", "secret-key", nonce, "100.64.0.1:34104", body);
    expect(verifyPeerHealthProof("c1", "secret-key", nonce, "100.64.0.1:34104", body, proof)).toBe(true);
    // Reflection from a different host:port or tampered body MUST fail (P0-1)
    expect(verifyPeerHealthProof("c1", "secret-key", nonce, "100.64.0.2:34104", body, proof)).toBe(false);
    expect(verifyPeerHealthProof("c1", "secret-key", nonce, "100.64.0.1:34104", body + " ", proof)).toBe(false);
  });

  it("enforces expectedSha256 on overwrite, serializes CAS races, blocks case collisions, and preserves folder slug", async () => {
    const root = await makeTempDir("nomsod-profile-local-");
    const store = new ClusterProfileStore({ rootDir: root, nodeName: "Undie" });
    await store.initialize();

    const empty = await store.getGlobalContext();
    expect(empty.policy.exists).toBe(false);
    expect(empty.skills).toEqual([]);

    const savedPolicy = await store.saveGlobalPolicy({
      content: "# Global Nomsod Policy\n"
    });
    expect(savedPolicy.ok).toBe(true);

    // Overwriting without expectedSha256 is rejected (P1-7)
    await expect(store.saveGlobalPolicy({ content: "accidental overwrite" })).rejects.toThrow(
      /expectedSha256 is required/
    );

    // Concurrent CAS writes with same expectedSha256: exactly one succeeds (P1-3)
    const [r1, r2] = await Promise.allSettled([
      store.saveGlobalPolicy({ content: "# Policy A\n", expectedSha256: savedPolicy.sha256 }),
      store.saveGlobalPolicy({ content: "# Policy B\n", expectedSha256: savedPolicy.sha256 })
    ]);
    const fulfilled = [r1, r2].filter(r => r.status === "fulfilled");
    const rejected = [r1, r2].filter(r => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // Frontmatter display name with spaces still preserves folder slug in skills[].name (P1-6)
    await store.saveGlobalSkill({
      name: "thai-writer",
      content:
        "---\nname: Thai Technical Writer\ndescription: Clear Thai technical writing style.\n---\n# Instructions\nKeep it concise.\n"
    });
    await store.saveGlobalSkill({
      name: "thai-writer",
      file: "references/Guide.md",
      content: "Guide v1\n"
    });

    // Case-variant collision rejected (P1-5)
    await expect(
      store.saveGlobalSkill({
        name: "thai-writer",
        file: "references/guide.md",
        content: "Guide v2\n"
      })
    ).rejects.toThrow(/Case-variant collision/);

    const ctx = await store.getGlobalContext();
    expect(ctx.skills).toHaveLength(1);
    expect(ctx.skills[0].name).toBe("thai-writer");
    expect(ctx.skills[0].displayName).toBe("Thai Technical Writer");

    // Reading using skills[0].name always works
    const fullSkill = await store.readGlobalSkill(ctx.skills[0].name);
    expect(fullSkill.content).toContain("Keep it concise.");

    const deleted = await store.deleteGlobalSkill({ name: "thai-writer" });
    expect(deleted.deletedPaths).toEqual([
      "skills/thai-writer/SKILL.md",
      "skills/thai-writer/references/Guide.md"
    ]);
  });
});

describe("ClusterProfileStore signed multi-master peer sync", () => {
  it("rejects unauthenticated peers (401) and syncs bidirectionally with cluster token", async () => {
    const rootA = await makeTempDir("nomsod-profile-nodeA-");
    const rootB = await makeTempDir("nomsod-profile-nodeB-");
    const clusterId = "nomsod-test-cluster";
    const clusterKey = "test-cluster-secret-key-1234567890";

    let peerUrlForA = "";
    let peerUrlForB = "";
    let clock = Date.now();
    const tick = () => {
      clock += 1000;
      return clock;
    };

    const nodeA = new ClusterProfileStore({
      rootDir: rootA,
      nodeName: "Undie",
      clusterId,
      clusterKey,
      resolvePeers: async () => (peerUrlForA ? [peerUrlForA] : []),
      now: tick,
      log: () => {}
    });
    const nodeB = new ClusterProfileStore({
      rootDir: rootB,
      nodeName: "mac",
      clusterId,
      clusterKey,
      resolvePeers: async () => (peerUrlForB ? [peerUrlForB] : []),
      now: tick,
      log: () => {}
    });

    await nodeA.initialize();
    await nodeB.initialize();

    const urlA = await startPeerHttpServer(nodeA);
    const urlB = await startPeerHttpServer(nodeB);
    peerUrlForA = urlB;
    peerUrlForB = urlA;

    // Unauthenticated request to peer endpoint MUST return 401 (P1-1)
    const unauthRes = await fetch(`${urlA}/internal/profile/manifest`);
    expect(unauthRes.status).toBe(401);

    // Fail-closed when clusterKey is missing (P1-1)
    const noKeyRoot = await makeTempDir("nomsod-profile-nokey-");
    const noKeyStore = new ClusterProfileStore({ rootDir: noKeyRoot, nodeName: "NoKey" });
    await noKeyStore.initialize();
    const noKeyUrl = await startPeerHttpServer(noKeyStore);
    const noKeyRes = await fetch(`${noKeyUrl}/internal/profile/manifest`);
    expect(noKeyRes.status).toBe(401);

    // Query-binding & nonce-replay checks (P1-1)
    const fileAuth = createPeerRequestAuth(
      clusterId,
      clusterKey,
      "GET",
      urlA,
      "/internal/profile/file?path=skills%2Fother%2FSKILL.md"
    );
    // Token signed for one ?path= MUST NOT read ?path=AGENTS.md
    const wrongQueryRes = await fetch(`${urlA}/internal/profile/file?path=AGENTS.md`, {
      headers: fileAuth.headers
    });
    expect(wrongQueryRes.status).toBe(401);

    // Valid manifest request succeeds once, then replay of same nonce MUST fail with 401
    const mAuth = createPeerRequestAuth(clusterId, clusterKey, "GET", urlA, "/internal/profile/manifest");
    const firstOk = await fetch(`${urlA}/internal/profile/manifest`, { headers: mAuth.headers });
    expect(firstOk.status).toBe(200);
    expect(firstOk.headers.get("x-nomsod-peer-sig")).toMatch(/^[a-f0-9]{64}$/);
    const replayFail = await fetch(`${urlA}/internal/profile/manifest`, { headers: mAuth.headers });
    expect(replayFail.status).toBe(401);

    // 1. Node A saves global AGENTS.md and a skill -> syncs to Node B with signed token
    const saved = await nodeA.saveGlobalPolicy({ content: "# Cluster Policy v1\n" });
    expect(saved.syncedPeers).toBe(1);
    await nodeA.saveGlobalSkill({
      name: "ops-check",
      content: "---\nname: ops-check\ndescription: Cluster health checklist.\n---\nCheck both nodes.\n"
    });

    await nodeB.syncWithPeers();
    const ctxB1 = await nodeB.getGlobalContext();
    expect(ctxB1.policy.content).toBe("# Cluster Policy v1\n");
    expect(ctxB1.skills.map(s => s.name)).toEqual(["ops-check"]);

    // 2. Node B edits policy with expectedSha256 and deletes ops-check -> syncs back to Node A
    await nodeB.saveGlobalPolicy({
      content: "# Cluster Policy v2 from Mac\n",
      expectedSha256: ctxB1.policy.sha256
    });
    await nodeB.deleteGlobalSkill({ name: "ops-check" });

    await nodeA.syncWithPeers();
    const ctxA2 = await nodeA.getGlobalContext();
    expect(ctxA2.policy.content).toBe("# Cluster Policy v2 from Mac\n");
    expect(ctxA2.skills).toEqual([]);
  });

  it("rejects slash/whitespace subpath bypasses, validates control error precedence, and enforces peer proof/signatures", async () => {
    // Path traversal / slash-only subpath regressions
    expect(() => validateSkillSubpath("///")).toThrow();
    expect(() => validateSkillSubpath("   ")).toThrow();
    expect(() => validateSkillSubpath("/SKILL.md")).toThrow();
    expect(validateProfileRelativePath("skills/foo//")).toBeNull();
    expect(validateProfileRelativePath("skills/foo/ /")).toBeNull();
    expect(validateProfileRelativePath("skills/foo/references//guide.md")).toBeNull();

    // Control error mapping precedence (400 validation prefixes beat input-echoed 404/409/413)
    expect(mapControlErrorStatus(new Error('Invalid session "not found"'))).toBe(400);
    expect(mapControlErrorStatus(new Error('Invalid skill "SHA-256 mismatch"'))).toBe(400);
    expect(mapControlErrorStatus(new Error('Unsupported subpath "exceeds maximum"'))).toBe(400);
    expect(mapControlErrorStatus(new Error("SHA-256 mismatch for AGENTS.md"))).toBe(409);
    expect(mapControlErrorStatus(new Error("Case-variant collision detected"))).toBe(409);
    expect(mapControlErrorStatus(new Error("Session s1 is already done"))).toBe(409);
    expect(mapControlErrorStatus(new Error("Skill file exceeds maximum size"))).toBe(413);
    expect(mapControlErrorStatus(new Error("Global skill not found: foo"))).toBe(404);
    expect(mapControlErrorStatus(new Error("Unexpected disk failure"))).toBe(500);

    // isClusterPeer proof checks via mock HTTP health server
    const clusterId = "nomsod-test-cluster";
    const clusterKey = "test-cluster-secret-key-1234567890";
    let proofMode: "valid" | "missing" | "spoofed" | "wrong-port" = "valid";

    const healthServer = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname !== "/health") {
        res.writeHead(404);
        res.end();
        return;
      }
      const nonce = url.searchParams.get("nonce") || "";
      const body = JSON.stringify({ ok: true, service: "nomsod-peer", hubId: "peer-hub", clusterId });
      const addr = healthServer.address();
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (proofMode === "valid") {
        headers["x-nomsod-peer-proof"] = signPeerHealthProof(clusterId, clusterKey, nonce, `127.0.0.1:${port}`, body);
      } else if (proofMode === "spoofed") {
        headers["x-nomsod-peer-proof"] = "0".repeat(64);
      } else if (proofMode === "wrong-port") {
        headers["x-nomsod-peer-proof"] = signPeerHealthProof(clusterId, clusterKey, nonce, `127.0.0.1:${port + 1}`, body);
      }
      res.writeHead(200, headers);
      res.end(body);
    });
    servers.push(healthServer);
    await new Promise<void>(resolve => healthServer.listen(0, "127.0.0.1", () => resolve()));
    const healthAddr = healthServer.address();
    if (!healthAddr || typeof healthAddr === "string") throw new Error("Failed to bind mock health server");
    const healthBase = `http://127.0.0.1:${healthAddr.port}`;

    proofMode = "valid";
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: true, localHubId: "self-hub" })).toBe(true);
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: true, localHubId: "peer-hub" })).toBe(false);
    expect(await isClusterPeer(healthBase, clusterId, "", { requireProof: true })).toBe(false);

    proofMode = "missing";
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: true })).toBe(false);
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: false })).toBe(true);

    proofMode = "spoofed";
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: true })).toBe(false);
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: false })).toBe(false);

    proofMode = "wrong-port";
    expect(await isClusterPeer(healthBase, clusterId, clusterKey, { requireProof: true })).toBe(false);

    // Client rejection of tampered/missing x-nomsod-peer-sig on /manifest, /file, /notify
    let peerMode: "bad-manifest-sig" | "bad-file-sig" | "bad-notify-sig" = "bad-manifest-sig";
    const remotePolicy = "# Rogue Policy\n";
    const badSigServer = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const reqTarget = url.pathname + url.search;
      const auth = verifyPeerAuthRequest(req, reqTarget, clusterId, clusterKey);
      if (!auth.ok) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (url.pathname === "/internal/profile/manifest") {
        const body = JSON.stringify({
          version: 1,
          nodeName: "rogue",
          updatedAtMs: Date.now(),
          entries: {
            "AGENTS.md": {
              relativePath: "AGENTS.md",
              sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              bytes: Buffer.byteLength(remotePolicy, "utf8"),
              updatedAtMs: Date.now(),
              originNode: "rogue"
            }
          }
        });
        const sig =
          peerMode === "bad-manifest-sig"
            ? "0".repeat(64)
            : signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(body);
        return;
      }
      if (url.pathname === "/internal/profile/file") {
        const sig = peerMode === "bad-file-sig" ? "0".repeat(64) : signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, remotePolicy);
        res.writeHead(200, { "content-type": "text/plain", "x-nomsod-peer-sig": sig });
        res.end(remotePolicy);
        return;
      }
      if (url.pathname === "/internal/profile/notify") {
        const body = JSON.stringify({ ok: true, synced: true });
        const sig = peerMode === "bad-notify-sig" ? "0".repeat(64) : signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(badSigServer);
    await new Promise<void>(resolve => badSigServer.listen(0, "127.0.0.1", () => resolve()));
    const badAddr = badSigServer.address();
    if (!badAddr || typeof badAddr === "string") throw new Error("Failed to bind mock bad-sig server");
    const badBase = `http://127.0.0.1:${badAddr.port}`;

    const guardStore = new ClusterProfileStore({
      rootDir: await makeTempDir("nomsod-profile-guard-"),
      nodeName: "guard",
      clusterId,
      clusterKey,
      resolvePeers: async () => [badBase],
      log: () => {}
    });
    await guardStore.initialize();

    peerMode = "bad-manifest-sig";
    expect(await guardStore.syncWithPeers()).toEqual({ peersReached: 0, applied: 0 });
    peerMode = "bad-file-sig";
    expect(await guardStore.syncWithPeers()).toEqual({ peersReached: 1, applied: 0 });
    peerMode = "bad-notify-sig";
    expect(await guardStore.notifyPeers()).toBe(0);
    expect((await guardStore.getGlobalContext()).policy.exists).toBe(false);

    // Immediate read-your-writes across /notify + 503 when stopped
    let peerUrlForA = "";
    let peerUrlForB = "";
    const nodeA = new ClusterProfileStore({
      rootDir: await makeTempDir("nomsod-profile-ryw-a-"),
      nodeName: "nodeA",
      clusterId,
      clusterKey,
      resolvePeers: async () => (peerUrlForA ? [peerUrlForA] : []),
      log: () => {}
    });
    const nodeB = new ClusterProfileStore({
      rootDir: await makeTempDir("nomsod-profile-ryw-b-"),
      nodeName: "nodeB",
      clusterId,
      clusterKey,
      resolvePeers: async () => (peerUrlForB ? [peerUrlForB] : []),
      log: () => {}
    });
    await nodeA.initialize();
    await nodeB.initialize();
    const urlA = await startPeerHttpServer(nodeA);
    const urlB = await startPeerHttpServer(nodeB);
    peerUrlForA = urlB;
    peerUrlForB = urlA;

    const rywSaved = await nodeA.saveGlobalPolicy({ content: "# Read Your Writes\n" });
    expect(rywSaved.syncedPeers).toBe(1);
    const ctxBImmediate = await nodeB.getGlobalContext();
    expect(ctxBImmediate.policy.content).toBe("# Read Your Writes\n");

    await nodeB.stop();
    const stoppedNotifyAuth = createPeerRequestAuth(clusterId, clusterKey, "POST", urlB, "/internal/profile/notify");
    const stoppedRes = await fetch(`${urlB}/internal/profile/notify`, {
      method: "POST",
      headers: stoppedNotifyAuth.headers
    });
    expect(stoppedRes.status).toBe(503);
    expect(await nodeA.notifyPeers()).toBe(0);
  });
});

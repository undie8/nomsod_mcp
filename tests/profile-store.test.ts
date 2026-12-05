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
});

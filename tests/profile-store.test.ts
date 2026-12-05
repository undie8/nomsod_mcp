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
  it("accepts valid skill names and subpaths", () => {
    expect(validateSkillName("My-Skill_01")).toBe("my-skill_01");
    expect(validateSkillSubpath(undefined)).toBe("SKILL.md");
    expect(validateSkillSubpath("references/guide.md")).toBe("references/guide.md");
    expect(validateProfileRelativePath("AGENTS.md")).toBe("AGENTS.md");
    expect(validateProfileRelativePath("skills/deploy-flow/SKILL.md")).toBe("skills/deploy-flow/SKILL.md");
  });

  it("rejects traversal, hidden files, and invalid names", () => {
    expect(() => validateSkillName("../evil")).toThrow();
    expect(() => validateSkillName(".hidden")).toThrow();
    expect(() => validateSkillSubpath("../secrets.txt")).toThrow();
    expect(() => validateSkillSubpath(".env")).toThrow();
    expect(validateProfileRelativePath("../AGENTS.md")).toBeNull();
    expect(validateProfileRelativePath("skills/bad/../SKILL.md")).toBeNull();
    expect(validateProfileRelativePath("other.md")).toBeNull();
  });
});

describe("ClusterProfileStore local operations", () => {
  it("saves, reads, hash-guards, indexes, and deletes global policy and skills", async () => {
    const root = await makeTempDir("nomsod-profile-local-");
    const store = new ClusterProfileStore({ rootDir: root, nodeName: "Undie" });
    await store.initialize();

    const empty = await store.getGlobalContext();
    expect(empty.policy.exists).toBe(false);
    expect(empty.skills).toEqual([]);

    const savedPolicy = await store.saveGlobalPolicy({
      content: "# Global Nomsod Policy\nAlways reply in Thai when asked in Thai.\n"
    });
    expect(savedPolicy.ok).toBe(true);
    expect(savedPolicy.sha256).toHaveLength(64);

    // Hash guard rejects stale sha256
    await expect(
      store.saveGlobalPolicy({
        content: "overwrite",
        expectedSha256: "0".repeat(64)
      })
    ).rejects.toThrow(/SHA-256 mismatch/);

    // Hash guard accepts matching sha256
    const updatedPolicy = await store.saveGlobalPolicy({
      content: "# Global Nomsod Policy v2\n",
      expectedSha256: savedPolicy.sha256
    });
    expect(updatedPolicy.sha256).not.toBe(savedPolicy.sha256);

    const savedSkill = await store.saveGlobalSkill({
      name: "thai-writer",
      content: "---\nname: thai-writer\ndescription: Clear Thai technical writing style.\n---\n# Instructions\nKeep it concise.\n"
    });
    expect(savedSkill.relativePath).toBe("skills/thai-writer/SKILL.md");

    await store.saveGlobalSkill({
      name: "thai-writer",
      file: "references/examples.md",
      content: "Example 1\n"
    });

    const ctx = await store.getGlobalContext();
    expect(ctx.policy.exists).toBe(true);
    expect(ctx.policy.content).toContain("Global Nomsod Policy v2");
    expect(ctx.skills).toHaveLength(1);
    expect(ctx.skills[0].name).toBe("thai-writer");
    expect(ctx.skills[0].description).toBe("Clear Thai technical writing style.");
    expect(ctx.skills[0].files).toEqual(["SKILL.md", "references/examples.md"]);

    const fullSkill = await store.readGlobalSkill("thai-writer");
    expect(fullSkill.content).toContain("Keep it concise.");

    const deleted = await store.deleteGlobalSkill({ name: "thai-writer" });
    expect(deleted.deletedPaths).toEqual([
      "skills/thai-writer/SKILL.md",
      "skills/thai-writer/references/examples.md"
    ]);

    const afterDelete = await store.getGlobalContext();
    expect(afterDelete.skills).toEqual([]);
  });
});

describe("ClusterProfileStore multi-master peer sync", () => {
  it("syncs policies, skills, manual edits, and deletions bidirectionally between nodes", async () => {
    const rootA = await makeTempDir("nomsod-profile-nodeA-");
    const rootB = await makeTempDir("nomsod-profile-nodeB-");

    let peerUrlForA = "";
    let peerUrlForB = "";
    let clock = 1_700_000_000_000;
    const tick = () => {
      clock += 1000;
      return clock;
    };

    const nodeA = new ClusterProfileStore({
      rootDir: rootA,
      nodeName: "Undie",
      resolvePeers: async () => (peerUrlForA ? [peerUrlForA] : []),
      now: tick,
      log: () => {}
    });
    const nodeB = new ClusterProfileStore({
      rootDir: rootB,
      nodeName: "mac",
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

    // 1. Node A saves global AGENTS.md and a skill -> notify triggers Node B to pull
    const saved = await nodeA.saveGlobalPolicy({ content: "# Cluster Policy v1\n" });
    expect(saved.syncedPeers).toBe(1);
    await nodeA.saveGlobalSkill({
      name: "ops-check",
      content: "---\nname: ops-check\ndescription: Cluster health checklist.\n---\nCheck both nodes.\n"
    });

    // Explicitly await sync on B to avoid timing flakes
    await nodeB.syncWithPeers();
    const ctxB1 = await nodeB.getGlobalContext();
    expect(ctxB1.policy.content).toBe("# Cluster Policy v1\n");
    expect(ctxB1.skills.map(s => s.name)).toEqual(["ops-check"]);

    // 2. Node B (without source repo) edits policy and adds a second skill -> syncs back to Node A
    await nodeB.saveGlobalPolicy({ content: "# Cluster Policy v2 from Mac\n" });
    await nodeB.saveGlobalSkill({
      name: "mac-workflow",
      content: "---\nname: mac-workflow\ndescription: Created on Mac.\n---\nWorks everywhere.\n"
    });

    await nodeA.syncWithPeers();
    const ctxA2 = await nodeA.getGlobalContext();
    expect(ctxA2.policy.content).toBe("# Cluster Policy v2 from Mac\n");
    expect(ctxA2.skills.map(s => s.name)).toEqual(["mac-workflow", "ops-check"]);

    // 3. Node B deletes ops-check -> tombstone propagates to Node A
    await nodeB.deleteGlobalSkill({ name: "ops-check" });
    await nodeA.syncWithPeers();
    const ctxA3 = await nodeA.getGlobalContext();
    expect(ctxA3.skills.map(s => s.name)).toEqual(["mac-workflow"]);

    // 4. Manual disk edit on Node A syncs to Node B
    await fs.writeFile(
      path.join(nodeA.profileDir, "AGENTS.md"),
      "# Manually Edited on Undie\n",
      "utf8"
    );
    await nodeB.syncWithPeers();
    const ctxB4 = await nodeB.getGlobalContext();
    expect(ctxB4.policy.content).toBe("# Manually Edited on Undie\n");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProjectContext } from "../src/agent/project-context.js";
import { executeAction } from "../src/agent/actions.js";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";
import type { ComputerHub } from "../src/gateway/hub-client.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-proj-ctx-"));
  tempDirs.push(dir);
  return dir;
}

async function writeFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

function parseSseJsonRpc(raw: string): Record<string, any> {
  const dataLine = raw.split(/\r?\n/).find(line => line.startsWith("data: "));
  if (dataLine) {
    return JSON.parse(dataLine.slice(6));
  }
  return JSON.parse(raw);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Dynamic project context discovery", () => {
  it("resolves Android multi-module root via settings.gradle.kts instead of app submodule", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "settings.gradle.kts"), "rootProject.name = \"MyAndroidApp\"\ninclude(\":app\")\n");
    await writeFile(path.join(root, "AGENTS.md"), "# Android Rules\nUse Kotlin & Gradle wrapper.\n");
    await writeFile(
      path.join(root, ".agents", "skills", "android-build", "SKILL.md"),
      "---\nname: android-build\ndescription: Build and verify Android Gradle modules\n---\n\n# Full body should not be dumped\nStep 1\n"
    );
    await writeFile(path.join(root, "app", "build.gradle.kts"), "plugins { id(\"com.android.application\") }\n");
    const mainActivity = path.join(root, "app", "src", "main", "MainActivity.kt");
    await writeFile(mainActivity, "class MainActivity {}\n");

    const ctx = await getProjectContext({ path: mainActivity });

    expect(ctx.projectRoot).toBe(root);
    expect(ctx.resolvedDir).toBe(path.dirname(mainActivity));
    expect(ctx.rootDetection.matchedBy).toBe("settings.gradle.kts");
    expect(ctx.projectTypes).toContain("android-gradle");
    expect(ctx.projectTypes).toContain("gradle");

    expect(ctx.policies).toHaveLength(1);
    expect(ctx.policies[0].kind).toBe("agents");
    expect(ctx.policies[0].scope).toBe("root");
    expect(ctx.policies[0].content).toContain("Use Kotlin & Gradle wrapper.");

    expect(ctx.skills).toHaveLength(1);
    expect(ctx.skills[0]).toMatchObject({
      name: "android-build",
      description: "Build and verify Android Gradle modules",
      relativePath: ".agents/skills/android-build/SKILL.md",
      sourceDir: ".agents/skills"
    });
    expect(JSON.stringify(ctx.skills)).not.toContain("Full body should not be dumped");
  });

  it("stops at .git boundary, collects nested AGENTS.md, and honors includeNestedPolicies=false", async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, "AGENTS.md"), "# Root Policy\n");
    await writeFile(path.join(root, "packages", "android", "AGENTS.md"), "# Android Package Policy\n");
    await writeFile(path.join(root, "packages", "android", "package.json"), "{\"name\":\"@repo/android\"}\n");
    const targetDir = path.join(root, "packages", "android", "src");
    await fs.mkdir(targetDir, { recursive: true });

    const withNested = await getProjectContext({ path: targetDir });
    expect(withNested.projectRoot).toBe(root);
    expect(withNested.rootDetection.matchedBy).toBe(".git");
    expect(withNested.policies.map(p => [p.scope, p.relativePath])).toEqual([
      ["root", "AGENTS.md"],
      ["nested", "packages/android/AGENTS.md"]
    ]);

    const rootOnly = await getProjectContext({ path: targetDir, includeNestedPolicies: false });
    expect(rootOnly.policies.map(p => p.relativePath)).toEqual(["AGENTS.md"]);
  });

  it("falls back to reading CLAUDE.md when AGENTS.md is absent", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "package.json"), "{\"name\":\"demo\"}\n");
    await writeFile(path.join(root, "CLAUDE.md"), "# Claude Project Rules\nRun vitest.\n");
    await writeFile(path.join(root, ".cursorrules"), "Be concise.\n");

    const ctx = await getProjectContext({ path: root });

    expect(ctx.projectRoot).toBe(root);
    expect(ctx.policies).toHaveLength(2);
    expect(ctx.policies[0].kind).toBe("claude");
    expect(ctx.policies[0].content).toContain("Run vitest.");
    expect(ctx.policies[1].kind).toBe("cursor");
    expect(ctx.policies[1].content).toBeUndefined();
  });

  it("discovers skills across .agents, .claude, and skills dirs with multiline/quoted YAML and ignores non-skill dirs", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "AGENTS.md"), "# Root\n");
    await writeFile(
      path.join(root, ".agents", "skills", "quoted-skill", "SKILL.md"),
      "---\nname: \"quoted-skill\"\ndescription: \"Quoted: description with colon\"\n---\nBody\n"
    );
    await writeFile(
      path.join(root, ".claude", "skills", "multiline-skill", "SKILL.md"),
      "---\nname: multiline-skill\ndescription: >\n  Line one\n  line two\n---\nBody\n"
    );
    await writeFile(
      path.join(root, "skills", "plain-skill", "SKILL.md"),
      "# Heading\nFallback first paragraph line.\n"
    );
    await writeFile(path.join(root, ".agents", "skills", "not-a-skill", "README.md"), "Ignore me\n");

    const ctx = await getProjectContext({ path: root });
    expect(ctx.skills.map(s => s.name)).toEqual([
      "multiline-skill",
      "plain-skill",
      "quoted-skill"
    ]);
    expect(ctx.skills[0].description).toBe("Line one line two");
    expect(ctx.skills[1].description).toBe("Fallback first paragraph line.");
    expect(ctx.skills[2].description).toBe("Quoted: description with colon");
  });

  it("truncates oversized AGENTS.md safely at maxPolicyBytes without breaking Thai UTF-8 text", async () => {
    const root = await makeTempDir();
    const thaiLine = "กฏของโปรเจกต์ภาษาไทยที่ต้องรักษา UTF-8 เสมอ\n";
    const bigPolicy = thaiLine.repeat(100);
    await writeFile(path.join(root, "AGENTS.md"), bigPolicy);

    const ctx = await getProjectContext({ path: root, maxPolicyBytes: 1024 });

    expect(ctx.policies).toHaveLength(1);
    expect(ctx.policies[0].truncated).toBe(true);
    expect(Buffer.byteLength(ctx.policies[0].content ?? "", "utf8")).toBeLessThanOrEqual(1024);
    expect(ctx.policies[0].content).not.toContain("\uFFFD");
  });

  it("detects .agents/sot/sot-index.md and .agents/tasks/in-progress/*.md", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "AGENTS.md"), "# Policy\n");
    const sotPath = path.join(root, ".agents", "sot", "sot-index.md");
    await writeFile(sotPath, "# SOT\n");
    await writeFile(path.join(root, ".agents", "tasks", "in-progress", "TASK-001.md"), "# T1\n");
    await writeFile(path.join(root, ".agents", "tasks", "in-progress", "notes.txt"), "ignore\n");

    const ctx = await getProjectContext({ path: root });

    expect(ctx.sotIndexPath).toBe(sotPath);
    expect(ctx.activeTasks).toEqual([".agents/tasks/in-progress/TASK-001.md"]);
  });

  it("resolves projectRoot even when target path points to a not-yet-created file inside the project", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "AGENTS.md"), "# Root\n");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    const futureFile = path.join(root, "src", "new-dir", "NewClass.kt");

    const ctx = await getProjectContext({ path: futureFile });
    expect(ctx.projectRoot).toBe(root);
    expect(ctx.resolvedDir).toBe(path.join(root, "src"));
  });

  it("reports readError cleanly for UTF-16 AGENTS.md instead of throwing", async () => {
    const root = await makeTempDir();
    const utf16WithBom = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("# UTF16 Policy\n", "utf16le")
    ]);
    await fs.writeFile(path.join(root, "AGENTS.md"), utf16WithBom);

    const ctx = await getProjectContext({ path: root });
    expect(ctx.policies).toHaveLength(1);
    expect(ctx.policies[0].content).toBeUndefined();
    expect(ctx.policies[0].readError).toContain("UTF-16");
  });

  it("executes via action router project.context", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "AGENTS.md"), "# Via Action\n");

    const result = (await executeAction("project.context", { path: root })) as {
      projectRoot: string;
      policies: Array<{ content?: string }>;
    };

    expect(result.projectRoot).toBe(root);
    expect(result.policies[0].content).toContain("Via Action");
  });

  it("advertises get_project_context in MCP initialize instructions and routes tools/call", async () => {
    const mockRequest = vi.fn().mockResolvedValue({
      projectRoot: "/repo",
      policies: [],
      skills: []
    });
    const mockHub: ComputerHub = {
      listDevices: vi.fn().mockReturnValue([]),
      request: mockRequest
    };

    const handler = createNomsodMcpHandler(mockHub);
    try {
      const initRes = await handler.fetch(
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
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test-client", version: "1.0.0" }
            }
          })
        })
      );
      expect(initRes.status).toBe(200);
      const initJson = parseSseJsonRpc(await initRes.text());
      expect(initJson.result.instructions).toContain("get_project_context");

      const callRes = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "get_project_context",
              arguments: {
                deviceId: "dev-1",
                path: "/repo/app/src",
                maxPolicyBytes: 4096
              }
            }
          })
        })
      );
      expect(callRes.status).toBe(200);
      const callJson = parseSseJsonRpc(await callRes.text());
      expect(mockRequest).toHaveBeenCalledWith("dev-1", "project.context", {
        path: "/repo/app/src",
        maxPolicyBytes: 4096,
        includeNestedPolicies: undefined,
        maxSkills: undefined
      });
      const parsedPayload = JSON.parse(callJson.result.content[0].text);
      expect(parsedPayload.projectRoot).toBe("/repo");
    } finally {
      await handler.close();
    }
  });
});

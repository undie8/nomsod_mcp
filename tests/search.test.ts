import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchFiles } from "../src/agent/search-helper.js";

describe("searchFiles", () => {
  it("should find matches in existing codebase files", async () => {
    const result = await searchFiles({
      query: "JobManager",
      path: path.resolve(process.cwd(), "src"),
      pattern: "*.ts"
    });

    expect(result.totalFilesScanned).toBeGreaterThan(0);
    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.matches[0]).toHaveProperty("file");
    expect(result.matches[0]).toHaveProperty("line");
    expect(result.matches[0]).toHaveProperty("column");
    expect(result.matches[0]).toHaveProperty("preview");
    expect(result.matches.some(m => m.preview.includes("JobManager"))).toBe(true);
  });

  it("should respect pattern filtering", async () => {
    const result = await searchFiles({
      query: "version",
      path: path.resolve(process.cwd()),
      pattern: "*.json",
      maxResults: 5
    });

    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.matches.every(m => m.file.endsWith(".json"))).toBe(true);
  });

  it("should respect maxResults limit and set truncated flag", async () => {
    const result = await searchFiles({
      query: "export",
      path: path.resolve(process.cwd(), "src"),
      maxResults: 3
    });

    expect(result.matches.length).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it("should search a single file path directly and support exact filename patterns", async () => {
    const single = await searchFiles({
      query: "createNomsodMcpHandler",
      path: path.resolve(process.cwd(), "src/gateway/mcp.ts")
    });
    expect(single.totalFilesScanned).toBe(1);
    expect(single.matches.length).toBeGreaterThan(0);

    const exactFilter = await searchFiles({
      query: "createNomsodMcpHandler",
      path: path.resolve(process.cwd(), "src/gateway"),
      pattern: "mcp.ts"
    });
    expect(exactFilter.matches.length).toBeGreaterThan(0);
    expect(exactFilter.matches.every(m => path.basename(m.file) === "mcp.ts")).toBe(true);

    await expect(
      searchFiles({
        query: "anything",
        path: path.resolve(process.cwd(), "src/does-not-exist-file.ts")
      })
    ).rejects.toThrow();
  });

  it("skips hidden dirs and target/.venv by default, and finds hidden dirs when includeHidden=true", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-search-hidden-"));
    try {
      await fs.mkdir(path.join(tmpDir, ".agents"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "target"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "visible"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, ".agents", "skill.md"), "UNIQUE_ROUND2_TOKEN\n", "utf8");
      await fs.writeFile(path.join(tmpDir, "target", "build.txt"), "UNIQUE_ROUND2_TOKEN\n", "utf8");
      await fs.writeFile(path.join(tmpDir, "visible", "ok.txt"), "UNIQUE_ROUND2_TOKEN\n", "utf8");

      const defaultRes = await searchFiles({ query: "UNIQUE_ROUND2_TOKEN", path: tmpDir });
      expect(defaultRes.matches.map(m => path.basename(m.file))).toEqual(["ok.txt"]);

      const hiddenRes = await searchFiles({
        query: "UNIQUE_ROUND2_TOKEN",
        path: tmpDir,
        includeHidden: true
      });
      const matchedNames = hiddenRes.matches.map(m => path.basename(m.file)).sort();
      expect(matchedNames).toEqual(["ok.txt", "skill.md"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

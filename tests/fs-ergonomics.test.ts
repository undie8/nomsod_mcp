import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { executeAction } from "../src/agent/actions.js";
import { listFileBackups, restoreFileBackup } from "../src/agent/file-backup.js";

const tempDirs: string[] = [];
const originalBackupDirEnv = process.env.NOMSOD_FILE_BACKUPS_DIR;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (originalBackupDirEnv === undefined) {
    delete process.env.NOMSOD_FILE_BACKUPS_DIR;
  } else {
    process.env.NOMSOD_FILE_BACKUPS_DIR = originalBackupDirEnv;
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("fs.read_multiple", () => {
  it("reads multiple UTF-8 files (including Thai) and reports partial failures without aborting", async () => {
    const dir = await makeTempDir("nomsod-fs-read-multi-");
    const fileA = path.join(dir, "a.txt");
    const thaiFile = path.join(dir, "thai.txt");
    const missingFile = path.join(dir, "missing.txt");
    const subDir = path.join(dir, "nested");

    const textA = "Hello Nomsod\n";
    const textThai = "สวัสดีครับ ทดสอบ UTF-8 ภาษาไทย\n";

    await fs.writeFile(fileA, textA, "utf8");
    await fs.writeFile(thaiFile, textThai, "utf8");
    await fs.mkdir(subDir, { recursive: true });

    const res = (await executeAction("fs.read_multiple", {
      paths: [fileA, thaiFile, missingFile, subDir]
    })) as {
      totalRequested: number;
      succeeded: number;
      failed: number;
      totalBytesReturned: number;
      files: Array<{
        path: string;
        ok: boolean;
        encoding?: string;
        bom?: boolean;
        sha256?: string;
        bytes?: number;
        content?: string;
        error?: string;
      }>;
    };

    const expectedBytes =
      Buffer.byteLength(textA, "utf8") + Buffer.byteLength(textThai, "utf8");

    expect(res.totalRequested).toBe(4);
    expect(res.succeeded).toBe(2);
    expect(res.failed).toBe(2);
    expect(res.totalBytesReturned).toBe(expectedBytes);
    expect(res.files).toHaveLength(4);

    expect(res.files[0]).toMatchObject({
      path: fileA,
      ok: true,
      encoding: "utf-8",
      bom: false,
      bytes: Buffer.byteLength(textA, "utf8"),
      content: textA
    });
    expect(res.files[0].sha256).toMatch(/^[a-f0-9]{64}$/);

    expect(res.files[1]).toMatchObject({
      path: thaiFile,
      ok: true,
      encoding: "utf-8",
      bom: false,
      bytes: Buffer.byteLength(textThai, "utf8"),
      content: textThai
    });

    expect(res.files[2].ok).toBe(false);
    expect(res.files[2].error).toBeTruthy();

    expect(res.files[3].ok).toBe(false);
    expect(res.files[3].error).toMatch(/regular file/i);
  });

  it("enforces maxBytesPerFile and maxTotalBytes budgets per batch", async () => {
    const dir = await makeTempDir("nomsod-fs-read-multi-cap-");
    const tooLarge = path.join(dir, "large.txt");
    const firstOk = path.join(dir, "first.txt");
    const exceedsTotal = path.join(dir, "second.txt");

    await fs.writeFile(tooLarge, "x".repeat(3000), "utf8");
    await fs.writeFile(firstOk, "a".repeat(2500), "utf8");
    await fs.writeFile(exceedsTotal, "b".repeat(2500), "utf8");

    const res = (await executeAction("fs.read_multiple", {
      paths: [tooLarge, firstOk, exceedsTotal],
      maxBytesPerFile: 2600,
      maxTotalBytes: 4096
    })) as {
      totalRequested: number;
      succeeded: number;
      failed: number;
      totalBytesReturned: number;
      files: Array<{
        path: string;
        ok: boolean;
        bytes?: number;
        content?: string;
        error?: string;
      }>;
    };

    expect(res.totalRequested).toBe(3);
    expect(res.succeeded).toBe(1);
    expect(res.failed).toBe(2);
    expect(res.totalBytesReturned).toBe(2500);

    expect(res.files[0]).toMatchObject({ path: tooLarge, ok: false, bytes: 3000 });
    expect(res.files[0].error).toMatch(/maxBytesPerFile/i);

    expect(res.files[1]).toMatchObject({ path: firstOk, ok: true, bytes: 2500 });
    expect(res.files[1].content).toHaveLength(2500);

    expect(res.files[2]).toMatchObject({ path: exceedsTotal, ok: false, bytes: 2500 });
    expect(res.files[2].error).toMatch(/maxTotalBytes/i);
  });
});

describe("fs.stat", () => {
  it("returns metadata for existing file, directory, and exists=false for missing path", async () => {
    const dir = await makeTempDir("nomsod-fs-stat-");
    const file = path.join(dir, "sample.txt");
    const subDir = path.join(dir, "folder");
    const missing = path.join(dir, "does-not-exist.txt");

    await fs.writeFile(file, "12345", "utf8");
    await fs.mkdir(subDir, { recursive: true });

    const fileStat = (await executeAction("fs.stat", { path: file })) as {
      path: string;
      exists: boolean;
      type: string;
      size: number;
      mode: string;
      isSymlink: boolean;
      mtime: string;
      birthtime: string;
    };

    expect(fileStat.path).toBe(path.resolve(file));
    expect(fileStat.exists).toBe(true);
    expect(fileStat.type).toBe("file");
    expect(fileStat.size).toBe(5);
    expect(fileStat.mode).toMatch(/^[0-7]{3}$/);
    expect(fileStat.isSymlink).toBe(false);
    expect(Number.isNaN(Date.parse(fileStat.mtime))).toBe(false);
    expect(Number.isNaN(Date.parse(fileStat.birthtime))).toBe(false);

    const dirStat = (await executeAction("fs.stat", { path: subDir })) as {
      path: string;
      exists: boolean;
      type: string;
      isSymlink: boolean;
    };

    expect(dirStat.path).toBe(path.resolve(subDir));
    expect(dirStat.exists).toBe(true);
    expect(dirStat.type).toBe("directory");
    expect(dirStat.isSymlink).toBe(false);

    const missingStat = (await executeAction("fs.stat", { path: missing })) as {
      path: string;
      exists: boolean;
    };

    expect(missingStat).toEqual({
      path: path.resolve(missing),
      exists: false
    });
  });
});

describe("fs.mkdir", () => {
  it("recursively creates folders with Thai and spaces and is idempotent on second call", async () => {
    const dir = await makeTempDir("nomsod-fs-mkdir-");
    const target = path.join(dir, "โฟลเดอร์ ทดสอบ", "ชั้นใน ภาษาไทย");

    const first = (await executeAction("fs.mkdir", { path: target })) as {
      ok: boolean;
      path: string;
      created: boolean;
    };

    expect(first).toEqual({
      ok: true,
      path: path.resolve(target),
      created: true
    });

    const st = await fs.lstat(target);
    expect(st.isDirectory()).toBe(true);

    const second = (await executeAction("fs.mkdir", { path: target })) as {
      ok: boolean;
      path: string;
      created: boolean;
    };

    expect(second).toEqual({
      ok: true,
      path: path.resolve(target),
      created: false
    });

    const nonRecursiveExisting = (await executeAction("fs.mkdir", {
      path: target,
      recursive: false
    })) as { ok: boolean; path: string; created: boolean };
    expect(nonRecursiveExisting).toEqual({
      ok: true,
      path: path.resolve(target),
      created: false
    });
  });
});

describe("fs.move", () => {
  it("renames a file, rejects overwrite when overwrite=false, and captures restorable backup when overwrite=true", async () => {
    const dir = await makeTempDir("nomsod-fs-move-");
    const backupDir = path.join(dir, "backups");
    process.env.NOMSOD_FILE_BACKUPS_DIR = backupDir;

    const src = path.join(dir, "src.txt");
    const moved = path.join(dir, "moved.txt");
    await fs.writeFile(src, "initial-content", "utf8");

    // 1. Normal rename
    const renameRes = (await executeAction("fs.move", {
      sourcePath: src,
      destinationPath: moved
    })) as {
      ok: boolean;
      sourcePath: string;
      destinationPath: string;
      overwritten: boolean;
      crossDevice: boolean;
      backupId?: string;
    };

    expect(renameRes).toEqual({
      ok: true,
      sourcePath: path.resolve(src),
      destinationPath: path.resolve(moved),
      overwritten: false,
      crossDevice: false
    });
    expect(await fs.readFile(moved, "utf8")).toBe("initial-content");
    await expect(fs.lstat(src)).rejects.toThrow();

    // 2. Reject overwrite when overwrite=false (default)
    const replacement = path.join(dir, "replacement.txt");
    await fs.writeFile(replacement, "updated-content", "utf8");

    await expect(
      executeAction("fs.move", {
        sourcePath: replacement,
        destinationPath: moved,
        overwrite: false
      })
    ).rejects.toThrow(/Destination already exists/i);

    expect(await fs.readFile(moved, "utf8")).toBe("initial-content");
    expect(await fs.readFile(replacement, "utf8")).toBe("updated-content");

    // 3. Overwrite with overwrite=true captures backup before replacing
    const overwriteRes = (await executeAction("fs.move", {
      sourcePath: replacement,
      destinationPath: moved,
      overwrite: true
    })) as {
      ok: boolean;
      sourcePath: string;
      destinationPath: string;
      overwritten: boolean;
      crossDevice: boolean;
      backupId?: string;
    };

    expect(overwriteRes.ok).toBe(true);
    expect(overwriteRes.overwritten).toBe(true);
    expect(overwriteRes.crossDevice).toBe(false);
    expect(typeof overwriteRes.backupId).toBe("string");
    expect(overwriteRes.backupId!.length).toBeGreaterThan(0);

    expect(await fs.readFile(moved, "utf8")).toBe("updated-content");
    await expect(fs.lstat(replacement)).rejects.toThrow();

    const listed = await listFileBackups({ path: moved, backupDir });
    expect(listed.backups.some(b => b.backupId === overwriteRes.backupId)).toBe(true);

    const restored = await restoreFileBackup(overwriteRes.backupId!, { backupDir });
    expect(restored.ok).toBe(true);
    expect(await fs.readFile(moved, "utf8")).toBe("initial-content");
  });

  it("supports case-only rename with overwrite=false and refuses to overwrite an existing directory", async () => {
    const dir = await makeTempDir("nomsod-fs-move-edge-");
    const lowerPath = path.join(dir, "casefile.txt");
    const upperPath = path.join(dir, "CaseFile.txt");
    await fs.writeFile(lowerPath, "case-rename-body", "utf8");

    const caseRes = (await executeAction("fs.move", {
      sourcePath: lowerPath,
      destinationPath: upperPath,
      overwrite: false
    })) as { ok: boolean; overwritten: boolean; backupId?: string };

    expect(caseRes.ok).toBe(true);
    expect(caseRes.overwritten).toBe(false);
    expect(caseRes.backupId).toBeUndefined();
    expect(await fs.readFile(upperPath, "utf8")).toBe("case-rename-body");

    const existingDir = path.join(dir, "existing-dir");
    await fs.mkdir(existingDir, { recursive: true });
    await expect(
      executeAction("fs.move", {
        sourcePath: upperPath,
        destinationPath: existingDir,
        overwrite: true
      })
    ).rejects.toThrow(/existing directory/i);
  });
});

describe("fs.read maxBytes, fs.read_range allowLossyUtf8, and fs.list pagination", () => {
  it("enforces maxBytes on fs.read and supports allowLossyUtf8 on fs.read_range", async () => {
    const dir = await makeTempDir("nomsod-fs-r2-");
    const bigFile = path.join(dir, "big.txt");
    await fs.writeFile(bigFile, "x".repeat(4096), "utf8");

    await expect(
      executeAction("fs.read", { path: bigFile, maxBytes: 1024 })
    ).rejects.toThrow(/read_text_range/i);

    const lossyFile = path.join(dir, "mixed.log");
    await fs.writeFile(
      lossyFile,
      Buffer.concat([
        Buffer.from("line1 ok\n", "utf8"),
        Buffer.from([0x6c, 0x69, 0x6e, 0x65, 0x32, 0x20, 0xff, 0x0a]),
        Buffer.from("line3 end\n", "utf8")
      ])
    );

    await expect(
      executeAction("fs.read_range", { path: lossyFile, startLine: 1, maxLines: 10 })
    ).rejects.toThrow(/UTF-8/i);

    const lossyRes = (await executeAction("fs.read_range", {
      path: lossyFile,
      startLine: 1,
      maxLines: 10,
      allowLossyUtf8: true
    })) as { totalLines: number; lossyUtf8?: boolean; lines: Array<{ line: number; text: string }> };

    expect(lossyRes.lossyUtf8).toBe(true);
    expect(lossyRes.totalLines).toBeGreaterThanOrEqual(3);
    expect(lossyRes.lines[0].text).toBe("line1 ok");
    expect(lossyRes.lines[1].text).toContain("line2 ");
  });

  it("returns deterministically sorted, pattern-filtered, paginated entries from fs.list", async () => {
    const dir = await makeTempDir("nomsod-fs-list-");
    for (const name of ["z-item.ts", "a-item.ts", "m-item.ts", "b-other.md"]) {
      await fs.writeFile(path.join(dir, name), name, "utf8");
    }

    const page = (await executeAction("fs.list", {
      path: dir,
      pattern: "item",
      limit: 2,
      offset: 1
    })) as Array<{ name: string; type: string }>;

    expect(page.map(e => e.name)).toEqual(["m-item.ts", "z-item.ts"]);
    expect(page.every(e => e.type === "file")).toBe(true);
  });
});

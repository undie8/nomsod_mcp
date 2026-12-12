import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeAction } from "../src/agent/actions.js";
import { DEFAULT_MAX_FILE_SIZE, searchFiles } from "../src/agent/search-helper.js";
import { prepareShellInvocation, runShellCommand, truncateShellOutput } from "../src/agent/shell-helper.js";
import { readUtf8TextFile } from "../src/shared/text-codec.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("shell-helper and Windows long PowerShell scripts", () => {
  it("uses -EncodedCommand for short commands and temp -File script with UTF-8 BOM for long commands", async () => {
    const shortInv = await prepareShellInvocation({
      command: "Write-Output 'ok'",
      platform: "win32",
      requestedShell: "powershell"
    });
    expect(shortInv.executable).toBe("powershell.exe");
    expect(shortInv.usedTempScript).toBe(false);
    expect(shortInv.args).toContain("-EncodedCommand");
    await shortInv.cleanup();

    const longBody = Array.from({ length: 200 }, (_, i) => `# line ${i} ทดสอบภาษาไทย`).join("\n") + "\nWrite-Output 'LONG_OK'";
    const longInv = await prepareShellInvocation({
      command: longBody,
      platform: "win32",
      requestedShell: "powershell",
      maxEncodedChars: 512
    });
    expect(longInv.executable).toBe("powershell.exe");
    expect(longInv.usedTempScript).toBe(true);
    const fileFlagIdx = longInv.args.indexOf("-File");
    expect(fileFlagIdx).toBeGreaterThan(-1);
    const scriptPath = longInv.args[fileFlagIdx + 1];
    const rawBytes = await fs.readFile(scriptPath);
    // Verify UTF-8 BOM prefix so Windows PowerShell 5.1 reads Thai/UTF-8 cleanly
    expect(rawBytes[0]).toBe(0xef);
    expect(rawBytes[1]).toBe(0xbb);
    expect(rawBytes[2]).toBe(0xbf);
    expect(rawBytes.subarray(3).toString("utf8")).toContain("ทดสอบภาษาไทย");

    await longInv.cleanup();
    await expect(fs.access(scriptPath)).rejects.toThrow();
  });

  it("executes a >10KB PowerShell script with Thai output without ENAMETOOLONG on Windows", async () => {
    if (process.platform !== "win32") return;

    const padding = Array.from({ length: 300 }, (_, i) => `# padding_comment_${i}_abcdefghijklmnopqrstuvwxyz`).join("\n");
    const command = `${padding}\nWrite-Output 'สวัสดี_LONG_SCRIPT_OK'`;
    const result = (await executeAction("shell.exec", { command })) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      shell: string;
    };

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("สวัสดี_LONG_SCRIPT_OK");
  });

  it("caps oversized stdout/stderr output via truncateShellOutput and shell.exec maxOutputChars", async () => {
    const shortRes = truncateShellOutput("hello world", 1024);
    expect(shortRes.truncated).toBe(false);
    expect(shortRes.text).toBe("hello world");
    expect(shortRes.totalChars).toBe(11);

    const bigText = "HEAD_MARKER_" + "x".repeat(5_000) + "_TAIL_MARKER";
    const capRes = truncateShellOutput(bigText, 1_024);
    expect(capRes.truncated).toBe(true);
    expect(capRes.totalChars).toBe(bigText.length);
    expect(capRes.text).toContain("HEAD_MARKER_");
    expect(capRes.text).toContain("_TAIL_MARKER");
    expect(capRes.text).toContain("output truncated");
    expect(capRes.text.length).toBeLessThan(2_000);

    const cmd = process.platform === "win32"
      ? "Write-Output ('START_' + ('A' * 3000) + '_END')"
      : "python3 -c \"print('START_' + 'A' * 3000 + '_END')\"";
    const execRes = (await executeAction("shell.exec", {
      command: cmd,
      maxOutputChars: 1024
    })) as {
      exitCode: number;
      stdout: string;
      stdoutTruncated?: boolean;
      stdoutTotalChars?: number;
    };
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdoutTruncated).toBe(true);
    expect(execRes.stdoutTotalChars).toBeGreaterThan(3000);
    expect(execRes.stdout).toContain("START_");
    expect(execRes.stdout).toContain("_END");
    expect(execRes.stdout).toContain("output truncated");
  });

  it("preserves partial stdout on timeout, reports maxBufferExceeded cleanly, and avoids CLIXML on Windows PowerShell errors", async () => {
    const timeoutCmd = process.platform === "win32"
      ? "Write-Output 'BEFORE_TIMEOUT_MARKER'; Start-Sleep -Seconds 5"
      : "echo BEFORE_TIMEOUT_MARKER; sleep 5";
    const timedOutRes = (await executeAction("shell.exec", {
      command: timeoutCmd,
      timeoutMs: 1200
    })) as {
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut?: boolean;
    };
    expect(timedOutRes.timedOut).toBe(true);
    expect(timedOutRes.exitCode).not.toBe(0);
    expect(timedOutRes.stdout).toContain("BEFORE_TIMEOUT_MARKER");
    expect(timedOutRes.stderr.length).toBeGreaterThan(0);

    const overflowRes = await runShellCommand({
      executable: process.execPath,
      args: ["-e", "process.stdout.write('A'.repeat(20000))"],
      timeoutMs: 10_000,
      maxBufferBytes: 4096
    });
    expect(overflowRes.maxBufferExceeded).toBe(true);
    expect(overflowRes.exitCode).not.toBe(0);
    expect(overflowRes.stderr).toMatch(/maxBuffer/i);

    if (process.platform === "win32") {
      const errRes = (await executeAction("shell.exec", {
        command: "Write-Error 'TEST_CLEAN_STDERR'; exit 1"
      })) as { exitCode: number; stderr: string };
      expect(errRes.exitCode).not.toBe(0);
      expect(errRes.stderr).toContain("TEST_CLEAN_STDERR");
      expect(errRes.stderr).not.toContain("#< CLIXML");
    }
  });
});

describe("fs.patch CRLF/LF tolerance", () => {
  it("patches a CRLF file when oldText/newText use LF and preserves CRLF line endings", async () => {
    const dir = await makeTempDir("nomsod-patch-crlf-");
    const filePath = path.join(dir, "sample.ts");
    await fs.writeFile(filePath, "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n", "utf8");

    const before = await readUtf8TextFile(filePath);
    const patchResult = (await executeAction("fs.patch", {
      path: filePath,
      expectedSha256: before.sha256,
      replacements: [
        {
          oldText: "const a = 1;\nconst b = 2;",
          newText: "const a = 10;\nconst b = 20;"
        }
      ]
    })) as { replacementsApplied: number; lineEndingNormalized?: boolean };

    expect(patchResult.replacementsApplied).toBe(1);
    expect(patchResult.lineEndingNormalized).toBe(true);

    const after = await fs.readFile(filePath, "utf8");
    expect(after).toBe("const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n");
  });

  it("patches an LF file when oldText/newText use CRLF and preserves LF line endings", async () => {
    const dir = await makeTempDir("nomsod-patch-lf-");
    const filePath = path.join(dir, "sample.ts");
    await fs.writeFile(filePath, "line1\nline2\nline3\n", "utf8");

    const before = await readUtf8TextFile(filePath);
    const patchResult = (await executeAction("fs.patch", {
      path: filePath,
      expectedSha256: before.sha256,
      replacements: [
        {
          oldText: "line1\r\nline2",
          newText: "LINE_1\r\nLINE_2"
        }
      ]
    })) as { replacementsApplied: number; lineEndingNormalized?: boolean };

    expect(patchResult.replacementsApplied).toBe(1);
    expect(patchResult.lineEndingNormalized).toBe(true);

    const after = await fs.readFile(filePath, "utf8");
    expect(after).toBe("LINE_1\nLINE_2\nline3\n");
  });
});

describe("searchFiles large-file visibility", () => {
  it("reports skippedLargeFileCount and skippedLargeFiles when files exceed the size limit", async () => {
    const dir = await makeTempDir("nomsod-search-large-");
    const smallPath = path.join(dir, "small.txt");
    const largePath = path.join(dir, "huge.txt");

    await fs.writeFile(smallPath, "needle_in_small_file\n", "utf8");
    // Create a file just over DEFAULT_MAX_FILE_SIZE (10MB)
    await fs.writeFile(largePath, Buffer.alloc(DEFAULT_MAX_FILE_SIZE + 1024, "a"));

    const result = await searchFiles({
      query: "needle_in_small_file",
      path: dir
    });

    expect(result.matches.length).toBe(1);
    expect(result.skippedLargeFileCount).toBe(1);
    expect(result.skippedLargeFiles).toEqual(["huge.txt"]);
    expect(result.maxFileSizeBytes).toBe(DEFAULT_MAX_FILE_SIZE);
  });
});

describe("agent Guardian/Worker shell routing boundary", () => {
  it("routes shell.exec through the replaceable worker while keeping async job.* methods in Guardian", async () => {
    const mainSource =
      (await fs.readFile(path.resolve(process.cwd(), "src/agent/main.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve(process.cwd(), "src/agent/agent-guardian-helpers.ts"), "utf8"));
    expect(mainSource).not.toContain('if (request.method === "shell.exec")');
    expect(mainSource).toContain('if (request.method === "job.start")');
    expect(mainSource).toContain('if (request.method === "job.list")');
    expect(mainSource).toContain('workerManager.execute(request.method, request.params, workerTimeoutMs)');
  });
});

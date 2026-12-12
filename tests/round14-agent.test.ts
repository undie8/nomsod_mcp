import { EventEmitter } from "node:events";
import { promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeAction } from "../src/agent/actions.js";
import { BrowserManager } from "../src/agent/browser-manager.js";
import { CuaDriverManager } from "../src/agent/cua-helper.js";
import { captureFileBackup, restoreFileBackup } from "../src/agent/file-backup.js";
import { assertSafeSystemWritePath } from "../src/agent/file-safety-and-lint.js";
import { JobManager } from "../src/agent/job-manager.js";
import { writeUtf8TextFile } from "../src/shared/text-codec.js";

async function tryCreateSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath);
    return true;
  } catch (err: any) {
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

describe("Round 14 Slice C — Agent, Worker, Browser, CUA & Updater", () => {
  it("1. guards restoreFileBackup against symlinks, directories, and sensitive system paths while allowing binary backups", async () => {
    expect(() => assertSafeSystemWritePath("/etc/hosts")).toThrow(/sensitive system/i);
    expect(() => assertSafeSystemWritePath("/var/run/docker.sock")).toThrow(/sensitive system/i);
    expect(() => assertSafeSystemWritePath("C:\\Windows\\System32\\drivers\\etc\\hosts")).toThrow(
      /sensitive system/i
    );
    // Binary/backup extensions are allowed by assertSafeSystemWritePath (unlike assertSafeTextWriteTarget)
    expect(() => assertSafeSystemWritePath(path.join(os.tmpdir(), "archive.bin"))).not.toThrow();
    expect(() => assertSafeSystemWritePath(path.join(os.tmpdir(), "image.png"))).not.toThrow();

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r14-restore-"));
    const backupDir = path.join(tmpDir, "backups");
    try {
      const binFile = path.join(tmpDir, "sample.bin");
      const originalBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
      await fs.writeFile(binFile, originalBytes);

      const entry = await captureFileBackup(binFile, "fs.write", { backupDir });
      expect(entry).not.toBeNull();

      // Restoring to sensitive system path must fail before touching filesystem
      await expect(
        restoreFileBackup(entry!.backupId, { targetPath: "/etc/hosts", backupDir })
      ).rejects.toThrow(/sensitive system/i);

      // Restoring to a directory must fail
      const subDir = path.join(tmpDir, "subdir");
      await fs.mkdir(subDir);
      await expect(
        restoreFileBackup(entry!.backupId, { targetPath: subDir, backupDir })
      ).rejects.toThrow(/symlink or directory/i);

      // Restoring to a symlink must fail (real symlink when permitted, or lstat spy on unprivileged Windows)
      const realTarget = path.join(tmpDir, "real-target.bin");
      await fs.writeFile(realTarget, Buffer.from("untouched"));
      const symTarget = path.join(tmpDir, "link-target.bin");
      const createdSym = await tryCreateSymlink(realTarget, symTarget);
      if (createdSym) {
        await expect(
          restoreFileBackup(entry!.backupId, { targetPath: symTarget, backupDir })
        ).rejects.toThrow(/symlink or directory/i);
        expect((await fs.readFile(realTarget)).toString("utf8")).toBe("untouched");
      } else {
        const origLstat = fs.lstat.bind(fs);
        const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (p: any, ...rest: any[]) => {
          if (path.resolve(String(p)) === path.resolve(symTarget)) {
            return {
              isSymbolicLink: () => true,
              isDirectory: () => false,
              isFile: () => false,
              mode: 0o120777
            } as unknown as Stats;
          }
          return (origLstat as any)(p, ...rest);
        });
        try {
          await expect(
            restoreFileBackup(entry!.backupId, { targetPath: symTarget, backupDir })
          ).rejects.toThrow(/symlink or directory/i);
        } finally {
          lstatSpy.mockRestore();
        }
      }

      // Restoring a legitimate binary file succeeds
      await fs.writeFile(binFile, Buffer.from([0xaa, 0xbb]));
      const restored = await restoreFileBackup(entry!.backupId, { backupDir });
      expect(restored.ok).toBe(true);
      expect(await fs.readFile(binFile)).toEqual(originalBytes);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. detects dangling symlinks in fs.write and rejects symlinks / preserves POSIX mode in writeUtf8TextFile", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r14-write-"));
    try {
      const missingTarget = path.join(tmpDir, "does-not-exist.txt");
      const danglingLink = path.join(tmpDir, "dangling.txt");
      const createdSym = await tryCreateSymlink(missingTarget, danglingLink);

      if (createdSym) {
        await expect(
          executeAction("fs.write", { path: danglingLink, content: "should-not-follow" })
        ).rejects.toThrow(/symlink or directory/i);
        await expect(fs.lstat(missingTarget)).rejects.toThrow();
        await expect(writeUtf8TextFile(danglingLink, "nope")).rejects.toThrow(/symlink/i);
      } else {
        const origLstat = fs.lstat.bind(fs);
        const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (p: any, ...rest: any[]) => {
          if (path.resolve(String(p)) === path.resolve(danglingLink)) {
            return {
              isSymbolicLink: () => true,
              isDirectory: () => false,
              isFile: () => false,
              mode: 0o120777
            } as unknown as Stats;
          }
          return (origLstat as any)(p, ...rest);
        });
        try {
          await expect(
            executeAction("fs.write", { path: danglingLink, content: "should-not-follow" })
          ).rejects.toThrow(/symlink or directory/i);
          await expect(writeUtf8TextFile(danglingLink, "nope")).rejects.toThrow(/symlink/i);
        } finally {
          lstatSpy.mockRestore();
        }
      }

      const dirTarget = path.join(tmpDir, "dir-target");
      await fs.mkdir(dirTarget);
      await expect(writeUtf8TextFile(dirTarget, "nope")).rejects.toThrow(/directory/i);

      // Normal write and mode preservation
      const scriptFile = path.join(tmpDir, "run.sh");
      await fs.writeFile(scriptFile, "#!/bin/sh\necho old\n", { mode: 0o755 });
      if (process.platform !== "win32") {
        await fs.chmod(scriptFile, 0o755);
      }
      const written = await writeUtf8TextFile(scriptFile, "#!/bin/sh\necho new\n");
      expect(written.bom).toBe(false);
      expect(await fs.readFile(scriptFile, "utf8")).toBe("#!/bin/sh\necho new\n");
      if (process.platform !== "win32") {
        const st = await fs.lstat(scriptFile);
        expect(st.mode & 0o777).toBe(0o755);

        const envFile = path.join(tmpDir, ".env.test");
        await fs.writeFile(envFile, "SECRET=1\n", { mode: 0o600 });
        await fs.chmod(envFile, 0o600);
        await writeUtf8TextFile(envFile, "SECRET=2\n");
        const envStat = await fs.lstat(envFile);
        expect(envStat.mode & 0o777).toBe(0o600);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("3. keeps POSIX -pid SIGKILL escalation active past leader exit in JobManager and UpstreamMcpManager", async () => {
    const jobMgrSrc = await fs.readFile(path.resolve("src/agent/job-manager.ts"), "utf8");
    expect(jobMgrSrc).toContain("process.kill(-pid, 0)");
    expect(jobMgrSrc).toContain('process.kill(-pid, "SIGKILL")');
    expect(jobMgrSrc).not.toContain('proc?.once("exit", () => clearTimeout(killTimer))');

    const upstreamSrc = await fs.readFile(path.resolve("src/agent/upstream-mcp-client.ts"), "utf8");
    expect(upstreamSrc).toContain("process.kill(-pid, 0)");
    expect(upstreamSrc).toContain('process.kill(-pid, "SIGKILL")');
    expect(upstreamSrc).not.toContain('session.child.once("exit", () => clearTimeout(killTimer))');
  });

  it("4. uses cross-platform process-tree force-kill and post-kill exit confirmation in worker-manager", async () => {
    const workerSrc = await fs.readFile(path.resolve("src/agent/worker-manager.ts"), "utf8");
    expect(workerSrc).toContain('detached: process.platform !== "win32"');
    expect(workerSrc).toContain('execFileAsync("taskkill", ["/pid", String(pid), "/t", "/f"]');
    expect(workerSrc).toContain('process.kill(-pid, "SIGKILL")');
    expect(workerSrc).toContain("await this.forceKillWorkerTree(w);");
    expect(workerSrc).toContain("await this.waitForWorkerExit(w, 2_000);");
    expect(workerSrc).not.toContain('.process.kill("SIGKILL")');
  });

  it("5. uses Global mutex with Local fallback, live PID lock check, and full release backup/rollback in update.ps1", async () => {
    const ps1 = await fs.readFile(path.resolve("scripts/windows/update.ps1"), "utf8");
    expect(ps1).toContain("Global\\NomsodMcpUpdater");
    expect(ps1).toContain("UnauthorizedAccessException");
    expect(ps1).toContain("Local\\NomsodMcpUpdater");
    expect(ps1).toContain("Get-Process -Id $lockPid");
    expect(ps1).toContain("$releaseEntries");
    expect(ps1).toContain("/MIR");
    expect(ps1).toContain("$backedUpDirs");
    expect(ps1).toContain("$backedUpFiles");
  });

  it("6. settles JobManager.executeSync promptly after timeout even if a grandchild inherits stdio", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r14-job-"));
    const pidFile = path.join(tmpDir, "grandchild.pid");
    const helperScript = path.join(tmpDir, "spawn-grandchild.cjs");
    try {
      await fs.writeFile(
        helperScript,
        [
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "inherit", detached: true });',
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
          "child.unref();",
          "setTimeout(() => {}, 15000);"
        ].join("\n"),
        "utf8"
      );

      const manager = new JobManager();
      const startedAt = Date.now();
      const res = await manager.executeSync({
        command: `node ${JSON.stringify(helperScript)}`,
        timeoutMs: 400
      });
      const elapsedMs = Date.now() - startedAt;

      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toMatch(/timed out/i);
      expect(elapsedMs).toBeLessThan(8_000);
    } finally {
      try {
        const rawPid = (await fs.readFile(pidFile, "utf8")).trim();
        const gcPid = Number(rawPid);
        if (Number.isInteger(gcPid) && gcPid > 0) {
          try { process.kill(gcPid, "SIGKILL"); } catch {}
        }
      } catch {}
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("7. rejects pending CDP requests on closeCurrentWs and serializes ensureBrowser/connect via launchPromise", async () => {
    const mgr = new BrowserManager() as any;

    // 7a. closeCurrentWs rejects and clears in-flight pendingRequests immediately
    const wsCloseSpy = vi.fn();
    mgr.ws = { close: wsCloseSpy };
    let rejectedErr: Error | null = null;
    const timer = setTimeout(() => {}, 30_000);
    const pendingPromise = new Promise<void>((_resolve, reject) => {
      mgr.pendingRequests.set(42, {
        resolve: () => {},
        reject: (err: Error) => {
          rejectedErr = err;
          reject(err);
        },
        timer,
        method: "Runtime.evaluate"
      });
    });

    mgr.closeCurrentWs("Socket replaced");
    await expect(pendingPromise).rejects.toThrow(/Socket replaced.*Runtime\.evaluate/i);
    expect(rejectedErr).not.toBeNull();
    expect(mgr.pendingRequests.size).toBe(0);
    expect(wsCloseSpy).toHaveBeenCalledTimes(1);

    // 7b. connect() waits on an in-flight launchPromise instead of overlapping
    let releaseFirst!: () => void;
    const firstLock = new Promise<void>(resolve => {
      releaseFirst = () => {
        if (mgr.launchPromise === firstLock) {
          mgr.launchPromise = null;
        }
        resolve();
      };
    });
    mgr.launchPromise = firstLock;

    const order: string[] = [];
    mgr.targets = vi.fn(async () => {
      order.push("connect:targets");
      return [];
    });

    const connectCall = mgr.connect({ port: 9222 }).catch((err: Error) => err);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(order).toEqual([]);

    order.push("first:release");
    releaseFirst();
    const err = await connectCall;
    expect(err).toBeInstanceOf(Error);
    expect(order).toEqual(["first:release", "connect:targets"]);

    const browserSrc = await fs.readFile(path.resolve("src/agent/browser-manager.ts"), "utf8");
    expect(browserSrc).toContain("while (this.launchPromise || this.closePromise)");
  });

  it("8. computes alreadyExited from exitCode/signalCode (not child.killed) and uses taskkill /t /f on Windows in CuaDriverManager.close()", async () => {
    const cuaSrc =
      (await fs.readFile(path.resolve("src/agent/cua-helper.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve("src/agent/cua-process-utils.ts"), "utf8"));
    expect(cuaSrc).toContain("const alreadyExited = child.exitCode !== null || child.signalCode !== null;");
    expect(cuaSrc).toContain('"/pid", String(child.pid), "/t", "/f"');

    // Mock child with killed=true but exitCode=null and signalCode=null:
    // close() must NOT treat it as already exited and must wait for "exit"
    const mgr = new CuaDriverManager({ enabled: true }) as any;
    const fakeChild = new EventEmitter() as any;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.killed = true;
    fakeChild.pid = 999999;
    fakeChild.stdin = new EventEmitter();
    fakeChild.stdin.end = vi.fn();
    fakeChild.stdout = new EventEmitter();
    fakeChild.stderr = new EventEmitter();
    fakeChild.kill = vi.fn();
    mgr.child = fakeChild;

    let closeResolved = false;
    const closePromise = mgr.close().then(() => {
      closeResolved = true;
    });

    await new Promise(resolve => setTimeout(resolve, 30));
    expect(closeResolved).toBe(false);
    expect(fakeChild.stdin.end).toHaveBeenCalledTimes(1);

    fakeChild.exitCode = 0;
    fakeChild.emit("exit", 0, null);
    await closePromise;
    expect(closeResolved).toBe(true);

    // Mock child with signalCode="SIGTERM" IS treated as alreadyExited and returns immediately
    const fakeSignaled = new EventEmitter() as any;
    fakeSignaled.exitCode = null;
    fakeSignaled.signalCode = "SIGTERM";
    fakeSignaled.killed = true;
    fakeSignaled.stdin = new EventEmitter();
    fakeSignaled.stdin.end = vi.fn();
    fakeSignaled.stdout = new EventEmitter();
    fakeSignaled.stderr = new EventEmitter();
    mgr.child = fakeSignaled;

    await mgr.close();
    expect(fakeSignaled.stdin.end).not.toHaveBeenCalled();
  });
});

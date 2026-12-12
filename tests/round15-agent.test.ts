import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { executeAction } from "../src/agent/actions.js";
import { BrowserManager } from "../src/agent/browser-manager.js";
import { desktopClick } from "../src/agent/desktop-helper.js";
import { captureFileBackup } from "../src/agent/file-backup.js";
import {
  assertSafeSystemWritePath,
  assertSafeTextWriteTarget
} from "../src/agent/file-safety-and-lint.js";
import { captureScreenshot } from "../src/agent/visual-helper.js";
import { AgentWorkerManager } from "../src/agent/worker-manager.js";
import { loadIdentity, saveIdentity } from "../src/shared/identity.js";

const execFileAsync = promisify(execFile);

describe("Round 15 Slice C — Agent, Worker, Browser, CUA, File Safety & Updaters", () => {
  it("1. blocks sensitive system paths in fs.write_chunk, fs.write_binary, and fs.move (both src and dst)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r15-actions-"));
    try {
      const safeFile = path.join(tmpDir, "safe.bin");
      await fs.writeFile(safeFile, Buffer.from("hello"));

      await expect(
        executeAction("fs.write_chunk", {
          path: "/etc/hosts",
          tempId: "abcd1234efgh",
          offset: 0,
          totalBytes: 4,
          dataBase64: Buffer.from("test").toString("base64"),
          finalize: true
        })
      ).rejects.toThrow(/sensitive system/i);

      await expect(
        executeAction("fs.write_chunk", {
          path: "C:\\Windows\\System32\\drivers\\etc\\hosts",
          tempId: "abcd1234efgh",
          offset: 0,
          totalBytes: 4,
          dataBase64: Buffer.from("test").toString("base64"),
          finalize: true
        })
      ).rejects.toThrow(/sensitive system/i);

      await expect(
        executeAction("fs.write_binary", {
          path: "/etc/passwd",
          contentBase64: Buffer.from("nope").toString("base64")
        })
      ).rejects.toThrow(/sensitive system/i);

      await expect(
        executeAction("fs.write_binary", {
          path: "\\\\.\\PhysicalDrive0",
          contentBase64: Buffer.from("nope").toString("base64")
        })
      ).rejects.toThrow(/raw Windows device/i);

      // fs.move blocks sensitive destination
      await expect(
        executeAction("fs.move", {
          sourcePath: safeFile,
          destinationPath: "/etc/hosts",
          overwrite: true
        })
      ).rejects.toThrow(/sensitive system/i);

      // fs.move blocks sensitive source
      await expect(
        executeAction("fs.move", {
          sourcePath: "C:\\Windows\\SysWOW64\\config\\SAM",
          destinationPath: path.join(tmpDir, "stolen-sam"),
          overwrite: true
        })
      ).rejects.toThrow(/sensitive system/i);

      // Safe file was untouched
      expect((await fs.readFile(safeFile)).toString("utf8")).toBe("hello");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. strips \\\\?\\ and \\\\.\\ prefixes, rejects raw device paths, and blocks SysWOW64 in file-safety-and-lint", () => {
    // Raw Windows device namespace paths
    expect(() => assertSafeSystemWritePath("\\\\.\\PhysicalDrive0")).toThrow(/raw Windows device/i);
    expect(() => assertSafeSystemWritePath("\\\\?\\PhysicalDrive0")).toThrow(/raw Windows device/i);
    expect(() => assertSafeSystemWritePath("\\\\.\\GLOBALROOT\\Device\\HarddiskVolume1")).toThrow(
      /raw Windows device/i
    );
    expect(() => assertSafeSystemWritePath("//./PhysicalDrive1")).toThrow(/raw Windows device/i);
    expect(() => assertSafeTextWriteTarget("\\\\.\\PhysicalDrive0")).toThrow(/raw Windows device/i);

    // Extended/device prefix wrapping sensitive system paths
    expect(() => assertSafeSystemWritePath("\\\\.\\C:\\Windows\\System32\\drivers\\etc\\hosts")).toThrow(
      /sensitive system/i
    );
    expect(() => assertSafeSystemWritePath("\\\\?\\C:\\Windows\\SysWOW64\\config\\SYSTEM")).toThrow(
      /sensitive system/i
    );

    // SysWOW64 direct paths
    expect(() => assertSafeSystemWritePath("C:\\Windows\\SysWOW64\\config\\SAM")).toThrow(
      /sensitive system/i
    );
    expect(() => assertSafeSystemWritePath("C:\\Windows\\SysWOW64\\drivers\\etc\\hosts")).toThrow(
      /sensitive system/i
    );
    expect(() => assertSafeTextWriteTarget("C:\\Windows\\SysWOW64\\drivers\\etc\\hosts")).toThrow(
      /sensitive system/i
    );

    // Normal extended-length path to a non-sensitive directory is still allowed
    expect(() => assertSafeSystemWritePath("\\\\?\\C:\\Users\\example\\notes.txt")).not.toThrow();
  });

  it("3. fails closed in worker-main.ts when NOMSOD_AGENT_WORKER_TOKEN is missing", async () => {
    const src = await fs.readFile(path.resolve("src/agent/worker-main.ts"), "utf8");
    expect(src).toContain('NOMSOD_ALLOW_INSECURE_WORKER === "true"');
    expect(src).toContain("process.exit(1)");
    expect(src).toContain("crypto.timingSafeEqual");

    // Spawn worker-main.ts via tsx with empty token and verify non-zero exit
    const tsxCli = path.resolve("node_modules", "tsx", "dist", "cli.mjs");
    const workerSrcPath = path.resolve("src", "agent", "worker-main.ts");
    const env = { ...process.env };
    delete env.NOMSOD_AGENT_WORKER_TOKEN;
    delete env.NOMSOD_ALLOW_INSECURE_WORKER;

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [tsxCli, workerSrcPath], {
        cwd: process.cwd(),
        env: { ...env, NOMSOD_AGENT_WORKER_PORT: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("worker-main did not fail closed within timeout"));
      }, 10_000);
      child.once("exit", code => {
        clearTimeout(timer);
        resolve(code);
      });
      child.once("error", err => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(exitCode).not.toBe(0);
    expect(exitCode).not.toBeNull();
  }, 20_000);

  it("4. uses closeCurrentWs in targetsViaBrowserWs and holds activeOperations across navigate()", async () => {
    const browserSrc =
      (await fs.readFile(path.resolve("src/agent/browser-manager.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve("src/agent/browser-cdp-connection.ts"), "utf8"));
    expect(browserSrc).toContain('closeCurrentWs("replacing browser websocket")');

    // 4a. targetsViaBrowserWs rejects pending requests on the replaced socket immediately
    const mgr = new BrowserManager() as any;
    const oldWs = { close: vi.fn(), readyState: 1 };
    mgr.ws = oldWs;
    mgr.browserWsUrl = "ws://127.0.0.1:9222/devtools/browser/old";

    const timer = setTimeout(() => {}, 30_000);
    const pendingPromise = new Promise<void>((_resolve, reject) => {
      mgr.pendingRequests.set(77, {
        resolve: () => {},
        reject,
        timer,
        method: "Runtime.evaluate"
      });
    });

    mgr.connectWs = vi.fn(async () => {
      throw new Error("boom");
    });

    await expect(mgr.targetsViaBrowserWs("ws://127.0.0.1:9222/devtools/browser/new")).rejects.toThrow("boom");
    await expect(pendingPromise).rejects.toThrow(/replacing browser websocket.*Runtime\.evaluate/i);
    expect(oldWs.close).toHaveBeenCalledTimes(1);

    // 4b. navigate() keeps activeOperations > 0 while awaiting Page.loadEventFired
    const navMgr = new BrowserManager() as any;
    const fakeWs = new EventEmitter();
    navMgr.ws = fakeWs;
    navMgr.browser = { port: 9222, close: vi.fn() };
    navMgr.attachedPort = null;
    navMgr.ensureBrowser = vi.fn(async () => {});
    const scheduleSpy = vi.spyOn(navMgr, "scheduleHeadlessIdleClose");

    let observedActiveDuringLoad = -1;
    navMgr.send = vi.fn(async (method: string) => {
      if (method === "Page.navigate") {
        return { loaderId: "loader-1" };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { title: "Loaded", url: "https://example.test/" } } };
      }
      return {};
    });

    const navPromise = navMgr.navigate({ url: "https://example.test/", timeoutMs: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 25));

    // Still waiting for Page.loadEventFired: activeOperations must be held at 1
    observedActiveDuringLoad = navMgr.activeOperations;
    expect(observedActiveDuringLoad).toBe(1);
    expect(navMgr.idleTimer).toBeNull();

    // Emit Page.loadEventFired and verify completion + idle close scheduling in finally
    const listeners = navMgr.eventListeners.get("Page.loadEventFired");
    expect(listeners?.size).toBe(1);
    for (const cb of listeners!) {
      cb({});
    }

    const res = await navPromise;
    expect(res).toEqual({ ok: true, url: "https://example.test/", title: "Loaded" });
    expect(navMgr.activeOperations).toBe(0);
    expect(scheduleSpy).toHaveBeenCalled();
    navMgr.clearIdleTimer();
  });

  it("5. validates button in desktopClick and screenMode in captureScreenshot", async () => {
    await expect(
      desktopClick({ button: "left'; doEvil(); //" as any })
    ).rejects.toThrow(/Invalid mouse button/i);

    await expect(
      captureScreenshot({ screenMode: "primary' -or (calc); '" as any })
    ).rejects.toThrow(/Invalid screenMode/i);
  });

  it("6. unlinks orphan .bak file when captureFileBackup fails to update index.json", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r15-backup-"));
    const backupDir = path.join(tmpDir, "backups");
    try {
      const srcFile = path.join(tmpDir, "doc.txt");
      await fs.writeFile(srcFile, "important content", "utf8");

      const renameSpy = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("ENOSPC simulated"));
      try {
        const entry = await captureFileBackup(srcFile, "fs.write", { backupDir });
        expect(entry).toBeNull();
      } finally {
        renameSpy.mockRestore();
      }

      const remaining = await fs.readdir(backupDir);
      const bakFiles = remaining.filter(f => f.endsWith(".bak"));
      expect(bakFiles).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("7. spawns CUA driver detached on POSIX with process-group kill and tracks/clears restartTimer in worker-manager", async () => {
    const cuaSrc =
      (await fs.readFile(path.resolve("src/agent/cua-helper.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve("src/agent/cua-process-utils.ts"), "utf8"));
    expect(cuaSrc).toContain('detached: process.platform !== "win32"');
    expect(cuaSrc).toContain("process.kill(-child.pid, sig)");

    const wmSrc = await fs.readFile(path.resolve("src/agent/worker-manager.ts"), "utf8");
    expect(wmSrc).toContain("private restartTimer: NodeJS.Timeout | null = null;");
    expect(wmSrc).toContain("this.restartTimer.unref()");
    expect(wmSrc).toContain("this.clearRestartTimer()");

    const mgr = new AgentWorkerManager(process.cwd(), [39991, 39992]) as any;
    let fired = false;
    mgr.restartTimer = setTimeout(() => {
      fired = true;
    }, 50);
    await mgr.shutdown();
    expect(mgr.restartTimer).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(fired).toBe(false);
  });

  it("8. writes device.json atomically via sibling temp file in saveIdentity", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r15-id-"));
    const idPath = path.join(tmpDir, "device.json");
    const prevEnv = process.env.NOMSOD_IDENTITY_PATH;
    try {
      process.env.NOMSOD_IDENTITY_PATH = idPath;
      const renameSpy = vi.spyOn(fs, "rename");
      await saveIdentity({ deviceId: "device_test-1", displayName: "TestNode" });
      expect(renameSpy).toHaveBeenCalledTimes(1);
      renameSpy.mockRestore();

      const files = await fs.readdir(tmpDir);
      expect(files).toEqual(["device.json"]);

      const loaded = await loadIdentity();
      expect(loaded.deviceId).toBe("device_test-1");
    } finally {
      if (prevEnv === undefined) delete process.env.NOMSOD_IDENTITY_PATH;
      else process.env.NOMSOD_IDENTITY_PATH = prevEnv;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("9. enforces atomic updater.lock, manifest validation, atomic Set-DotEnvValue, and 0 PowerShell syntax errors", async () => {
    const updatePs1 = await fs.readFile(path.resolve("scripts/windows/update.ps1"), "utf8");
    expect(updatePs1).toContain("[IO.File]::Open(");
    expect(updatePs1).toContain("[IO.FileMode]::CreateNew");
    expect(updatePs1).toContain("[IO.FileShare]::None");
    expect(updatePs1).toContain("^\\d+\\.\\d+\\.\\d+$");
    expect(updatePs1).toContain("^[0-9a-fA-F]{64}$");
    expect(updatePs1).toContain("$parsedManifestUri.Scheme -ne 'https'");
    expect(updatePs1).toContain('/releases/$($manifest.version)/');

    // Lock acquisition happens before manifest fetch
    const lockIdx = updatePs1.indexOf("[IO.FileMode]::CreateNew");
    const fetchIdx = updatePs1.indexOf("Invoke-RestMethod");
    expect(lockIdx).toBeGreaterThan(0);
    expect(fetchIdx).toBeGreaterThan(lockIdx);

    const installPs1 = await fs.readFile(path.resolve("scripts/windows/install.ps1"), "utf8");
    expect(installPs1).toContain("[IO.File]::Replace($tmpEnvFile, $envFile, [NullString]::Value)");
    expect(installPs1).toContain("[IO.File]::Move($tmpEnvFile, $envFile)");

    if (process.platform === "win32") {
      for (const rel of ["scripts/windows/update.ps1", "scripts/windows/install.ps1"]) {
        const abs = path.resolve(rel).replace(/'/g, "''");
        const cmd = `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${abs}', [ref]$null, [ref]$errors) | Out-Null; $errors.Count`;
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd],
          { encoding: "utf8", windowsHide: true }
        );
        expect(stdout.trim()).toBe("0");
      }
    }
  });

  it("10. snapshots overwritten files into $TMP/backup and restores them on rollback in scripts/macos/update.sh", async () => {
    const updateSh = await fs.readFile(path.resolve("scripts/macos/update.sh"), "utf8");
    expect(updateSh).toContain('BACKUP_DIR="$TMP/backup"');
    expect(updateSh).toContain('cp -Rp "$ROOT/$name" "$BACKUP_DIR/$name"');
    expect(updateSh).toContain('cp -Rp "$bitem" "$ROOT/$bname"');
    expect(updateSh).toContain('.env|data|.runtime|build|node_modules');

    const backupIdx = updateSh.indexOf('BACKUP_DIR="$TMP/backup"');
    const startedIdx = updateSh.indexOf("UPDATE_STARTED=1");
    expect(backupIdx).toBeGreaterThan(0);
    expect(startedIdx).toBeGreaterThan(backupIdx);
  });
});

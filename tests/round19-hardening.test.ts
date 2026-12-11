import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as browserLauncher from "../src/agent/browser-launcher.js";
import { BrowserManager } from "../src/agent/browser-manager.js";
import * as browserProfiles from "../src/agent/browser-profiles.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";

function createFakeWs(): EventEmitter & {
  readyState: number;
  close: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
} {
  const ws = new EventEmitter() as any;
  ws.readyState = WebSocket.OPEN;
  ws.close = vi.fn(() => {
    ws.readyState = WebSocket.CLOSED;
  });
  ws.terminate = vi.fn(() => {
    ws.readyState = WebSocket.CLOSED;
  });
  ws.send = vi.fn((_payload: string, cb?: (err?: Error) => void) => cb?.());
  return ws;
}

function createFakeLaunchedBrowser(port = 9229, closeImpl?: () => Promise<void>) {
  return {
    port,
    pid: process.pid,
    process: { exitCode: null } as any,
    close: vi.fn(closeImpl ?? (async () => {}))
  };
}

describe("Round 19 — Security & Reliability Hardening", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // ---------------------------------------------------------------------------
  // Fix 1: BrowserManager.close() serialization & activeProfileLock ordering
  // ---------------------------------------------------------------------------
  describe("Fix 1: BrowserManager.close() serialization & lock lifetime", () => {
    it("coalesces concurrent close() calls and releases activeProfileLock only after browserToClose.close() settles", async () => {
      const mgr = new BrowserManager();
      const events: string[] = [];
      let finishBrowserClose!: () => void;
      const closeGate = new Promise<void>(resolve => {
        finishBrowserClose = resolve;
      });

      const fakeBrowser = createFakeLaunchedBrowser(9225, async () => {
        events.push("browser-close-start");
        await closeGate;
        events.push("browser-close-end");
      });
      const fakeLock = {
        release: vi.fn(async () => {
          events.push("lock-release");
        })
      };
      const fakeWs = createFakeWs();

      (mgr as any).browser = fakeBrowser;
      (mgr as any).activeProfileLock = fakeLock;
      (mgr as any).ws = fakeWs;
      (mgr as any).activeTargetId = "target-1";

      const p1 = mgr.close();
      const p2 = mgr.close();

      await Promise.resolve();
      expect(events).toEqual(["browser-close-start"]);
      expect(fakeBrowser.close).toHaveBeenCalledTimes(1);
      expect(fakeLock.release).not.toHaveBeenCalled();

      finishBrowserClose();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(events).toEqual(["browser-close-start", "browser-close-end", "lock-release"]);
      expect(fakeLock.release).toHaveBeenCalledTimes(1);
      expect((mgr as any).closePromise).toBeNull();
      expect((mgr as any).activeProfileLock).toBeNull();
      expect((mgr as any).browser).toBeNull();
    });

    it("blocks ensureBrowser() until in-flight close() finishes even while the old WebSocket is still OPEN", async () => {
      const mgr = new BrowserManager();
      const events: string[] = [];
      let finishBrowserClose!: () => void;
      const closeGate = new Promise<void>(resolve => {
        finishBrowserClose = resolve;
      });

      const fakeBrowser = createFakeLaunchedBrowser(9226, async () => {
        events.push("close-start");
        await closeGate;
        events.push("close-end");
      });
      const fakeWs = createFakeWs();
      (mgr as any).browser = fakeBrowser;
      (mgr as any).ws = fakeWs;
      (mgr as any).activeTargetId = "target-dying";

      const ensureInternalSpy = vi
        .spyOn(mgr as any, "ensureBrowserInternal")
        .mockImplementation(async () => {
          events.push("ensure-internal-start");
          expect(fakeWs.readyState).toBe(WebSocket.CLOSED);
        });

      const closeP = mgr.close();
      await Promise.resolve();

      // At this moment ws is still OPEN, so ensureBrowser() MUST wait on closePromise
      expect(fakeWs.readyState).toBe(WebSocket.OPEN);
      const ensureP = (mgr as any).ensureBrowser();
      await Promise.resolve();
      expect(ensureInternalSpy).not.toHaveBeenCalled();

      finishBrowserClose();
      await Promise.all([closeP, ensureP]);
      expect(events).toEqual(["close-start", "close-end", "ensure-internal-start"]);
    });

    it("blocks launchAndConnectManagedBrowser() until in-flight close() completes", async () => {
      const mgr = new BrowserManager();
      const events: string[] = [];
      let finishBrowserClose!: () => void;
      const closeGate = new Promise<void>(resolve => {
        finishBrowserClose = resolve;
      });

      const oldBrowser = createFakeLaunchedBrowser(9227, async () => {
        events.push("old-close-start");
        await closeGate;
        events.push("old-close-end");
      });
      const newBrowser = createFakeLaunchedBrowser(9228);

      (mgr as any).browser = oldBrowser;
      vi.spyOn(browserLauncher, "launchBrowser").mockImplementation(async () => {
        events.push("new-launch-start");
        return newBrowser as any;
      });
      vi.spyOn(mgr as any, "targets").mockResolvedValue([
        { id: "t-new", type: "page", title: "New", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:9228/devtools/page/t-new" }
      ]);
      vi.spyOn(mgr as any, "connectTarget").mockImplementation(async () => {
        events.push("new-connect-target");
      });
      vi.spyOn(mgr as any, "readCurrentUrlAndTitle").mockResolvedValue({
        rawUrl: "about:blank",
        safeUrl: "about:blank",
        title: "New"
      });

      const closeP = mgr.close();
      await Promise.resolve();
      const launchP = (mgr as any).launchAndConnectManagedBrowser({ headless: true });
      await Promise.resolve();

      expect(events).toEqual(["old-close-start"]);
      finishBrowserClose();
      await Promise.all([closeP, launchP]);
      expect(events).toEqual(["old-close-start", "old-close-end", "new-launch-start", "new-connect-target"]);
    });

    it("does not prematurely release activeProfileLock when close() races launchAndConnectManagedBrowser() after handoff", async () => {
      const mgr = new BrowserManager();
      const events: string[] = [];
      let finishBrowserClose!: () => void;
      const closeGate = new Promise<void>(resolve => {
        finishBrowserClose = resolve;
      });
      let resumeTargets!: () => void;
      const targetsGate = new Promise<void>(resolve => {
        resumeTargets = resolve;
      });

      const fakeLock = {
        profileName: "work",
        profileDir: path.join(os.tmpdir(), "nomsod-r19-fake-profile"),
        update: vi.fn(async () => {}),
        release: vi.fn(async () => {
          events.push("lock-release");
        })
      };
      const fakeBrowser = createFakeLaunchedBrowser(9230, async () => {
        events.push("browser-close-start");
        await closeGate;
        events.push("browser-close-end");
      });

      vi.spyOn(browserProfiles, "resolveProfileDir").mockReturnValue({
        name: "work",
        dir: fakeLock.profileDir
      } as any);
      vi.spyOn(browserProfiles, "acquireProfileLock").mockResolvedValue(fakeLock as any);
      vi.spyOn(browserLauncher, "launchBrowser").mockResolvedValue(fakeBrowser as any);
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        events.push("targets-waiting");
        await targetsGate;
        return [];
      });

      const launchP = (mgr as any)
        .launchAndConnectManagedBrowser({ headless: true, profileName: "work" })
        .catch((err: Error) => err);

      // Wait until launch has handed off browser + lock and is suspended inside targets()
      await vi.waitFor(() => {
        expect(events).toContain("targets-waiting");
      });

      // Now close() races the in-flight post-handoff launch
      const closeP = mgr.close();
      await Promise.resolve();
      expect(events).toEqual(["targets-waiting", "browser-close-start"]);

      // Unblock targets() so launchAndConnectManagedBrowser hits assertStillCurrent() -> catch
      resumeTargets();
      const launchErr = await launchP;
      expect(launchErr).toBeInstanceOf(Error);

      // Lock MUST STILL BE HELD because browserToClose.close() has not finished yet!
      expect(fakeLock.release).not.toHaveBeenCalled();

      finishBrowserClose();
      await closeP;
      expect(events).toEqual(["targets-waiting", "browser-close-start", "browser-close-end", "lock-release"]);
      expect(fakeLock.release).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 2: BrowserManager.type() recording probe includes accessible label & title
  // ---------------------------------------------------------------------------
  describe("Fix 2: BrowserManager.type() recording probe fieldHints", () => {
    it("includes __nomsodAccessibleLabel(el) and el.getAttribute('title') in fieldHints and redacts OTP/passcode inputs", async () => {
      const mgr = new BrowserManager();
      await mgr.record({ action: "start" });

      vi.spyOn(mgr as any, "ensureBrowser").mockResolvedValue(undefined);
      let capturedExpression = "";
      vi.spyOn(mgr as any, "send").mockImplementation(async (...args: unknown[]) => {
        const method = String(args[0] ?? "");
        const params = (args[1] ?? {}) as Record<string, unknown>;
        if (method === "Runtime.evaluate") {
          const expr = String(params.expression ?? "");
          if (!capturedExpression) {
            capturedExpression = expr;
            // Simulate a CSS-targeted input whose only sensitive hint is via <label> ("OTP Code")
            return {
              result: {
                value: {
                  found: true,
                  useInsertText: true,
                  isSensitive: false,
                  fieldHint: "f1",
                  fieldHints: ["f1", "OTP Code"],
                  hasBox: true,
                  x: 10,
                  y: 10
                }
              }
            };
          }
          return { result: { value: 6 } };
        }
        return {};
      });

      await mgr.type({ selector: "#f1", text: "123456" });

      expect(capturedExpression).toContain("__nomsodAccessibleLabel(el)");
      expect(capturedExpression).toContain("el.getAttribute('title')");

      const state = await mgr.record({ action: "status" });
      expect(state.stepCount).toBe(1);
      const exported = (await mgr.record({ action: "export", format: "steps_json" })) as any;
      expect(exported.steps[0]?.action).toBe("type");
      expect(exported.steps[0]?.text).not.toContain("123456");
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 3: ClusterProfileStore.reconcileLocalDiskLocked() tombstone preservation
  // ---------------------------------------------------------------------------
  describe("Fix 3: ClusterProfileStore tombstone preservation on disk reconcile", () => {
    it("unlinks a stale disk file whose mtime <= tombstone.updatedAtMs instead of resurrecting it", async () => {
      const rootDir = await makeTempDir("nomsod-r19-tombstone-");
      const store1 = new ClusterProfileStore({ rootDir, nodeName: "Undie" });

      await store1.saveGlobalSkill({
        name: "ephemeral-skill",
        content: "# Ephemeral\ninitial"
      });
      const del = await store1.deleteGlobalSkill({ name: "ephemeral-skill" });
      expect(del.ok).toBe(true);

      // Simulate a stale file reappearing on disk with mtime <= tombstone.updatedAtMs
      const stalePath = path.join(rootDir, "data", "profile", "skills", "ephemeral-skill", "SKILL.md");
      await fs.mkdir(path.dirname(stalePath), { recursive: true });
      await fs.writeFile(stalePath, "# Ephemeral\nstale copy", "utf-8");
      const pastDate = new Date(Date.now() - 60_000);
      await fs.utimes(stalePath, pastDate, pastDate);

      // Re-open store (triggers reconcileLocalDiskLocked during init)
      const store2 = new ClusterProfileStore({ rootDir, nodeName: "Undie" });
      const ctx = await store2.getGlobalContext();
      expect(ctx.skills.some(s => s.name === "ephemeral-skill")).toBe(false);

      // Stale file should have been unlinked from disk
      await expect(fs.stat(stalePath)).rejects.toThrow();
    });

    it("still resurrects a deleted skill if a genuinely newer file (mtime > tombstone.updatedAtMs) is written on disk", async () => {
      const rootDir = await makeTempDir("nomsod-r19-resurrect-");
      const store1 = new ClusterProfileStore({ rootDir, nodeName: "Undie" });

      await store1.saveGlobalSkill({
        name: "reborn-skill",
        content: "# Reborn\nv1"
      });
      await store1.deleteGlobalSkill({ name: "reborn-skill" });

      // Write a genuinely newer file with mtime strictly in the future relative to tombstone
      const newerPath = path.join(rootDir, "data", "profile", "skills", "reborn-skill", "SKILL.md");
      await fs.mkdir(path.dirname(newerPath), { recursive: true });
      await fs.writeFile(newerPath, "# Reborn\nv2", "utf-8");
      const futureDate = new Date(Date.now() + 60_000);
      await fs.utimes(newerPath, futureDate, futureDate);

      const store2 = new ClusterProfileStore({ rootDir, nodeName: "Undie" });
      const ctx = await store2.getGlobalContext();
      expect(ctx.skills.some(s => s.name === "reborn-skill")).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 4: scripts/macos/install.sh preserves existing system LaunchDaemon
  // ---------------------------------------------------------------------------
  describe("Fix 4: scripts/macos/install.sh system LaunchDaemon preservation", () => {
    it("preserves existing system LaunchDaemon com.nomsod.mcp.supervisor without installing a duplicate user LaunchAgent and uses LF without BOM", async () => {
      const scriptPath = path.resolve(process.cwd(), "scripts", "macos", "install.sh");
      const buf = await fs.readFile(scriptPath);
      expect(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf).toBe(false);
      const text = buf.toString("utf-8");
      expect(text).not.toContain("\r\n");

      expect(text).toContain(
        'elif [ -f "/Library/LaunchDaemons/com.nomsod.mcp.supervisor.plist" ] || /bin/launchctl print "system/com.nomsod.mcp.supervisor" >/dev/null 2>&1; then'
      );
      expect(text).toContain('USER_SUPERVISOR_PLIST="$LAUNCH_DIR/com.nomsod.mcp.supervisor.plist"');
      expect(text).toContain('rm -f "$USER_SUPERVISOR_PLIST"');
      expect(text).toContain('stop_lingering_script "$ROOT/dist/bootstrap/supervisor.js"');
    });
  });

  // ---------------------------------------------------------------------------
  // Windows PowerShell 5.1 regression: [IO.File]::Replace uses [NullString]::Value
  // ---------------------------------------------------------------------------
  describe("Windows PowerShell 5.1 compatibility in install.ps1", () => {
    it("uses [NullString]::Value instead of $null in [IO.File]::Replace", async () => {
      const scriptPath = path.resolve(process.cwd(), "scripts", "windows", "install.ps1");
      const text = await fs.readFile(scriptPath, "utf-8");
      expect(text).toContain("[IO.File]::Replace($tmpEnvFile, $envFile, [NullString]::Value)");
      expect(text).not.toMatch(/\[(?:System\.)?IO\.File\]::Replace\([^)]*\$null\s*\)/);
    });
  });
});

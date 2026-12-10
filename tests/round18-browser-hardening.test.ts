import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as browserLauncher from "../src/agent/browser-launcher.js";
import { BrowserManager } from "../src/agent/browser-manager.js";
import * as browserProfiles from "../src/agent/browser-profiles.js";
import {
  acquireProfileLock,
  deleteBrowserProfile
} from "../src/agent/browser-profiles.js";
import {
  BrowserRecorder,
  sanitizeRecordedUrl
} from "../src/agent/browser-recorder.js";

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

function createFakeLaunchedBrowser(port = 9229, exitCode: number | null = null) {
  return {
    port,
    pid: process.pid,
    process: { exitCode } as any,
    close: vi.fn(async () => {})
  };
}

describe("Round 18 Slice A — Browser Hardening", () => {
  const savedProfilesEnv = process.env.NOMSOD_BROWSER_PROFILES_DIR;
  const savedAllowFileEnv = process.env.NOMSOD_BROWSER_ALLOW_FILE_URL;
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedProfilesEnv === undefined) delete process.env.NOMSOD_BROWSER_PROFILES_DIR;
    else process.env.NOMSOD_BROWSER_PROFILES_DIR = savedProfilesEnv;
    if (savedAllowFileEnv === undefined) delete process.env.NOMSOD_BROWSER_ALLOW_FILE_URL;
    else process.env.NOMSOD_BROWSER_ALLOW_FILE_URL = savedAllowFileEnv;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // ---------------------------------------------------------------------------
  // Fix 1: launchAndConnectManagedBrowser() serialization & closeGeneration guards
  // ---------------------------------------------------------------------------
  describe("Fix 1: launchAndConnectManagedBrowser() serialization & closeGeneration guards", () => {
    it("serializes through this.launchPromise and always clears launchPromise in finally", async () => {
      const mgr = new BrowserManager();
      let releaseFirstLaunch!: () => void;
      const firstLaunchGate = new Promise<void>(resolve => {
        releaseFirstLaunch = resolve;
      });
      const events: string[] = [];

      let launchCount = 0;
      vi.spyOn(browserLauncher, "launchBrowser").mockImplementation(async () => {
        const idx = ++launchCount;
        events.push(`launch-start-${idx}`);
        if (idx === 1) {
          await firstLaunchGate;
        }
        events.push(`launch-end-${idx}`);
        return createFakeLaunchedBrowser(9220 + idx) as any;
      });

      vi.spyOn(mgr as any, "targets").mockResolvedValue([
        { id: "t1", type: "page", title: "Blank", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:9221/devtools/page/1" }
      ]);
      vi.spyOn(mgr as any, "connectTarget").mockImplementation(async () => {
        (mgr as any).ws = createFakeWs();
        (mgr as any).activeTargetId = "t1";
      });
      vi.spyOn(mgr as any, "readCurrentUrlAndTitle").mockResolvedValue({
        rawUrl: "about:blank",
        safeUrl: "about:blank",
        title: ""
      });

      const p1 = (mgr as any).launchAndConnectManagedBrowser({ headless: true });
      await new Promise(r => setTimeout(r, 20));
      expect((mgr as any).launchPromise).not.toBeNull();

      // Second launch must wait for the first launchPromise to drain before starting
      const p2 = (mgr as any).launchAndConnectManagedBrowser({ headless: true });
      await new Promise(r => setTimeout(r, 20));
      expect(events).toEqual(["launch-start-1"]);

      releaseFirstLaunch();
      await Promise.all([p1, p2]);

      expect(events).toEqual(["launch-start-1", "launch-end-1", "launch-start-2", "launch-end-2"]);
      expect((mgr as any).launchPromise).toBeNull();
      await mgr.close();
    });

    it("aborts, closes launched browser, releases lock, and clears launchPromise when close() races after launchBrowser()", async () => {
      const mgr = new BrowserManager();
      const fakeBrowser = createFakeLaunchedBrowser(9231);
      const releaseSpy = vi.fn(async () => {});
      const fakeLock: browserProfiles.ProfileLockHandle = {
        profileName: "work",
        profileDir: path.join(os.tmpdir(), "fake-work"),
        lockPath: path.join(os.tmpdir(), "fake-work", ".nomsod-lock.json"),
        lockToken: "tok-1",
        update: vi.fn(async () => {}),
        release: releaseSpy
      };

      vi.spyOn(browserProfiles, "acquireProfileLock").mockResolvedValue(fakeLock);
      vi.spyOn(browserLauncher, "launchBrowser").mockImplementation(async () => {
        // Simulate close() racing while launchBrowser() is awaiting
        await mgr.close();
        return fakeBrowser as any;
      });

      await expect(
        (mgr as any).launchAndConnectManagedBrowser({ headless: true, profileName: "work" })
      ).rejects.toThrow(/Browser session closed during launch/i);

      expect(fakeBrowser.close).toHaveBeenCalled();
      expect(releaseSpy).toHaveBeenCalled();
      expect((mgr as any).launchPromise).toBeNull();
      expect((mgr as any).browser).toBeNull();
    });

    it("aborts and cleans up when close() races during targets() or navigate()", async () => {
      const mgr = new BrowserManager();
      const fakeBrowser = createFakeLaunchedBrowser(9232);
      vi.spyOn(browserLauncher, "launchBrowser").mockResolvedValue(fakeBrowser as any);
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        await mgr.close();
        return [{ id: "t1", type: "page", title: "", url: "about:blank" }];
      });

      await expect(
        (mgr as any).launchAndConnectManagedBrowser({ headless: true, url: "https://example.com" })
      ).rejects.toThrow(/Browser session closed during launch/i);

      expect(fakeBrowser.close).toHaveBeenCalled();
      expect((mgr as any).launchPromise).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 2: Profile lock-stealing race, blind release(), symlink traversal, delete TOCTOU
  // ---------------------------------------------------------------------------
  describe("Fix 2: Profile lock hardening, symlink checks, and deleteBrowserProfile() TOCTOU", () => {
    it("writes random lockToken atomically and prevents release() from unlinking another caller's lock", async () => {
      const baseDir = await makeTempDir("nomsod-r18-prof-");
      process.env.NOMSOD_BROWSER_PROFILES_DIR = baseDir;

      const lock1 = await acquireProfileLock("alpha", { headless: true });
      expect(lock1.lockToken).toMatch(/^[0-9a-f-]{36}$/i);

      const raw = JSON.parse(await fs.readFile(lock1.lockPath, "utf8"));
      expect(raw.lockToken).toBe(lock1.lockToken);
      expect(raw.pid).toBe(process.pid);

      // Simulate another live caller replacing the lock file with a different lockToken
      const otherLock = {
        pid: process.pid,
        headless: true,
        startedAt: new Date().toISOString(),
        lockToken: "other-caller-token"
      };
      await fs.writeFile(lock1.lockPath, JSON.stringify(otherLock, null, 2), "utf8");

      // Releasing lock1 must NOT delete other caller's lock
      await lock1.release();
      const stillThere = JSON.parse(await fs.readFile(lock1.lockPath, "utf8"));
      expect(stillThere.lockToken).toBe("other-caller-token");

      // Clean up other lock manually
      await fs.unlink(lock1.lockPath);
    });

    it("treats a recent 0-byte / unreadable lock file as contended rather than stealing it", async () => {
      const baseDir = await makeTempDir("nomsod-r18-contend-");
      process.env.NOMSOD_BROWSER_PROFILES_DIR = baseDir;
      const profileDir = path.join(baseDir, "beta");
      await fs.mkdir(profileDir, { recursive: true });
      const lockPath = path.join(profileDir, ".nomsod-lock.json");
      await fs.writeFile(lockPath, "", "utf8"); // fresh 0-byte file (mtime < 5s)

      await expect(acquireProfileLock("beta", { headless: true })).rejects.toThrow(/contended/i);

      // Once older than 5s, stale corrupt lock can be reclaimed
      const oldDate = new Date(Date.now() - 10_000);
      await fs.utimes(lockPath, oldDate, oldDate);
      const lock = await acquireProfileLock("beta", { headless: true });
      expect(lock.profileName).toBe("beta");
      await lock.release();
    });

    it("rejects symlink/junction profile directory in acquireProfileLock() and deleteBrowserProfile()", async () => {
      const rootDir = await makeTempDir("nomsod-r18-sym-");
      const baseDir = path.join(rootDir, "profiles");
      const outsideDir = path.join(rootDir, "outside-target");
      await fs.mkdir(baseDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      process.env.NOMSOD_BROWSER_PROFILES_DIR = baseDir;

      const linkDir = path.join(baseDir, "evil");
      // Use NTFS junction on Windows (requires no admin privileges), dir symlink on POSIX
      await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

      await expect(acquireProfileLock("evil", { headless: true })).rejects.toThrow(/symlink|junction|regular directory/i);
      await expect(deleteBrowserProfile("evil", null)).rejects.toThrow(/symlink|junction|regular directory/i);

      // Outside target must remain untouched
      const outsideStat = await fs.stat(outsideDir);
      expect(outsideStat.isDirectory()).toBe(true);
    });

    it("rejects symlink/junction baseDir in acquireProfileLock() and deleteBrowserProfile()", async () => {
      const rootDir = await makeTempDir("nomsod-r18-symbase-");
      const realBase = path.join(rootDir, "real-base");
      const linkBase = path.join(rootDir, "link-base");
      await fs.mkdir(path.join(realBase, "gamma"), { recursive: true });
      await fs.symlink(realBase, linkBase, process.platform === "win32" ? "junction" : "dir");
      process.env.NOMSOD_BROWSER_PROFILES_DIR = linkBase;

      await expect(acquireProfileLock("gamma", { headless: true })).rejects.toThrow(/symlink|junction|regular directory/i);
      await expect(deleteBrowserProfile("gamma", null)).rejects.toThrow(/symlink|junction|regular directory/i);
    });

    it("acquires exclusive lock before deleting profile and rejects deletion while locked", async () => {
      const baseDir = await makeTempDir("nomsod-r18-del-");
      process.env.NOMSOD_BROWSER_PROFILES_DIR = baseDir;

      const lock = await acquireProfileLock("delta", { headless: true });
      await expect(deleteBrowserProfile("delta", null)).rejects.toThrow(/already in use/i);

      await lock.release();
      const res = await deleteBrowserProfile("delta", null);
      expect(res).toEqual({ ok: true, name: "delta", deleted: true });

      // Deleting again returns deleted: false
      const res2 = await deleteBrowserProfile("delta", null);
      expect(res2).toEqual({ ok: true, name: "delta", deleted: false });
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 3: Secret/OTP redaction bypass & unredacted keypress under redactAllInputs
  // ---------------------------------------------------------------------------
  describe("Fix 3: Multi-hint secret redaction & keypress redaction under redactAllInputs", () => {
    it("redacts typed input when a secondary metadata hint is sensitive even if primary name is benign", () => {
      const rec = new BrowserRecorder();
      rec.start();
      rec.recordStep(
        { action: "type", selector: "#field_1", text: "987654" },
        {
          fieldHint: "field_1",
          fieldHints: ["field_1", "input-box", "Enter your 2FA OTP code"]
        }
      );
      rec.recordStep(
        { action: "type", target: { label: "Security CVV" }, text: "412" },
        { fieldHint: "card_extra" }
      );
      const exported = rec.exportStepsJson();
      expect(exported.steps).toHaveLength(2);
      expect(exported.redactedCount).toBe(2);
      expect(JSON.stringify(exported.steps)).not.toContain("987654");
      expect(JSON.stringify(exported.steps)).not.toContain("412");
      expect((exported.steps[0] as any).text).toMatch(/^\{\{SECRET:/);
      expect((exported.steps[1] as any).text).toMatch(/^\{\{SECRET:/);
    });

    it("skips printable single-character and Space keypresses when redactAllInputs is true while keeping nav/control keys", () => {
      const rec = new BrowserRecorder();
      rec.start({ redactAllInputs: true });

      // Printable chars & Shift+char & Space -> must be skipped
      rec.recordStep({ action: "keypress", key: "s" });
      rec.recordStep({ action: "keypress", key: "3", modifiers: ["Shift"] });
      rec.recordStep({ action: "keypress", key: "Space" });

      // Control/navigation keys & shortcut chords -> must be kept
      rec.recordStep({ action: "keypress", key: "Tab" });
      rec.recordStep({ action: "keypress", key: "Enter" });
      rec.recordStep({ action: "keypress", key: "Escape" });
      rec.recordStep({ action: "keypress", key: "ArrowDown" });
      rec.recordStep({ action: "keypress", key: "c", modifiers: ["Control"] });

      const exported = rec.exportStepsJson();
      expect(exported.steps).toEqual([
        { action: "keypress", key: "Tab" },
        { action: "keypress", key: "Enter" },
        { action: "keypress", key: "Escape" },
        { action: "keypress", key: "ArrowDown" },
        { action: "keypress", key: "c", modifiers: ["Control"] }
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 4: sanitizeRecordedUrl() fragment stripping & compound secret query params/values
  // ---------------------------------------------------------------------------
  describe("Fix 4: sanitizeRecordedUrl() fragment stripping & compound secret query params/values", () => {
    it("strips URL fragments and redacts compound secret query parameter names and secret values", () => {
      const url =
        "https://app.example.com/cb?api-key=k1&x-api-key=k2&auth_token=t1&session_id=s1&client_secret=cs1&csrf_token=cf1&otp=123456&pin=9999&cvv=777&passcode=abcd&q=sk-liveSecretKey1234567890&tab=overview#access_token=frag_secret&state=xyz";
      const clean = sanitizeRecordedUrl(url);

      expect(clean.redacted).toBe(true);
      expect(clean.url).not.toContain("#");
      expect(clean.url).not.toContain("frag_secret");
      expect(clean.url).not.toContain("k1");
      expect(clean.url).not.toContain("k2");
      expect(clean.url).not.toContain("t1");
      expect(clean.url).not.toContain("s1");
      expect(clean.url).not.toContain("cs1");
      expect(clean.url).not.toContain("cf1");
      expect(clean.url).not.toContain("123456");
      expect(clean.url).not.toContain("9999");
      expect(clean.url).not.toContain("777");
      expect(clean.url).not.toContain("abcd");
      expect(clean.url).not.toContain("sk-liveSecretKey1234567890");
      expect(clean.url).toContain("tab=overview");
      expect(clean.url).toContain("q=REDACTED");
    });

    it("keeps clean URLs without fragments or secrets unredacted", () => {
      const clean = sanitizeRecordedUrl("https://example.com/search?page=2&sort=asc");
      expect(clean.redacted).toBe(false);
      expect(clean.url).toBe("https://example.com/search?page=2&sort=asc");
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 5: takeover(action="wait") aborts on closeGeneration and browser exit
  // ---------------------------------------------------------------------------
  describe("Fix 5: takeover(action='wait') aborts on close() and managed browser exit", () => {
    it("aborts immediately when close() increments closeGeneration during wait", async () => {
      const mgr = new BrowserManager();
      const fakeBrowser = createFakeLaunchedBrowser(9235, null);
      (mgr as any).browser = fakeBrowser;
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";

      vi.spyOn(mgr as any, "send").mockImplementation(async () => {
        await mgr.close();
        return { result: { value: { matched: false, url: "https://example.com", title: "" } } };
      });

      const started = Date.now();
      await expect(
        mgr.takeover({ action: "wait", text: "DONE", timeoutMs: 15_000 })
      ).rejects.toThrow(/Browser session was closed during takeover wait/i);
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it("aborts immediately when managed browser process exits during wait", async () => {
      const mgr = new BrowserManager();
      const fakeBrowser = createFakeLaunchedBrowser(9236, null);
      (mgr as any).browser = fakeBrowser;
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";

      vi.spyOn(mgr as any, "send").mockImplementation(async () => {
        fakeBrowser.process.exitCode = 0;
        return { result: { value: { matched: false, url: "https://example.com", title: "" } } };
      });

      const started = Date.now();
      await expect(
        mgr.takeover({ action: "wait", text: "DONE", timeoutMs: 15_000 })
      ).rejects.toThrow(/Managed browser process exited during takeover wait/i);
      expect(Date.now() - started).toBeLessThan(2000);
      await mgr.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 6: takeover(action="start"|"finish") validates info.rawUrl before close()
  // ---------------------------------------------------------------------------
  describe("Fix 6: takeover(action='start'|'finish') carryover URL fallback before close()", () => {
    it("falls back to about:blank for chrome://newtab/ in takeover start without throwing post-close", async () => {
      const mgr = new BrowserManager();
      (mgr as any).browser = createFakeLaunchedBrowser(9237, null);
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";
      (mgr as any).headlessMode = true;

      vi.spyOn(mgr as any, "readCurrentUrlAndTitle").mockResolvedValue({
        rawUrl: "chrome://newtab/",
        safeUrl: "chrome://newtab/",
        title: "New Tab"
      });
      vi.spyOn(mgr as any, "send").mockResolvedValue({ cookies: [] });
      const launchSpy = vi
        .spyOn(mgr as any, "launchAndConnectManagedBrowser")
        .mockResolvedValue({ url: "about:blank", title: "" });

      const res = await mgr.takeover({ action: "start" });
      expect(res.ok).toBe(true);
      expect(launchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ headless: false, url: "about:blank" })
      );
      await mgr.close();
    });

    it("falls back to about:blank for edge:// in takeover finish(returnToHeadless: true) before close()", async () => {
      const mgr = new BrowserManager();
      (mgr as any).browser = createFakeLaunchedBrowser(9238, null);
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";
      (mgr as any).headlessMode = false;

      vi.spyOn(mgr as any, "readCurrentUrlAndTitle").mockResolvedValue({
        rawUrl: "edge://settings/profiles",
        safeUrl: "edge://settings/profiles",
        title: "Settings"
      });
      vi.spyOn(mgr as any, "send").mockResolvedValue({ cookies: [] });
      const launchSpy = vi
        .spyOn(mgr as any, "launchAndConnectManagedBrowser")
        .mockResolvedValue({ url: "about:blank", title: "" });

      const res = await mgr.takeover({ action: "finish", returnToHeadless: true });
      expect(res.ok).toBe(true);
      expect(launchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ headless: true, url: "about:blank" })
      );
      await mgr.close();
    });

    it("still throws immediately before close() when explicit params.url is disallowed", async () => {
      const mgr = new BrowserManager();
      (mgr as any).browser = createFakeLaunchedBrowser(9239, null);
      const closeSpy = vi.spyOn(mgr, "close");

      await expect(
        mgr.takeover({ action: "start", url: "chrome://settings" })
      ).rejects.toThrow(/Blocked navigation to disallowed URL scheme/i);
      expect(closeSpy).not.toHaveBeenCalled();

      await mgr.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 7: ensureBrowserInternal() reattaches to surviving tab on live managed browser
  // ---------------------------------------------------------------------------
  describe("Fix 7: ensureBrowserInternal() reattaches to surviving target on live managed browser", () => {
    it("reattaches to surviving page target without closing persistent/headed browser", async () => {
      const mgr = new BrowserManager();
      const fakeBrowser = createFakeLaunchedBrowser(9240, null);
      (mgr as any).browser = fakeBrowser;
      (mgr as any).headlessMode = false;
      (mgr as any).activeProfileName = "work";
      // Active tab detached -> hasReadyPageSession() is false
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = null;

      const closeSpy = vi.spyOn(mgr, "close");
      const launchSpy = vi.spyOn(browserLauncher, "launchBrowser");
      vi.spyOn(mgr as any, "targets").mockResolvedValue([
        {
          id: "survivor-tab",
          type: "page",
          title: "Dashboard",
          url: "https://example.com/dash",
          webSocketDebuggerUrl: "ws://127.0.0.1:9240/devtools/page/survivor-tab"
        }
      ]);
      const connectSpy = vi.spyOn(mgr as any, "connectTarget").mockImplementation(async (t: any) => {
        (mgr as any).activeTargetId = t.id;
      });

      await (mgr as any).ensureBrowserInternal();

      expect(connectSpy).toHaveBeenCalledWith(expect.objectContaining({ id: "survivor-tab" }), 9240);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(launchSpy).not.toHaveBeenCalled();
      expect((mgr as any).activeProfileName).toBe("work");
      expect((mgr as any).headlessMode).toBe(false);

      await mgr.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 8: Nested tool calls suppress duplicate/out-of-order steps in BrowserRecorder
  // ---------------------------------------------------------------------------
  describe("Fix 8: Recording suppression for nested tool calls", () => {
    it("records only the top-level type step when pressEnter: true is used (no extra keypress before type)", async () => {
      const mgr = new BrowserManager();
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";
      (mgr as any).attachedPort = 9222;

      vi.spyOn(mgr as any, "send").mockImplementation(async (method: any) => {
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                found: true,
                useInsertText: false,
                isSensitive: false,
                fieldHint: "search",
                fieldHints: ["search"],
                success: true,
                length: 5
              }
            }
          };
        }
        return {};
      });

      await mgr.record({ action: "start" });
      await mgr.type({ selector: "#search", text: "hello", pressEnter: true });
      await mgr.keypress({ key: "Escape" });

      const exported = (await mgr.record({ action: "export", format: "steps_json" })) as {
        steps: Array<Record<string, any>>;
      };
      expect(exported.steps).toEqual([
        { action: "type", selector: "#search", text: "hello", pressEnter: true },
        { action: "keypress", key: "Escape" }
      ]);
      expect((mgr as any).recordSuppressDepth).toBe(0);
    });

    it("records only the top-level upload step when triggerSelector is used (no extra click before upload)", async () => {
      const tmpDir = await makeTempDir("nomsod-r18-up-");
      const sampleFile = path.join(tmpDir, "doc.txt");
      await fs.writeFile(sampleFile, "hello", "utf8");

      const mgr = new BrowserManager();
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";
      (mgr as any).attachedPort = 9222;

      vi.spyOn(mgr as any, "send").mockImplementation(async (method: any) => {
        if (method === "Runtime.evaluate") {
          return { result: { value: { success: true, syntheticUsed: true } } };
        }
        return {};
      });
      // When internal click runs, emit Page.fileChooserOpened so uploadFiles completes
      const origClick = mgr.click.bind(mgr);
      vi.spyOn(mgr, "click").mockImplementation(async (p) => {
        const res = await origClick(p);
        setTimeout(() => {
          (mgr as any).handleMessage(
            JSON.stringify({ method: "Page.fileChooserOpened", params: { backendNodeId: 42 } })
          );
        }, 5);
        return res;
      });

      await mgr.record({ action: "start" });
      const res = await mgr.uploadFiles({ triggerSelector: "#upload-btn", files: [sampleFile] });
      expect(res.ok).toBe(true);
      expect(res.viaFileChooser).toBe(true);

      const exported = (await mgr.record({ action: "export", format: "steps_json" })) as {
        steps: Array<Record<string, any>>;
      };
      expect(exported.steps).toEqual([
        { action: "upload", triggerSelector: "#upload-btn", files: ["{{FILE:doc.txt}}"] }
      ]);
      expect((mgr as any).recordSuppressDepth).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Round 18 Diff Review fixes
  // ---------------------------------------------------------------------------
  describe("Round 18 Diff Review fixes", () => {
    it("ProfileLockHandle.update() does not resurrect a deleted lock or overwrite a tokenless lock", async () => {
      const profilesRoot = await makeTempDir("nomsod-r18-upd-");
      process.env.NOMSOD_BROWSER_PROFILES_DIR = profilesRoot;

      const handle = await acquireProfileLock("upd-check", { headless: true });

      // 1. Deleted lock on disk must not be resurrected by update()
      await fs.unlink(handle.lockPath);
      await handle.update({ port: 9999 });
      await expect(fs.stat(handle.lockPath)).rejects.toThrow();

      // 2. Tokenless lock on disk must not be overwritten by update()
      await fs.writeFile(
        handle.lockPath,
        JSON.stringify({ pid: process.pid, headless: false, startedAt: new Date().toISOString() }),
        "utf8"
      );
      await handle.update({ port: 9998 });
      const raw = JSON.parse(await fs.readFile(handle.lockPath, "utf8"));
      expect(raw.port).toBeUndefined();
      expect(raw.lockToken).toBeUndefined();

      await handle.release();
    });

    it("ensureBrowserInternal() catch block does not bump closeGeneration a second time when already closed", async () => {
      const mgr = new BrowserManager();
      const fakeBrowser = createFakeLaunchedBrowser(9255, null);
      vi.spyOn(browserLauncher, "launchBrowser").mockResolvedValue(fakeBrowser as any);
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        // Simulate a concurrent caller closing the session while targets() is in flight
        await mgr.close();
        return [];
      });

      const genBefore = (mgr as any).closeGeneration;
      await expect((mgr as any).ensureBrowserInternal()).rejects.toThrow(/closed during launch/i);
      // close() was called once inside targets() -> closeGeneration should have incremented exactly once
      expect((mgr as any).closeGeneration).toBe(genBefore + 1);
    });
  });
});

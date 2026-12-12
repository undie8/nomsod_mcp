import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  executeBrowserNavigate,
  executeBrowserNewTab,
  type BrowserNavigationAndTabsContext
} from "../src/agent/browser-navigation-and-tabs.js";
import {
  executeBrowserProfile,
  executeBrowserRecord,
  resolveNavigableCarryoverUrlHelper,
  type BrowserManagedSessionContext
} from "../src/agent/browser-managed-sessions.js";
import { BrowserRecorder } from "../src/agent/browser-recorder.js";

function makeNavCtx(overrides: Partial<BrowserNavigationAndTabsContext> = {}): BrowserNavigationAndTabsContext {
  return {
    assertNavigableUrl: (url: string) => {
      if (!/^https?:\/\/|^about:blank$/i.test(url)) {
        throw new Error(`Blocked URL: ${url}`);
      }
    },
    assertLoopbackWsUrl: (raw: string) => new URL(raw),
    safeUrl: (raw: string) => raw.split("?")[0],
    safeDiagnosticText: (raw: string) => raw,
    ensureBrowser: vi.fn(async () => {}),
    requireActivePort: () => 9222,
    getWs: () => null,
    getBrowser: () => ({ pid: 123, port: 9222, close: async () => {} } as any),
    getAttachedPort: () => null,
    getBrowserWsUrl: () => null,
    getActiveTargetId: () => "t1",
    getCloseGeneration: () => 1,
    resetActiveSessionOnClose: vi.fn(),
    on: () => () => {},
    send: vi.fn(async () => ({})),
    sendRaw: vi.fn(async () => ({})),
    targets: vi.fn(async () => []),
    connectTarget: vi.fn(async () => {}),
    discoverBrowserWsUrl: vi.fn(async () => "ws://127.0.0.1:9222/devtools/browser/abc"),
    createTargetViaBrowserWs: vi.fn(async () => "target-new"),
    navigate: vi.fn(async p => ({ ok: true, url: p.url, title: "Loaded" })),
    recordStep: vi.fn(),
    ...overrides
  };
}

describe("phase15 browser navigation and managed sessions", () => {
  it("executeBrowserNavigate resolves same-document navigation without loaderId and records step", async () => {
    const recordStep = vi.fn();
    const send = vi.fn(async (method: string) => {
      if (method === "Page.navigate") return {};
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: "https://example.com/app#section?token=secret", title: "App" } } };
      }
      return {};
    });

    const res = await executeBrowserNavigate(
      { url: "https://example.com/app#section" },
      makeNavCtx({ send, recordStep })
    );

    expect(res).toEqual({
      ok: true,
      url: "https://example.com/app#section",
      title: "App"
    });
    expect(recordStep).toHaveBeenCalledWith({
      action: "navigate",
      url: "https://example.com/app#section"
    });
  });

  it("executeBrowserNavigate rejects immediately when WebSocket closes mid-navigation", async () => {
    const fakeWs = new EventEmitter();
    const send = vi.fn(async (method: string) => {
      if (method === "Page.navigate") {
        queueMicrotask(() => fakeWs.emit("close"));
        return { loaderId: "loader-1" };
      }
      return {};
    });

    await expect(
      executeBrowserNavigate(
        { url: "https://example.com/slow", timeoutMs: 5000 },
        makeNavCtx({ getWs: () => fakeWs as any, send })
      )
    ).rejects.toThrow("CDP connection closed while navigating to https://example.com/slow");
  });

  it("executeBrowserNewTab falls back to browser WebSocket and respects select=false", async () => {
    const connectTarget = vi.fn(async () => {});
    const navigate = vi.fn(async () => ({ ok: true, url: "", title: "" }));
    const createTargetViaBrowserWs = vi.fn(async () => "tab-99");
    const send = vi.fn(async () => {
      throw new Error("Target.createTarget not allowed on page session");
    });

    const res = await executeBrowserNewTab(
      { url: "https://example.com/bg?secret=1", select: false },
      makeNavCtx({ send, createTargetViaBrowserWs, connectTarget, navigate })
    );

    expect(createTargetViaBrowserWs).toHaveBeenCalledWith(
      "ws://127.0.0.1:9222/devtools/browser/abc",
      "https://example.com/bg?secret=1"
    );
    expect(connectTarget).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(res).toEqual({
      ok: true,
      targetId: "tab-99",
      url: "https://example.com/bg",
      title: "",
      selected: false
    });
  });

  it("resolveNavigableCarryoverUrlHelper sanitizes disallowed URLs to about:blank", () => {
    const assertHttp = (url: string) => {
      if (!/^https?:\/\//i.test(url)) throw new Error("blocked");
    };
    expect(resolveNavigableCarryoverUrlHelper("https://example.com/ok", assertHttp)).toBe("https://example.com/ok");
    expect(resolveNavigableCarryoverUrlHelper("chrome://settings", assertHttp)).toBe("about:blank");
    expect(resolveNavigableCarryoverUrlHelper("   ", assertHttp)).toBe("about:blank");
    expect(resolveNavigableCarryoverUrlHelper(null, assertHttp)).toBe("about:blank");
  });

  it("executeBrowserProfile and executeBrowserRecord validate status, missing profile, and recorder flow", async () => {
    const sessionCtx: BrowserManagedSessionContext = {
      assertNavigableUrl: () => {},
      safeUrl: raw => raw,
      getCloseGeneration: () => 1,
      getLaunchPromise: () => null,
      setLaunchPromise: () => {},
      getClosePromise: () => null,
      getBrowser: () => ({ pid: 1, port: 9222, close: async () => {} } as any),
      setBrowser: () => {},
      getAttachedPort: () => null,
      getHeadlessMode: () => false,
      setHeadlessMode: () => {},
      getActiveProfileName: () => "work",
      setActiveProfileName: () => {},
      getActiveProfileLock: () => null,
      setActiveProfileLock: () => {},
      isTakeoverActive: () => true,
      isRecordingActive: () => true,
      hasReadyPageSession: () => true,
      close: async () => {},
      targets: async () => [],
      connectTarget: async () => {},
      send: async () => ({}),
      navigate: async p => ({ ok: true, url: p.url, title: "" }),
      scheduleHeadlessIdleClose: () => {},
      readCurrentUrlAndTitle: async () => ({ rawUrl: "about:blank", safeUrl: "about:blank", title: "" }),
      launchAndConnectManagedBrowser: async () => ({ url: "about:blank", title: "" })
    };

    const status = await executeBrowserProfile({ action: "status" }, sessionCtx);
    expect(status).toEqual({
      ok: true,
      action: "status",
      activeProfile: "work",
      mode: "headed",
      headless: false,
      takeoverActive: true,
      recording: true
    });

    await expect(executeBrowserProfile({ action: "delete" }, sessionCtx)).rejects.toThrow(
      "profile name is required for action='delete'"
    );

    const recorder = new BrowserRecorder();
    expect(executeBrowserRecord({ action: "start" }, recorder)).toMatchObject({ ok: true, action: "start", recording: true });
    expect(executeBrowserRecord({ action: "status" }, recorder)).toMatchObject({ action: "status", recording: true });
    expect(executeBrowserRecord({ action: "stop" }, recorder)).toMatchObject({ ok: true, action: "stop", recording: false });
  });
});

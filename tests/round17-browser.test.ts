import { EventEmitter } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserManager } from "../src/agent/browser-manager.js";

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

describe("Round 17 Slice A — BrowserManager fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.NOMSOD_BROWSER_ALLOW_FILE_URL;
  });

  // ---------------------------------------------------------------------------
  // Fix 1: Handle Target.detachedFromTarget in handleMessage()
  // ---------------------------------------------------------------------------
  describe("Fix 1: Target.detachedFromTarget in handleMessage()", () => {
    it("clears session/target/dialog/inflight state and rejects pending commands for detached sessionId while keeping browser-level commands", async () => {
      const mgr = new BrowserManager();
      const ws = createFakeWs();
      (mgr as any).ws = ws;
      (mgr as any).browserWsUrl = "ws://127.0.0.1:9222/devtools/browser/1";
      (mgr as any).activeSessionId = "sess-1";
      (mgr as any).activeTargetId = "target-1";
      (mgr as any).activeDialog = { type: "alert", message: "hi", timestamp: Date.now() };
      (mgr as any).inflightRequests.set("req-1", Date.now());

      const pageCmd = (mgr as any).sendRaw("Runtime.evaluate", { expression: "1+1" }, 10_000, "sess-1");
      const browserCmd = (mgr as any).sendRaw("Target.getTargets", {}, 10_000);

      // Unrelated detached session must NOT affect active state or pending commands
      (mgr as any).handleMessage(JSON.stringify({
        method: "Target.detachedFromTarget",
        params: { sessionId: "sess-other", targetId: "target-other" }
      }));
      expect((mgr as any).activeSessionId).toBe("sess-1");
      expect((mgr as any).activeTargetId).toBe("target-1");
      expect((mgr as any).activeDialog).not.toBeNull();
      expect((mgr as any).inflightRequests.size).toBe(1);

      // Detaching the active session clears state and rejects only the session's pending command
      (mgr as any).handleMessage(JSON.stringify({
        method: "Target.detachedFromTarget",
        params: { sessionId: "sess-1" }
      }));

      await expect(pageCmd).rejects.toThrow(/CDP target detached while waiting for Runtime\.evaluate/i);
      expect((mgr as any).activeSessionId).toBeNull();
      expect((mgr as any).activeTargetId).toBeNull();
      expect((mgr as any).activeDialog).toBeNull();
      expect((mgr as any).inflightRequests.size).toBe(0);
      expect((mgr as any).hasReadyPageSession()).toBe(false);

      // Browser-level command is still pending and can resolve normally
      const sentPayloads = ws.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
      const getTargetsReq = sentPayloads.find((p: any) => p.method === "Target.getTargets");
      (mgr as any).handleMessage(JSON.stringify({ id: getTargetsReq.id, result: { targetInfos: [] } }));
      await expect(browserCmd).resolves.toEqual({ targetInfos: [] });

      await mgr.close();
    });

    it("also cleans up and rejects pending commands when matched by targetId", async () => {
      const mgr = new BrowserManager();
      const ws = createFakeWs();
      (mgr as any).ws = ws;
      (mgr as any).browserWsUrl = "ws://127.0.0.1:9222/devtools/browser/1";
      (mgr as any).activeSessionId = "sess-2";
      (mgr as any).activeTargetId = "target-2";
      (mgr as any).activeDialog = { type: "confirm", message: "ok?", timestamp: Date.now() };
      (mgr as any).inflightRequests.set("req-2", Date.now());

      const pendingCmd = (mgr as any).sendRaw("Page.navigate", { url: "https://example.com" }, 10_000, "sess-2");

      (mgr as any).handleMessage(JSON.stringify({
        method: "Target.detachedFromTarget",
        params: { targetId: "target-2" }
      }));

      await expect(pendingCmd).rejects.toThrow(/CDP target detached while waiting for Page\.navigate/i);
      expect((mgr as any).activeSessionId).toBeNull();
      expect((mgr as any).activeTargetId).toBeNull();
      expect((mgr as any).activeDialog).toBeNull();
      expect((mgr as any).inflightRequests.size).toBe(0);

      await mgr.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 2: newTab(), listTabs(), selectTab() concurrency, null checks & /json/version WS URL validation
  // ---------------------------------------------------------------------------
  describe("Fix 2: listTabs/selectTab/newTab concurrency & /json/version WS URL validation", () => {
    it("wraps listTabs() and selectTab() in withActiveOperation and aborts cleanly on close() race", async () => {
      const mgr = new BrowserManager();
      (mgr as any).attachedPort = 9222;
      (mgr as any).activeTargetId = "t1";

      let opsInList = 0;
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        opsInList = (mgr as any).activeOperations;
        return [{ id: "t1", type: "page", title: "Home", url: "https://example.com" }];
      });

      const listed = await mgr.listTabs();
      expect(opsInList).toBeGreaterThanOrEqual(1);
      expect((mgr as any).activeOperations).toBe(0);
      expect(listed.tabs).toHaveLength(1);

      // close() racing during listTabs() aborts cleanly
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        await mgr.close();
        return [{ id: "t1", type: "page", title: "Home", url: "https://example.com" }];
      });
      await expect(mgr.listTabs()).rejects.toThrow(/Browser session closed during listTabs/i);
      expect((mgr as any).activeOperations).toBe(0);

      // selectTab() runs inside withActiveOperation
      (mgr as any).attachedPort = 9222;
      let opsInSelect = 0;
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        opsInSelect = (mgr as any).activeOperations;
        return [{ id: "t2", type: "page", title: "Two", url: "https://example.org", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/2" }];
      });
      vi.spyOn(mgr as any, "connectTarget").mockResolvedValue(undefined);

      const selected = await mgr.selectTab("t2");
      expect(opsInSelect).toBeGreaterThanOrEqual(1);
      expect((mgr as any).activeOperations).toBe(0);
      expect(selected).toEqual({ ok: true, targetId: "t2", url: "https://example.org/" });
    });

    it("throws clear error instead of non-null assertion crash if browser closes after ensureBrowser()", async () => {
      const mgr = new BrowserManager();
      vi.spyOn(mgr as any, "ensureBrowser").mockImplementation(async () => {
        // Simulate ensureBrowser returning without leaving a live browser/port
        (mgr as any).browser = null;
        (mgr as any).attachedPort = null;
      });

      await expect(mgr.listTabs()).rejects.toThrow(/Browser session is closed/i);
      await expect(mgr.newTab({ url: "https://example.com" })).rejects.toThrow(/Browser session is closed/i);
    });

    it("aborts newTab() cleanly when close() races mid-flight", async () => {
      const mgr = new BrowserManager();
      (mgr as any).attachedPort = 9222;
      (mgr as any).browserWsUrl = "ws://127.0.0.1:9222/devtools/browser/1";
      (mgr as any).ws = createFakeWs();

      vi.spyOn(mgr as any, "sendRaw").mockImplementation(async () => {
        await mgr.close();
        return { targetId: "new-tab-1" };
      });

      await expect(mgr.newTab({ url: "https://example.com" })).rejects.toThrow(/Browser session closed during newTab/i);
      expect((mgr as any).activeTargetId).toBeNull();
      expect((mgr as any).activeSessionId).toBeNull();
    });

    it("validates /json/version webSocketDebuggerUrl in newTab() fallback as loopback ws: matching port", async () => {
      const mgr = new BrowserManager();
      (mgr as any).attachedPort = 9222;
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";

      vi.spyOn(mgr as any, "send").mockRejectedValue(new Error("Target.createTarget unsupported on page WS"));
      vi.spyOn(mgr as any, "discoverBrowserWsUrl").mockResolvedValue(null);

      // Non-loopback host in /json/version must be rejected
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        json: async () => ({ webSocketDebuggerUrl: "ws://evil.example:9222/devtools/browser/abc" })
      } as any);
      await expect(mgr.newTab({ url: "https://example.com", select: false })).rejects.toThrow(
        /Only loopback Chrome DevTools endpoints are allowed/i
      );

      // Mismatched port in /json/version must be rejected
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/abc" })
      } as any);
      await expect(mgr.newTab({ url: "https://example.com", select: false })).rejects.toThrow(
        /Only loopback Chrome DevTools endpoints are allowed/i
      );

      // Valid loopback ws: matching port succeeds
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
        ok: true,
        json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" })
      } as any);
      const createSpy = vi.spyOn(mgr as any, "createTargetViaBrowserWs").mockResolvedValue("tab-created");
      const res = await mgr.newTab({ url: "https://example.com", select: false });
      expect(res.ok).toBe(true);
      expect(res.targetId).toBe("tab-created");
      expect(createSpy).toHaveBeenCalledWith("ws://127.0.0.1:9222/devtools/browser/abc", "https://example.com");
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 3: URL scheme allowlist in navigate() and newTab()
  // ---------------------------------------------------------------------------
  describe("Fix 3: URL scheme allowlist in navigate() and newTab()", () => {
    const blockedUrls = [
      "javascript:alert(1)",
      "chrome://settings",
      "chrome-extension://abcdefghijklmnop/index.html",
      "edge://settings",
      "devtools://devtools/bundled/inspector.html",
      "view-source:https://example.com",
      "file:///etc/passwd"
    ];

    it("rejects disallowed schemes in both navigate() and newTab()", async () => {
      const mgr = new BrowserManager();
      for (const badUrl of blockedUrls) {
        await expect(mgr.navigate({ url: badUrl })).rejects.toThrow(/Blocked navigation to disallowed URL scheme/i);
        await expect(mgr.newTab({ url: badUrl })).rejects.toThrow(/Blocked navigation to disallowed URL scheme/i);
      }
    });

    it("allows data: in headless/managed mode but blocks data: when attached to external Chrome", async () => {
      const mgr = new BrowserManager();
      // Headless / unattached: assertNavigableUrl allows data:
      expect(() => (mgr as any).assertNavigableUrl("data:text/html,<h1>Hi</h1>")).not.toThrow();
      expect(() => (mgr as any).assertNavigableUrl("http://127.0.0.1:8080/test")).not.toThrow();
      expect(() => (mgr as any).assertNavigableUrl("https://example.com/path")).not.toThrow();
      expect(() => (mgr as any).assertNavigableUrl("about:blank")).not.toThrow();

      // Attached to external user Chrome: data: is blocked in navigate() and newTab()
      (mgr as any).attachedPort = 9222;
      await expect(mgr.navigate({ url: "data:text/html,<h1>Hi</h1>" })).rejects.toThrow(
        /Blocked navigation to disallowed URL scheme: data:/i
      );
      await expect(mgr.newTab({ url: "data:text/html,<h1>Hi</h1>" })).rejects.toThrow(
        /Blocked navigation to disallowed URL scheme: data:/i
      );
    });

    it("allows file: URLs only when NOMSOD_BROWSER_ALLOW_FILE_URL === 'true'", () => {
      const mgr = new BrowserManager();
      expect(() => (mgr as any).assertNavigableUrl("file:///C:/test.html")).toThrow(
        /Blocked navigation to disallowed URL scheme: file:/i
      );
      process.env.NOMSOD_BROWSER_ALLOW_FILE_URL = "true";
      expect(() => (mgr as any).assertNavigableUrl("file:///C:/test.html")).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 4: Guard stale WS frames in connectWs()
  // ---------------------------------------------------------------------------
  describe("Fix 4: Guard stale WS frames in connectWs()", () => {
    it("ignores frames arriving on a superseded WebSocket", async () => {
      const server = http.createServer();
      const wss = new WebSocketServer({ server });
      let serverSocket: WebSocket | null = null;
      wss.on("connection", (ws) => {
        serverSocket = ws;
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as any;

      try {
        const mgr = new BrowserManager();
        await (mgr as any).connectWs(`ws://127.0.0.1:${addr.port}/devtools/page/1`, 5000);
        const oldWs = (mgr as any).ws as WebSocket;
        const handleSpy = vi.spyOn(mgr as any, "handleMessage");

        // Replace this.ws with a different socket (simulating reconnect before old WS finishes draining)
        const replacementWs = createFakeWs();
        (mgr as any).ws = replacementWs;

        // Send a frame from the old server socket -> must be ignored
        serverSocket!.send(JSON.stringify({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [] } }));
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(handleSpy).not.toHaveBeenCalled();

        oldWs.close();
        await mgr.close();
      } finally {
        wss.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 5: ws.on("close") handler in createTargetViaBrowserWs()
  // ---------------------------------------------------------------------------
  describe("Fix 5: createTargetViaBrowserWs() rejects immediately on clean WS close", () => {
    it("rejects immediately when browser WebSocket closes cleanly before replying", async () => {
      const server = http.createServer();
      const wss = new WebSocketServer({ server });
      wss.on("connection", (ws) => {
        ws.on("message", () => {
          // Close cleanly without replying
          ws.close(1000, "bye");
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as any;

      try {
        const mgr = new BrowserManager();
        const started = Date.now();
        await expect(
          (mgr as any).createTargetViaBrowserWs(`ws://127.0.0.1:${addr.port}/devtools/browser/1`, "about:blank")
        ).rejects.toThrow("Browser WebSocket closed before Target.createTarget completed");
        expect(Date.now() - started).toBeLessThan(2000);
      } finally {
        wss.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 6: Bound readPageInfo() timeout in navigate()
  // ---------------------------------------------------------------------------
  describe("Fix 6: Bound readPageInfo() timeout in navigate()", () => {
    it("passes a bounded remaining timeout (<= 5000ms, >= 500ms) to Runtime.evaluate in readPageInfo()", async () => {
      const mgr = new BrowserManager();
      const ws = createFakeWs();
      (mgr as any).ws = ws;
      (mgr as any).activeTargetId = "t1";
      (mgr as any).attachedPort = 9222;

      const evalTimeouts: number[] = [];
      vi.spyOn(mgr as any, "send").mockImplementation(async (method: any, _params: any, timeoutMs?: any) => {
        if (method === "Page.navigate") {
          // Same-document navigation (no loaderId) triggers readPageInfo() immediately
          return {};
        }
        if (method === "Runtime.evaluate") {
          evalTimeouts.push(timeoutMs);
          return { result: { value: { title: "Demo", url: "https://example.com" } } };
        }
        return {};
      });

      // Large navigate timeout (30s) -> readPageInfo timeout capped at 5000ms
      const res1 = await mgr.navigate({ url: "https://example.com", timeoutMs: 30_000 });
      expect(res1.ok).toBe(true);
      expect(res1.title).toBe("Demo");
      expect(evalTimeouts[0]).toBe(5_000);

      // Small navigate timeout (1200ms) -> readPageInfo timeout bounded within [500, 1200]
      const res2 = await mgr.navigate({ url: "https://example.com", timeoutMs: 1_200 });
      expect(res2.ok).toBe(true);
      expect(evalTimeouts[1]).toBeGreaterThanOrEqual(500);
      expect(evalTimeouts[1]).toBeLessThanOrEqual(1_200);

      // Tiny navigate timeout (100ms) -> readPageInfo timeout floored at 500ms
      const res3 = await mgr.navigate({ url: "https://example.com", timeoutMs: 100 });
      expect(res3.ok).toBe(true);
      expect(evalTimeouts[2]).toBe(500);
    });
  });
});

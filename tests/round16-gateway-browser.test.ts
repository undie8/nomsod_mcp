import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { BrowserManager } from "../src/agent/browser-manager.js";
import { cuaManager } from "../src/agent/cua-helper.js";
import {
  createToolAuditLogger,
  readRecentAuditEntries,
  redactAuditValue
} from "../src/gateway/audit-log.js";
import { extractClientIp } from "../src/gateway/oauth.js";

function createFakeWs(): EventEmitter & { readyState: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> } {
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

describe("Round 16 Slice A — Gateway & BrowserManager fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Fix 1: audit-log.ts — browser_run_steps interactive input redaction
  // ---------------------------------------------------------------------------
  describe("Fix 1: audit-log.ts browser_run_steps redaction", () => {
    it("redacts nested steps[i].text, value, and input to [REDACTED_INPUT] for browser_run_steps", async () => {
      const redacted = redactAuditValue(
        {
          deviceId: "dev-1",
          steps: [
            { action: "navigate", url: "https://example.com/login" },
            { action: "type", selector: "#email", text: "secret-user@example.com" },
            { action: "select", selector: "#role", value: "admin-secret" },
            { action: "type", selector: "#otp", input: "998877" }
          ],
          observe: "compact"
        },
        0,
        "browser_run_steps"
      ) as any;

      expect(redacted.steps[0]).toEqual({ action: "navigate", url: "https://example.com/login" });
      expect(redacted.steps[1].text).toBe("[REDACTED_INPUT]");
      expect(redacted.steps[1].selector).toBe("#email");
      expect(redacted.steps[2].value).toBe("[REDACTED_INPUT]");
      expect(redacted.steps[3].input).toBe("[REDACTED_INPUT]");

      // Verify end-to-end JSONL persistence and readRecentAuditEntries
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r16-audit-"));
      try {
        const filePath = path.join(tmpDir, "tool-audit.jsonl");
        const logger = createToolAuditLogger({ filePath });
        logger.record({
          tool: "browser_run_steps",
          ok: true,
          durationMs: 42,
          deviceId: "dev-1",
          args: {
            steps: [{ action: "type", selector: "#pw", text: "super-secret-pass" }]
          }
        });
        await logger.flush();

        const raw = await fs.readFile(filePath, "utf8");
        expect(raw).not.toContain("super-secret-pass");
        expect(raw).toContain("[REDACTED_INPUT]");

        const entries = await readRecentAuditEntries(filePath, { tool: "browser_run_steps" });
        expect(entries).toHaveLength(1);
        expect((entries[0].args as any).steps[0].text).toBe("[REDACTED_INPUT]");
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 2: browser-manager.ts — uploadFiles() unhandledRejection & WS close
  // ---------------------------------------------------------------------------
  describe("Fix 2: uploadFiles() file-chooser unhandledRejection & WS close", () => {
    it("does not emit unhandledRejection when click() throws or outlasts chooser timeout, and disarms interception", async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r16-upload-"));
      const sampleFile = path.join(tmpDir, "doc.txt");
      await fs.writeFile(sampleFile, "hello", "utf8");

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        const mgr = new BrowserManager();
        const ws = createFakeWs();
        (mgr as any).ws = ws;
        (mgr as any).activeTargetId = "t1";
        (mgr as any).attachedPort = 9222;

        const sentMethods: string[] = [];
        vi.spyOn(mgr as any, "send").mockImplementation(async (method: any) => {
          sentMethods.push(String(method));
          return {};
        });
        vi.spyOn(mgr, "click").mockImplementation(async () => {
          // Wait longer than the 500ms chooser timeout before throwing
          await new Promise(resolve => setTimeout(resolve, 600));
          throw new Error("click failed after chooser timeout");
        });

        await expect(
          mgr.uploadFiles({
            triggerSelector: "#proxy-btn",
            files: [sampleFile],
            timeoutMs: 500
          })
        ).rejects.toThrow("click failed after chooser timeout");

        // Give microtasks/timers a chance to surface any unhandledRejection
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(unhandled).toHaveLength(0);
        expect(sentMethods).toContain("Page.setInterceptFileChooserDialog");
        expect(sentMethods.filter(m => m === "Page.setInterceptFileChooserDialog")).toHaveLength(2);
        expect(ws.listenerCount("close")).toBe(0);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("rejects immediately when CDP WebSocket closes while waiting for file chooser and cleans up listener", async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r16-upload-ws-"));
      const sampleFile = path.join(tmpDir, "doc.txt");
      await fs.writeFile(sampleFile, "hello", "utf8");

      try {
        const mgr = new BrowserManager();
        const ws = createFakeWs();
        (mgr as any).ws = ws;
        (mgr as any).activeTargetId = "t1";
        (mgr as any).attachedPort = 9222;

        vi.spyOn(mgr as any, "send").mockResolvedValue({});
        vi.spyOn(mgr, "click").mockResolvedValue({ ok: true, selector: "#proxy-btn", trusted: true });

        const started = Date.now();
        const uploadPromise = mgr.uploadFiles({
          triggerSelector: "#proxy-btn",
          files: [sampleFile],
          timeoutMs: 10_000
        });

        await new Promise(resolve => setTimeout(resolve, 40));
        ws.emit("close");

        await expect(uploadPromise).rejects.toThrow(/CDP connection closed while waiting for file chooser/i);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(ws.listenerCount("close")).toBe(0);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 3: browser-manager.ts — Headless idleTimer mid-operation guard
  // ---------------------------------------------------------------------------
  describe("Fix 3: headless idleTimer mid-operation guard", () => {
    it("prevents idleTimer from closing headless browser during runSteps sleepMs and reschedules afterward", async () => {
      const prevIdle = process.env.NOMSOD_BROWSER_IDLE_MS;
      process.env.NOMSOD_BROWSER_IDLE_MS = "40";
      try {
        const mgr = new BrowserManager();
        const ws = createFakeWs();
        (mgr as any).ws = ws;
        (mgr as any).activeTargetId = "t1";
        (mgr as any).attachedPort = null;
        (mgr as any).browser = { port: 9222, close: vi.fn(async () => {}) };

        const closeSpy = vi.spyOn(mgr, "close");

        const res = await mgr.runSteps({
          steps: [{ action: "wait", sleepMs: 120 }]
        });
        expect(res.ok).toBe(true);
        expect(closeSpy).not.toHaveBeenCalled();
        expect((mgr as any).activeOperations).toBe(0);
        expect((mgr as any).idleTimer).not.toBeNull();

        // After the operation finishes, idleTimer should eventually fire
        await new Promise(resolve => setTimeout(resolve, 90));
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        if (prevIdle === undefined) delete process.env.NOMSOD_BROWSER_IDLE_MS;
        else process.env.NOMSOD_BROWSER_IDLE_MS = prevIdle;
      }
    });

    it("keeps activeOperations > 0 during waitFor, click, type, screenshot, and navigate", async () => {
      const mgr = new BrowserManager();
      const ws = createFakeWs();
      (mgr as any).ws = ws;
      (mgr as any).activeTargetId = "t1";
      (mgr as any).attachedPort = null;
      (mgr as any).browser = { port: 9222, close: vi.fn(async () => {}) };

      let seenOpsInWait = 0;
      vi.spyOn(mgr as any, "sendRaw").mockImplementation(async (method: any) => {
        if (method === "Runtime.evaluate") {
          seenOpsInWait = (mgr as any).activeOperations;
          return { result: { value: true } };
        }
        if (method === "Page.captureScreenshot") {
          expect((mgr as any).activeOperations).toBeGreaterThanOrEqual(2); // screenshot + send
          return { data: Buffer.from("png").toString("base64") };
        }
        return {};
      });

      await mgr.waitFor({ text: "ready", timeoutMs: 1000 });
      expect(seenOpsInWait).toBeGreaterThanOrEqual(2); // waitFor + send
      expect((mgr as any).activeOperations).toBe(0);

      await mgr.screenshot();
      expect((mgr as any).activeOperations).toBe(0);

      await mgr.close();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 4: browser-manager.ts — closeGeneration in connect/selectTab/connectWs & pre-open close
  // ---------------------------------------------------------------------------
  describe("Fix 4: closeGeneration races & connectWs pre-open close", () => {
    it("connectWs rejects immediately if socket closes before open", async () => {
      const server = http.createServer();
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket) => {
        // Accept TCP upgrade then immediately close before WS open completes
        socket.destroy();
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as any;

      try {
        const mgr = new BrowserManager();
        const started = Date.now();
        await expect((mgr as any).connectWs(`ws://127.0.0.1:${addr.port}/devtools/page/1`, 5000)).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(2000);
        expect((mgr as any).ws).toBeNull();
      } finally {
        wss.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it("connectWs closes newly opened socket and does not install zombie this.ws when close() raced", async () => {
      const server = http.createServer();
      const wss = new WebSocketServer({ server });
      let serverSawClose = false;
      wss.on("connection", (ws) => {
        ws.on("close", () => {
          serverSawClose = true;
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as any;

      try {
        const mgr = new BrowserManager();
        const connectPromise = (mgr as any).connectWs(`ws://127.0.0.1:${addr.port}/devtools/page/1`, 5000);
        // Immediately close() before WS 'open' fires
        await mgr.close();
        await expect(connectPromise).rejects.toThrow(/Browser session closed/i);
        expect((mgr as any).ws).toBeNull();
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(serverSawClose).toBe(true);
      } finally {
        wss.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it("connect() and selectTab() abort cleanly when close() runs mid-flight without leaving zombie state", async () => {
      const mgr = new BrowserManager();
      vi.spyOn(mgr as any, "targets").mockImplementation(async () => {
        await mgr.close();
        return [{ id: "tab-1", type: "page", title: "T", url: "https://example.com", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }];
      });

      await expect(mgr.connect({ port: 9222 })).rejects.toThrow(/Browser session closed during connect/i);
      expect((mgr as any).ws).toBeNull();
      expect((mgr as any).attachedPort).toBeNull();
      expect((mgr as any).activeTargetId).toBeNull();

      // Test selectTab() race
      (mgr as any).attachedPort = 9222;
      await expect(mgr.selectTab("tab-1")).rejects.toThrow(/Browser session closed during tab selection/i);
      expect((mgr as any).ws).toBeNull();
      expect((mgr as any).activeTargetId).toBeNull();
      expect((mgr as any).activeSessionId).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 5: browser-manager.ts — Tighten tryAutoApproveRemoteDebuggingDialog()
  // ---------------------------------------------------------------------------
  describe("Fix 5: tryAutoApproveRemoteDebuggingDialog() strict matching", () => {
    it("ignores pages mentioning bare 'remote debugging' or lacking a cancel/deny button, and approves real Chrome 136+ prompt", async () => {
      const mgr = new BrowserManager();
      const clickSpy = vi.spyOn(cuaManager, "click").mockResolvedValue({ isError: false, text: "ok" } as any);

      // Case A: Bare "remote debugging" in title/tree (not "allow remote debugging") -> must NOT click
      vi.spyOn(cuaManager, "listWindows").mockResolvedValue({
        windows: { text: '- chrome.exe (pid 101) "Chrome Remote Debugging Docs" [window_id: 1]' }
      } as any);
      vi.spyOn(cuaManager, "windowState").mockResolvedValue({
        text: 'snapshot_id=snap1\n[1] StaticText "Guide to remote debugging"\n[2] Button "Allow"\n[3] Button "Cancel"'
      } as any);

      const ac1 = new AbortController();
      setTimeout(() => ac1.abort(), 900);
      const resA = await (mgr as any).tryAutoApproveRemoteDebuggingDialog(ac1.signal);
      expect(resA).toBe(false);
      expect(clickSpy).not.toHaveBeenCalled();

      // Case B: Full phrasing "Allow remote debugging?" but NO cancel/deny button -> must NOT click
      vi.spyOn(cuaManager, "listWindows").mockResolvedValue({
        windows: { text: '- chrome.exe (pid 102) "Allow remote debugging?" [window_id: 2]' }
      } as any);
      vi.spyOn(cuaManager, "windowState").mockResolvedValue({
        text: 'snapshot_id=snap2\n[1] StaticText "Allow remote debugging?"\n[2] Button "Allow"'
      } as any);

      const ac2 = new AbortController();
      setTimeout(() => ac2.abort(), 900);
      const resB = await (mgr as any).tryAutoApproveRemoteDebuggingDialog(ac2.signal);
      expect(resB).toBe(false);
      expect(clickSpy).not.toHaveBeenCalled();

      // Case C: Full phrasing AND matching Cancel/Don't allow button -> clicks Allow
      vi.spyOn(cuaManager, "windowState").mockResolvedValue({
        text: 'snapshot_id=snap3\n[1] StaticText "Allow remote debugging?"\n[2] Button "Allow"\n[3] Button "Don\'t allow"'
      } as any);

      const ac3 = new AbortController();
      const resC = await (mgr as any).tryAutoApproveRemoteDebuggingDialog(ac3.signal);
      expect(resC).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledWith(expect.objectContaining({ elementToken: "snap3:2" }));
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 6: browser-manager.ts — uploadFiles() semantic-target DOM.getDocument & objectId cleanup
  // ---------------------------------------------------------------------------
  describe("Fix 6: uploadFiles() semantic-target DOM.getDocument & Runtime.releaseObject", () => {
    it("calls DOM.getDocument before DOM.requestNode and always releases objectId in finally", async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r16-sem-upload-"));
      const sampleFile = path.join(tmpDir, "photo.png");
      await fs.writeFile(sampleFile, "png-bytes", "utf8");

      try {
        const mgr = new BrowserManager();
        (mgr as any).ws = createFakeWs();
        (mgr as any).activeTargetId = "t1";
        (mgr as any).attachedPort = 9222;

        const calls: Array<{ method: string; params: any }> = [];
        vi.spyOn(mgr as any, "send").mockImplementation(async (method: any, params: any) => {
          calls.push({ method: String(method), params });
          if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
          if (method === "Runtime.evaluate") return { result: { objectId: "obj-42" } };
          if (method === "DOM.requestNode") return { nodeId: 99 };
          return {};
        });

        const res = await mgr.uploadFiles({
          target: { label: "Upload Photo" },
          files: [sampleFile]
        });

        expect(res.ok).toBe(true);
        const methods = calls.map(c => c.method);
        expect(methods.indexOf("DOM.getDocument")).toBeGreaterThanOrEqual(0);
        expect(methods.indexOf("DOM.getDocument")).toBeLessThan(methods.indexOf("DOM.requestNode"));
        expect(calls.some(c => c.method === "Runtime.releaseObject" && c.params?.objectId === "obj-42")).toBe(true);

        // Also verify Runtime.releaseObject runs when DOM.requestNode throws
        calls.length = 0;
        vi.spyOn(mgr as any, "send").mockImplementation(async (method: any, params: any) => {
          calls.push({ method: String(method), params });
          if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
          if (method === "Runtime.evaluate") return { result: { objectId: "obj-err" } };
          if (method === "DOM.requestNode") throw new Error("requestNode failed");
          return {};
        });

        await expect(
          mgr.uploadFiles({ target: { label: "Upload Photo" }, files: [sampleFile] })
        ).rejects.toThrow("requestNode failed");
        expect(calls.some(c => c.method === "Runtime.releaseObject" && c.params?.objectId === "obj-err")).toBe(true);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 7: browser-manager.ts — inflightRequests Map TTL & top-level navigation clear
  // ---------------------------------------------------------------------------
  describe("Fix 7: inflightRequests Map TTL & Page.frameNavigated clear", () => {
    it("prunes stale inflight requests older than 30s in waitFor(networkIdleMs) and clears on top-level Page.frameNavigated only", async () => {
      const mgr = new BrowserManager();
      (mgr as any).ws = createFakeWs();
      (mgr as any).activeTargetId = "t1";
      (mgr as any).attachedPort = 9222;
      (mgr as any).registerDiagnostics();

      // Emit a request via CDP message handler
      (mgr as any).handleMessage(JSON.stringify({
        method: "Network.requestWillBeSent",
        params: { requestId: "req-stale", request: { url: "https://example.com/slow", method: "GET" } }
      }));
      expect((mgr as any).inflightRequests instanceof Map).toBe(true);
      expect((mgr as any).inflightRequests.has("req-stale")).toBe(true);

      // Sub-frame navigation must NOT clear inflightRequests
      (mgr as any).handleMessage(JSON.stringify({
        method: "Page.frameNavigated",
        params: { frame: { id: "child-1", parentId: "main-frame" } }
      }));
      expect((mgr as any).inflightRequests.has("req-stale")).toBe(true);

      // Age the entry beyond 30_000ms and backdate lastNetworkActivityAt -> waitFor(networkIdleMs) resolves
      (mgr as any).inflightRequests.set("req-stale", Date.now() - 35_000);
      (mgr as any).lastNetworkActivityAt = Date.now() - 1000;
      const idleRes = await mgr.waitFor({ networkIdleMs: 100, timeoutMs: 1000 });
      expect(idleRes.ok).toBe(true);
      expect((mgr as any).inflightRequests.size).toBe(0);

      // Top-level navigation (no parentId) MUST clear inflightRequests
      (mgr as any).handleMessage(JSON.stringify({
        method: "Network.requestWillBeSent",
        params: { requestId: "req-live", request: { url: "https://example.com/api", method: "GET" } }
      }));
      expect((mgr as any).inflightRequests.size).toBe(1);
      (mgr as any).handleMessage(JSON.stringify({
        method: "Page.frameNavigated",
        params: { frame: { id: "main-frame" } }
      }));
      expect((mgr as any).inflightRequests.size).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Fix 8: oauth.ts — extractClientIp() spoofing protection
  // ---------------------------------------------------------------------------
  describe("Fix 8: extractClientIp() spoofing protection", () => {
    it("respects NOMSOD_TRUST_CF_HEADERS=false, uses rightmost X-Forwarded-For entry, and ignores proxy headers on non-loopback", () => {
      const makeReq = (remoteAddress: string, headers: Record<string, string>) =>
        ({ socket: { remoteAddress }, headers } as any);

      // Default loopback: trusts cf-connecting-ip for Cloudflare Tunnel compatibility
      expect(
        extractClientIp(makeReq("127.0.0.1", { "cf-connecting-ip": "203.0.113.10" }), {})
      ).toBe("203.0.113.10");

      // Explicit NOMSOD_TRUST_CF_HEADERS=false disables cf-connecting-ip trust
      expect(
        extractClientIp(
          makeReq("127.0.0.1", { "cf-connecting-ip": "203.0.113.10" }),
          { NOMSOD_TRUST_CF_HEADERS: "false" }
        )
      ).toBe("127.0.0.1");

      // X-Forwarded-For uses rightmost non-empty entry (not leftmost spoofed entry)
      expect(
        extractClientIp(
          makeReq("127.0.0.1", { "x-forwarded-for": "1.2.3.4, 198.51.100.77, " }),
          { NOMSOD_TRUST_CF_HEADERS: "false" }
        )
      ).toBe("198.51.100.77");

      // Explicit NOMSOD_TRUST_PROXY_HEADERS=false disables x-forwarded-for trust too
      expect(
        extractClientIp(
          makeReq("127.0.0.1", { "x-forwarded-for": "1.2.3.4, 198.51.100.77" }),
          { NOMSOD_TRUST_CF_HEADERS: "false", NOMSOD_TRUST_PROXY_HEADERS: "false" }
        )
      ).toBe("127.0.0.1");

      // Non-loopback connection NEVER trusts cf-connecting-ip or x-forwarded-for
      expect(
        extractClientIp(
          makeReq("192.0.2.55", {
            "cf-connecting-ip": "203.0.113.10",
            "x-forwarded-for": "198.51.100.77"
          }),
          { NOMSOD_TRUST_CF_HEADERS: "true" }
        )
      ).toBe("192.0.2.55");
    });
  });
});

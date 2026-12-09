import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import {
  browserManager,
  normalizeBrowserKey,
  parseDevToolsActivePort,
  resolveBrowserSelector
} from "../src/agent/browser-manager.js";
import { launchBrowser, type LaunchedBrowser } from "../src/agent/browser-launcher.js";

describe("Nomsod Browser V2", () => {
  let launched: LaunchedBrowser | undefined;
  afterEach(async () => {
    await browserManager.close();
    if (launched) {
      await launched.close();
      launched = undefined;
    }
  });

  it("attaches to an approved local Chrome and runs QA without exporting credentials", async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/failed")) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end([
        "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>QA fixture</title></head><body>",
        "<button id='ok' aria-label='Tester'>Test</button>",
        "<input id='unlabeled'>",
        "<input id='password-field' type='password' value='NEVER_SHOW_THIS_PASSWORD'>",
        "<img src='data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='>",
        "<script>fetch('/failed?password=private&token=secret').catch(()=>{});</script>",
        "</body></html>"
      ].join(""));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    try {
      launched = await launchBrowser({ headless: true });
      const connected = await browserManager.connect({ port: launched.port });
      expect(connected.ok).toBe(true);
      expect(connected.mode).toBe("attached");

      const tabs = await browserManager.listTabs();
      expect(tabs.mode).toBe("attached");
      expect(tabs.tabs.length).toBeGreaterThan(0);
      expect(tabs.tabs.some(t => t.selected)).toBe(true);

      const url = "http://127.0.0.1:" + address.port + "/";
      const navigated = await browserManager.navigate({ url, timeoutMs: 18000 });
      expect(navigated.ok).toBe(true);
      await browserManager.waitFor({ selector: "#ok", visible: true, timeoutMs: 12000 });
      expect((await browserManager.hover("#ok")).ok).toBe(true);
      expect((await browserManager.keypress({ key: "Tab" })).ok).toBe(true);
      expect((await browserManager.resize({ width: 375, height: 812, mobile: true })).width).toBe(375);

      const audit = await browserManager.audit();
      expect(audit.viewport.width).toBe(375);
      expect(audit.missingImageAlt).toBe(1);
      expect(audit.unlabeledInputs).toBeGreaterThanOrEqual(1);
      let network = await browserManager.networkMessages({ failuresOnly: true });
      for (let i = 0; i < 15 && !network.requests.some(x => x.status === 404); i++) {
        await new Promise(r => setTimeout(r, 100));
        network = await browserManager.networkMessages({ failuresOnly: true });
      }
      expect(network.requests.some(x => x.status === 404)).toBe(true);
      expect(JSON.stringify(network)).not.toContain("password=private");
      expect(JSON.stringify(network)).not.toContain("token=secret");
      const dom = await browserManager.snapshot({ maxDepth: 5 });
      expect(dom.htmlSnippet).not.toContain("NEVER_SHOW_THIS_PASSWORD");
      const messages = await browserManager.consoleMessages({ errorsOnly: true });
      expect(Array.isArray(messages.messages)).toBe(true);

      const disconnected = await browserManager.close();
      expect(disconnected.ok).toBe(true);
      // The browser belongs to the caller and must not be terminated by disconnect.
      expect(launched.process.exitCode).toBeNull();
    } finally {
      await browserManager.close();
      if (launched) { await launched.close(); launched = undefined; }
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 60000);

  it("rejects non-local / invalid CDP endpoints", async () => {
    await expect(browserManager.connect({ port: 80 })).rejects.toThrow("CDP port");
  });

  it("parses DevToolsActivePort strictly for matching port and browser path", () => {
    expect(parseDevToolsActivePort("9222\n/devtools/browser/abc-123\n", 9222)).toBe(
      "ws://127.0.0.1:9222/devtools/browser/abc-123"
    );
    expect(parseDevToolsActivePort("9223\n/devtools/browser/abc-123\n", 9222)).toBeNull();
    expect(parseDevToolsActivePort("9222\n/devtools/page/abc-123\n", 9222)).toBeNull();
  });

  it("falls back to DevToolsActivePort when /json/list returns 404 (Chrome 136+ remote debugging)", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });
    const wss = new WebSocketServer({ server, path: "/devtools/browser/test-browser-id" });
    const receivedSessions: Array<{ method: string; sessionId?: string }> = [];
    let wsConnectionCount = 0;
    wss.on("connection", (ws) => {
      wsConnectionCount += 1;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        receivedSessions.push({ method: msg.method, sessionId: msg.sessionId });
        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [
                { targetId: "tab-1", type: "page", title: "Tab One", url: "https://example.com/one?secret=1" },
                { targetId: "tab-2", type: "page", title: "Tab Two", url: "https://dash.cloudflare.com/profile" }
              ]
            }
          }));
          return;
        }
        if (msg.method === "Target.attachToTarget") {
          ws.send(JSON.stringify({
            id: msg.id,
            result: { sessionId: `sess-${msg.params.targetId}` }
          }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing mock CDP port");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-cdp-"));
    const activePortFile = path.join(tmpDir, "DevToolsActivePort");
    await fs.writeFile(activePortFile, `${address.port}\n/devtools/browser/test-browser-id\n`, "utf8");
    const prevEnv = process.env.NOMSOD_CHROME_DEVTOOLS_ACTIVE_PORT;
    process.env.NOMSOD_CHROME_DEVTOOLS_ACTIVE_PORT = activePortFile;

    try {
      const connected = await browserManager.connect({ port: address.port, urlContains: "cloudflare" });
      expect(connected.ok).toBe(true);
      expect(connected.targetId).toBe("tab-2");
      expect(connected.title).toBe("Tab Two");

      const tabs = await browserManager.listTabs();
      expect(tabs.mode).toBe("attached");
      expect(tabs.tabs).toHaveLength(2);
      expect(tabs.tabs.find(t => t.id === "tab-2")?.selected).toBe(true);
      expect(tabs.tabs.find(t => t.id === "tab-1")?.url).toBe("https://example.com/one");

      const switched = await browserManager.selectTab("tab-1");
      expect(switched.ok).toBe(true);
      expect(switched.targetId).toBe("tab-1");

      expect(receivedSessions.some(e => e.method === "Page.enable" && e.sessionId === "sess-tab-2")).toBe(true);
      expect(receivedSessions.some(e => e.method === "Page.enable" && e.sessionId === "sess-tab-1")).toBe(true);
      // Single persistent browser-level WebSocket reused across getTargets, attachToTarget, listTabs, and selectTab
      expect(wsConnectionCount).toBe(1);
    } finally {
      if (prevEnv === undefined) delete process.env.NOMSOD_CHROME_DEVTOOLS_ACTIVE_PORT;
      else process.env.NOMSOD_CHROME_DEVTOOLS_ACTIVE_PORT = prevEnv;
      await browserManager.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
      wss.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("types into React 18 controlled inputs and textareas using native prototype setter + _valueTracker", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<body>
  <input id="kselect-search" aria-label="ค้นหาในรายการ" />
  <ul id="dropdown">
    <li data-name="เกียรติบัตรนักเรียน">เกียรติบัตรนักเรียน</li>
    <li data-name="ใบรับรองการทำงาน">ใบรับรองการทำงาน</li>
  </ul>
  <textarea id="notes"></textarea>
  <div id="event-log"></div>
  <script>
    // Simulate React 18 inputValueTracking.trackValueOnNode (instance property override + _valueTracker)
    function attachReact18Tracker(el, proto, onChange) {
      let currentValue = el.value;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      Object.defineProperty(el, 'value', {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(v) {
          currentValue = String(v);
          descriptor.set.call(this, v);
        }
      });
      el._valueTracker = {
        getValue() { return currentValue; },
        setValue(v) { currentValue = String(v); },
        stopTracking() {}
      };
      el.addEventListener('input', (e) => {
        const next = el.value;
        if (currentValue !== next) {
          currentValue = next;
          onChange(next, e);
        }
      });
    }

    const search = document.getElementById('kselect-search');
    const log = document.getElementById('event-log');
    const items = Array.from(document.querySelectorAll('#dropdown li'));
    attachReact18Tracker(search, HTMLInputElement.prototype, (val, evt) => {
      for (const li of items) {
        li.style.display = li.dataset.name.includes(val) ? '' : 'none';
      }
      log.textContent = JSON.stringify({
        value: val,
        isInputEvent: evt instanceof InputEvent,
        inputType: evt.inputType,
        data: evt.data,
        visibleCount: items.filter(li => li.style.display !== 'none').length
      });
    });

    const notes = document.getElementById('notes');
    attachReact18Tracker(notes, HTMLTextAreaElement.prototype, (val) => {
      notes.dataset.reactValue = val;
    });
  </script>
</body>
</html>`);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");

    try {
      launched = await launchBrowser({ headless: true });
      await browserManager.connect({ port: launched.port });
      await browserManager.navigate({ url: `http://127.0.0.1:${address.port}/`, timeoutMs: 18000 });
      await browserManager.waitFor({ selector: 'input[aria-label="ค้นหาในรายการ"]', visible: true, timeoutMs: 12000 });

      // Type Thai search text into React 18 controlled KSelect input
      const typeRes = await browserManager.type({
        selector: 'input[aria-label="ค้นหาในรายการ"]',
        text: "เกียรติบัตร",
        clearFirst: true
      });
      expect(typeRes.ok).toBe(true);
      expect(typeRes.textLength).toBe("เกียรติบัตร".length);

      const snap = await browserManager.snapshot({ selector: "#event-log", textOnly: true });
      const parsed = JSON.parse(snap.textContent || "{}");
      expect(parsed.value).toBe("เกียรติบัตร");
      expect(parsed.isInputEvent).toBe(true);
      expect(parsed.inputType).toBe("insertText");
      expect(parsed.data).toBe("เกียรติบัตร");
      expect(parsed.visibleCount).toBe(1);

      // Append mode (clearFirst: false) on controlled textarea
      await browserManager.type({ selector: "#notes", text: "Line 1", clearFirst: true });
      const appendRes = await browserManager.type({ selector: "#notes", text: " + Line 2", clearFirst: false });
      expect(appendRes.ok).toBe(true);
      expect(appendRes.textLength).toBe("Line 1 + Line 2".length);
    } finally {
      await browserManager.close();
      if (launched) {
        await launched.close();
        launched = undefined;
      }
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 60000);

  it("normalizes browser keys and @eN snapshot ref selectors", () => {
    expect(normalizeBrowserKey(" ")).toBe("Space");
    expect(normalizeBrowserKey("space")).toBe("Space");
    expect(normalizeBrowserKey("spacebar")).toBe("Space");
    expect(normalizeBrowserKey("enter")).toBe("Enter");
    expect(normalizeBrowserKey("a")).toBe("a");
    expect(normalizeBrowserKey("A")).toBe("A");

    expect(resolveBrowserSelector("@e5")).toBe('[data-nomsod-ref="e5"]');
    expect(resolveBrowserSelector(" @e12 ")).toBe('[data-nomsod-ref="e12"]');
    expect(resolveBrowserSelector("#submit-btn")).toBe("#submit-btn");
  });
});

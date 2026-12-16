import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildAxTreeSnapshot,
  fetchAxTreeSnapshot,
  highlightBackendNodeViaOverlay,
  resolveBackendNodeForInteraction,
  type CdpAxNode
} from "../src/agent/browser-axtree.js";
import {
  BrowserTabOwnershipError,
  BrowserTabSessionRegistry
} from "../src/agent/browser-tab-ownership.js";
import {
  executeBrowserScreenshot,
  executeBrowserSnapshot,
  resolveBrowserFrameContext
} from "../src/agent/browser-frame-and-snapshot.js";
import {
  clearWorkflowContinuations,
  executeBrowserSteps,
  type BrowserWorkflowDriver
} from "../src/agent/browser-workflow-runner.js";
import {
  BrowserNetworkMockController,
  buildHar12Export,
  executeBrowserEmulate,
  matchesUrlPattern
} from "../src/agent/browser-network-mock.js";
import { BrowserScreencastBuffer } from "../src/agent/browser-screencast.js";
import { browserManager } from "../src/agent/browser-manager.js";
import { executeBrowserAction, type BrowserActionManager } from "../src/agent/actions-browser.js";

describe("Browser Phase 2 Upgrades", () => {
  afterEach(async () => {
    clearWorkflowContinuations();
    await browserManager.close();
  });

  describe("2.1 CDP AXTree, backendNodeId Resolution, modalScope & Overlay Highlight (Unit)", () => {
    it("builds AXTree snapshot with backendNodeId refs and respects modalScope for aria-modal dialogs", () => {
      const nodes: CdpAxNode[] = [
        { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2", "3"] },
        { nodeId: "2", role: { value: "button" }, name: { value: "Background Action" }, backendDOMNodeId: 101 },
        {
          nodeId: "3",
          role: { value: "dialog" },
          name: { value: "Confirm Delete" },
          properties: [{ name: "modal", value: { value: true } }],
          childIds: ["4", "5"]
        },
        { nodeId: "4", role: { value: "button" }, name: { value: "Cancel" }, backendDOMNodeId: 201 },
        { nodeId: "5", role: { value: "button" }, name: { value: "Confirm" }, backendDOMNodeId: 202 }
      ];

      const scoped = buildAxTreeSnapshot(nodes, { mode: "interactive", maxDepth: 6, modalScope: true });
      expect(scoped.modalScoped).toBe(true);
      expect(scoped.refs.map(r => r.name)).toEqual(["Cancel", "Confirm"]);
      expect(scoped.refs[0]?.backendNodeId).toBe(201);
      expect(scoped.refs[1]?.backendNodeId).toBe(202);
      expect(scoped.lines.join("\n")).not.toContain("Background Action");

      const unscoped = buildAxTreeSnapshot(nodes, { mode: "interactive", maxDepth: 6, modalScope: false });
      expect(unscoped.modalScoped).toBe(false);
      expect(unscoped.refs.map(r => r.name)).toEqual(["Background Action", "Cancel", "Confirm"]);
    });

    it("resolves backendNodeId coordinates via DOM.getBoxModel and highlights via Overlay.highlightNode", async () => {
      const calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
      const send = vi.fn(async (method: string, params?: Record<string, unknown>, _timeout?: number, sessionId?: string) => {
        calls.push({ method, params, sessionId });
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-42" } };
        if (method === "DOM.getBoxModel") return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } };
        return {};
      });

      const box = await resolveBackendNodeForInteraction(42, send, "sess-oopif");
      expect(box).toEqual({
        objectId: "obj-42",
        x: 60,
        y: 40,
        rect: { x: 10, y: 20, width: 100, height: 40 }
      });
      expect(calls.some(c => c.method === "DOM.scrollIntoViewIfNeeded" && c.sessionId === "sess-oopif")).toBe(true);

      const hl = await highlightBackendNodeViaOverlay({ backendNodeId: 42, durationMs: 50, sessionId: "sess-oopif" }, send);
      expect(hl).toEqual({ ok: true, backendNodeId: 42, highlighted: true });
      expect(calls.some(c => c.method === "Overlay.highlightNode" && c.params?.backendNodeId === 42 && c.sessionId === "sess-oopif")).toBe(true);
    });

    it("gracefully falls back to DOM snapshot when Accessibility.getFullAXTree is unavailable", async () => {
      const send = vi.fn(async (method: string) => {
        if (method === "Accessibility.getFullAXTree") {
          throw new Error("Accessibility domain disabled");
        }
        return {
          result: {
            value: {
              url: "https://example.com/",
              title: "Fallback",
              lines: ["[@e1 button] Continue"],
              refs: [{ refId: "e1", role: "button", name: "Continue" }]
            }
          }
        };
      });

      const axRes = await fetchAxTreeSnapshot(send, { mode: "interactive", maxDepth: 6 });
      expect(axRes).toBeNull();

      const snap = await executeBrowserSnapshot({}, {
        ensureBrowser: vi.fn(async () => {}),
        assertNoActiveDialog: vi.fn(),
        send,
        safeUrl: raw => raw,
        isAttachedMode: () => false,
        getRefMetadata: () => new Map(),
        getHasErrors: () => false,
        getConsoleLogs: () => [],
        getLastSnapshot: () => ({ url: null, lines: [] }),
        setLastSnapshot: () => {}
      });
      expect(snap.snapshotSource).toBe("dom");
      expect(snap.htmlSnippet).toContain("Continue");
    });
  });

  describe("2.2 OOPIF Session Routing & Multi-Agent Tab Ownership (Unit)", () => {
    it("enforces multi-agent tab ownership with tab-taken and tab-closed errors and tracks popups/OOPIFs", () => {
      const reg = new BrowserTabSessionRegistry();
      reg.claimTab("tab-1", "agent-a");
      expect(reg.getOwner("tab-1")).toBe("agent-a");

      // Same owner allowed
      expect(() => reg.assertTabAccess("tab-1", "agent-a")).not.toThrow();

      // Different owner rejected with tab-taken
      try {
        reg.assertTabAccess("tab-1", "agent-b");
        expect.unreachable("expected tab-taken error");
      } catch (err) {
        expect(err).toBeInstanceOf(BrowserTabOwnershipError);
        expect((err as BrowserTabOwnershipError).code).toBe("tab-taken");
      }

      // Omitted or empty ownerId also rejected with tab-taken on an owned tab
      for (const omittedOwner of [undefined, "", "   "]) {
        try {
          reg.assertTabAccess("tab-1", omittedOwner);
          expect.unreachable("expected tab-taken error for omitted ownerId");
        } catch (err) {
          expect(err).toBeInstanceOf(BrowserTabOwnershipError);
          expect((err as BrowserTabOwnershipError).code).toBe("tab-taken");
        }
      }

      // Force override succeeds
      reg.claimTab("tab-1", "agent-b", true);
      expect(reg.getOwner("tab-1")).toBe("agent-b");

      // Closing marks tab closed and subsequent access throws tab-closed
      reg.markTabClosed("tab-1");
      try {
        reg.assertTabAccess("tab-1", "agent-b");
        expect.unreachable("expected tab-closed error");
      } catch (err) {
        expect(err).toBeInstanceOf(BrowserTabOwnershipError);
        expect((err as BrowserTabOwnershipError).code).toBe("tab-closed");
      }

      // Popup & OOPIF session tracking
      reg.recordPopup({ targetId: "popup-1", openerId: "tab-1", url: "https://auth.example/login", title: "Login", createdAt: Date.now() });
      expect(reg.getPopup("popup-1")?.openerId).toBe("tab-1");
      reg.registerOopifSession({ sessionId: "oopif-s1", targetId: "frame-x", url: "https://payments.example/form", title: "Pay" });
      expect(reg.getOopifSessions()).toHaveLength(1);
      reg.removeOopifSession("oopif-s1");
      expect(reg.getOopifSessions()).toHaveLength(0);
    });

    it("resolves cross-origin OOPIF frames to their attached child sessionId", async () => {
      const send = vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: "https://host.example/" },
              childFrames: [
                { frame: { id: "oopif-frame-1", parentId: "root", name: "checkout", url: "https://pay.other.example/widget" } }
              ]
            }
          };
        }
        if (method === "DOM.getFrameOwner") return { backendNodeId: 77 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: { left: 40, top: 80 } } };
        return {};
      });

      const resolved = await resolveBrowserFrameContext("checkout", {
        send,
        safeUrl: raw => raw,
        getOopifSessions: () => [
          { sessionId: "cdp-oopif-session-9", targetId: "oopif-frame-1", url: "https://pay.other.example/widget", title: "Checkout" }
        ]
      });
      expect(resolved.sessionId).toBe("cdp-oopif-session-9");
      expect(resolved.offsetX).toBe(40);
      expect(resolved.offsetY).toBe(80);
    });
  });

  describe("2.3 Chunked Continuation, Fetch Network Mocking, HAR 1.2 & Emulation (Unit)", () => {
    it("pauses browser_run_steps cleanly at chunkTimeoutMs and resumes via continuationToken", async () => {
      const executed: number[] = [];
      const deps: BrowserWorkflowDriver = {
        ensureBrowser: vi.fn(async () => {}),
        navigate: vi.fn(async () => ({ ok: true })),
        click: vi.fn(async () => {
          executed.push(executed.length + 1);
          await new Promise(r => setTimeout(r, 35));
          return { ok: true };
        }),
        type: vi.fn(async () => ({ ok: true })),
        keypress: vi.fn(async () => ({ ok: true })),
        hover: vi.fn(async () => ({ ok: true })),
        drag: vi.fn(async () => ({ ok: true })),
        scroll: vi.fn(async () => ({ ok: true })),
        selectOption: vi.fn(async () => ({ ok: true })),
        waitFor: vi.fn(async () => ({ ok: true })),
        uploadFiles: vi.fn(async () => ({ ok: true })),
        snapshot: vi.fn(async () => ({ url: "https://example.com", title: "Test", htmlSnippet: "", hasErrors: false }))
      };

      const steps = Array.from({ length: 4 }, (_, i) => ({ action: "click" as const, selector: `#b${i}` }));
      const first = await executeBrowserSteps({ steps, chunkTimeoutMs: 50 }, deps);
      expect(first.status).toBe("partial");
      expect(first.completedSteps).toBeGreaterThanOrEqual(1);
      expect(first.completedSteps).toBeLessThan(4);
      expect(first.remainingCount).toBe(4 - first.completedSteps);
      expect(first.continuationToken).toMatch(/^cont_/);

      let current = first;
      let guard = 0;
      while (current.status === "partial" && current.continuationToken && guard < 10) {
        guard += 1;
        current = await executeBrowserSteps({ continuationToken: current.continuationToken, chunkTimeoutMs: 50 }, deps);
      }
      expect(current.status).toBe("completed");
      expect(current.completedSteps).toBe(4);
      expect(current.remainingCount).toBe(0);
      expect(executed).toEqual([1, 2, 3, 4]);

      // Verify executeBrowserAction("browser.run_steps", ...) preserves saved stopOnError & observe on continuation resume
      let callCount = 0;
      const resumeDriver: BrowserWorkflowDriver = {
        ...deps,
        click: vi.fn(async () => {
          callCount += 1;
          await new Promise(r => setTimeout(r, 35));
          if (callCount === 2) throw new Error("boom step 2");
          return { ok: true };
        }),
        snapshot: vi.fn(async (p) => ({
          url: "https://example.com",
          title: "Observed",
          mode: p.mode,
          htmlSnippet: "[@e1 button] Done",
          hasErrors: false
        }))
      };
      const fakeMgr = {
        runSteps: (p: Parameters<typeof executeBrowserSteps>[0]) => executeBrowserSteps(p, resumeDriver)
      } as unknown as BrowserActionManager;

      const part1 = (await executeBrowserAction("browser.run_steps", {
        steps: [
          { action: "click", selector: "#s1" },
          { action: "click", selector: "#s2" },
          { action: "click", selector: "#s3" }
        ],
        stopOnError: false,
        observe: "compact",
        chunkTimeoutMs: 50
      }, fakeMgr)) as Awaited<ReturnType<typeof executeBrowserSteps>>;
      expect(part1.status).toBe("partial");
      expect(part1.continuationToken).toBeTruthy();

      let resumed = part1;
      let loops = 0;
      while (resumed.status === "partial" && resumed.continuationToken && loops < 5) {
        loops += 1;
        // Omit stopOnError and observe on resume to verify saved options are preserved
        resumed = (await executeBrowserAction("browser.run_steps", {
          continuationToken: resumed.continuationToken,
          chunkTimeoutMs: 50
        }, fakeMgr)) as Awaited<ReturnType<typeof executeBrowserSteps>>;
      }
      // Step 2 threw, but stopOnError=false was preserved so step 3 still ran and observe="compact" attached snapshot
      expect(callCount).toBe(3);
      expect(resumed.snapshot?.title).toBe("Observed");
    });

    it("intercepts Fetch.requestPaused rules (fulfill, abort, passthrough) and builds HAR 1.2 + emulation CDP calls", async () => {
      expect(matchesUrlPattern("https://api.example.com/v1/users", "*/v1/users")).toBe(true);
      expect(matchesUrlPattern("https://api.example.com/v2/users", "/\\/v[12]\\/users$/")).toBe(true);

      let pausedCb: ((params: Record<string, unknown>) => void) | null = null;
      const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params });
        return {};
      });
      const on = vi.fn((method: string, cb: (params: Record<string, unknown>) => void) => {
        if (method === "Fetch.requestPaused") pausedCb = cb;
        return () => {
          if (method === "Fetch.requestPaused") pausedCb = null;
        };
      });

      const controller = new BrowserNetworkMockController();
      await controller.execute(
        { action: "add", id: "r1", urlPattern: "*/api/mock", status: 201, body: '{"ok":true}' },
        { send, on }
      );
      await controller.execute(
        { action: "add", id: "r2", urlPattern: "*/api/block", abortReason: "BlockedByClient" },
        { send, on }
      );
      expect(sent.some(s => s.method === "Fetch.enable")).toBe(true);

      // Trigger mocked, blocked, and passthrough requests
      pausedCb!({ requestId: "req-1", request: { url: "https://x.test/api/mock", method: "GET" } });
      pausedCb!({ requestId: "req-2", request: { url: "https://x.test/api/block", method: "GET" } });
      pausedCb!({ requestId: "req-3", request: { url: "https://x.test/other", method: "GET" } });
      await new Promise(r => setTimeout(r, 15));

      expect(sent.some(s => s.method === "Fetch.fulfillRequest" && s.params?.requestId === "req-1" && s.params?.responseCode === 201)).toBe(true);
      expect(sent.some(s => s.method === "Fetch.failRequest" && s.params?.requestId === "req-2" && s.params?.errorReason === "BlockedByClient")).toBe(true);
      expect(sent.some(s => s.method === "Fetch.continueRequest" && s.params?.requestId === "req-3")).toBe(true);

      const listRes = await controller.execute({ action: "list" }, { send, on });
      expect(listRes.rules).toHaveLength(2);
      expect(listRes.matchedCount).toBe(2);

      await controller.execute({ action: "clear" }, { send, on });
      expect(sent.some(s => s.method === "Fetch.disable")).toBe(true);

      // HAR 1.2 export with defensive query-secret and diagnostic text redaction
      const har = buildHar12Export([
        {
          requestId: "1",
          url: "https://x.test/api/mock?token=supersecret123&page=1",
          method: "GET",
          status: 200,
          mimeType: "application/json",
          body: '{"auth":"Bearer sk-secretvalue1234567890"}',
          error: "api_key=my_secret_key_999",
          timestamp: 1700000000000
        }
      ], "Page Bearer topsecret123");
      expect(har.log.version).toBe("1.2");
      expect(har.log.entries).toHaveLength(1);
      expect(har.log.entries[0]?.request.url).toBe("https://x.test/api/mock");
      expect(har.log.entries[0]?.request.url).not.toContain("supersecret123");
      expect(har.log.entries[0]?.response.content.text).toContain("[REDACTED]");
      expect(har.log.entries[0]?.response.content.text).not.toContain("sk-secretvalue1234567890");
      expect(har.log.entries[0]?.response._error).not.toContain("my_secret_key_999");
      expect(har.log.pages[0]?.title).not.toContain("topsecret123");

      // Emulation CDP calls
      const emuSent: string[] = [];
      const emuRes = await executeBrowserEmulate(
        {
          cpuThrottlingRate: 4,
          networkPreset: "slow-3g",
          geolocation: { latitude: 13.7563, longitude: 100.5018 },
          timezoneId: "Asia/Bangkok"
        },
        async (method) => {
          emuSent.push(method);
          return {};
        }
      );
      expect(emuRes.ok).toBe(true);
      expect(emuSent).toEqual([
        "Emulation.setCPUThrottlingRate",
        "Network.emulateNetworkConditions",
        "Emulation.setGeolocationOverride",
        "Emulation.setTimezoneOverride"
      ]);
    });
  });

  describe("2.4 Screenshot Compression & Screencast Ring Buffer (Unit)", () => {
    it("forwards format, quality, and clip to Page.captureScreenshot and rejects invalid clip", async () => {
      const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const ctx = {
        ensureBrowser: vi.fn(async () => {}),
        assertNoActiveDialog: vi.fn(),
        isAttachedMode: () => false,
        send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          sent.push({ method, params });
          return { data: Buffer.from("fake-webp").toString("base64") };
        })
      };

      const res = await executeBrowserScreenshot(
        { format: "webp", quality: 65, clip: { x: 10, y: 20, width: 300, height: 200, scale: 2 } },
        ctx
      );
      expect(res.mimeType).toBe("image/webp");
      expect(res.width).toBe(600);
      expect(res.height).toBe(400);
      expect(sent[0]).toEqual({
        method: "Page.captureScreenshot",
        params: {
          format: "webp",
          quality: 65,
          clip: { x: 10, y: 20, width: 300, height: 200, scale: 2 },
          captureBeyondViewport: true
        }
      });

      await expect(
        executeBrowserScreenshot({ clip: { x: 0, y: 0, width: 0, height: 100 } }, ctx)
      ).rejects.toThrow(/Invalid screenshot clip region/i);
    });

    it("maintains latest-wins ring buffer with Page.screencastFrameAck pacing", async () => {
      let frameCb: ((params: Record<string, unknown>) => void) | null = null;
      const acks: number[] = [];
      let stopped = false;

      const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.screencastFrameAck" && typeof params?.sessionId === "number") {
          acks.push(params.sessionId);
        }
        if (method === "Page.stopScreencast") stopped = true;
        return {};
      });
      const on = vi.fn((method: string, cb: (params: Record<string, unknown>) => void) => {
        if (method === "Page.screencastFrame") frameCb = cb;
        return () => {
          if (method === "Page.screencastFrame") frameCb = null;
        };
      });

      const buf = new BrowserScreencastBuffer();
      const startStatus = await buf.startScreencast({ format: "jpeg", quality: 60, bufferSize: 2 }, { send, on });
      expect(startStatus.active).toBe(true);
      expect(startStatus.bufferSize).toBe(2);

      for (let i = 1; i <= 4; i++) {
        frameCb!({
          data: Buffer.from(`frame-${i}`).toString("base64"),
          sessionId: i * 10,
          metadata: { timestamp: 1700000000 + i, deviceWidth: 1280, deviceHeight: 720 }
        });
      }
      await new Promise(r => setTimeout(r, 15));

      const status = buf.getStatus();
      expect(status.bufferedFrames).toBe(2);
      expect(status.totalFramesReceived).toBe(4);
      expect(status.droppedFrames).toBe(2);
      expect(buf.getLatestFrame()?.sequence).toBe(4);
      expect(acks.length).toBeGreaterThanOrEqual(1);

      const stopStatus = await buf.stopScreencast(send);
      expect(stopStatus.active).toBe(false);
      expect(stopped).toBe(true);
    });
  });

  describe("Live Headless Chrome Verification (2.1, 2.2, 2.3, 2.4)", () => {
    it("verifies AXTree zero-DOM-mutation + backendNodeId + modalScope + Overlay.highlightNode + JPEG/WebP clip + screencast", async () => {
      const html = `<!doctype html><html><body style="margin:0;padding:16px;">
        <button id="bg-btn" onclick="document.getElementById('out').textContent='BG'">Background</button>
        <div role="dialog" aria-modal="true" aria-label="Checkout Modal" style="padding:16px;border:2px solid #333;background:#eee;">
          <input id="promo" aria-label="Promo Code" type="text" />
          <button id="apply-btn" onclick="document.getElementById('out').textContent='APPLIED:' + document.getElementById('promo').value">Apply Code</button>
        </div>
        <div id="out"></div>
      </body></html>`;

      await browserManager.navigate({ url: "data:text/html;charset=utf-8," + encodeURIComponent(html), timeoutMs: 15_000 });

      // 2.1 AXTree snapshot with modalScope=true (default) & zero DOM mutation
      const snap = await browserManager.snapshot({ mode: "interactive", modalScope: true });
      expect(snap.snapshotSource).toBe("axtree");
      expect(snap.modalScoped).toBe(true);
      expect(snap.htmlSnippet).toContain("Apply Code");
      expect(snap.htmlSnippet).not.toContain("Background");

      // Verify zero data-nomsod-ref attributes were injected into the live DOM BEFORE any mode="full" call!
      const rawSend = (browserManager as unknown as {
        send: (method: string, params?: Record<string, unknown>) => Promise<{ result?: { value?: unknown } }>;
      }).send.bind(browserManager);
      const refCountRes = await rawSend("Runtime.evaluate", {
        expression: "document.querySelectorAll('[data-nomsod-ref]').length",
        returnByValue: true
      });
      expect(refCountRes?.result?.value).toBe(0);

      // Type & click via backendNodeId, and highlight via Overlay
      const inputRefMatch = snap.htmlSnippet.match(/@(e\d+)[^\n]*Promo Code/);
      const btnRefMatch = snap.htmlSnippet.match(/@(e\d+)[^\n]*Apply Code/);
      expect(inputRefMatch).toBeTruthy();
      expect(btnRefMatch).toBeTruthy();

      const hl = await browserManager.highlightElement({ selector: `@${btnRefMatch![1]}`, durationMs: 100 });
      expect(hl.ok).toBe(true);
      expect(hl.highlighted).toBe(true);

      await browserManager.type({ selector: `@${inputRefMatch![1]}`, text: "SAVE20" });
      await browserManager.click({ selector: `@${btnRefMatch![1]}` });
      const outSnap = await browserManager.snapshot({ textOnly: true, selector: "#out" });
      expect(outSnap.textContent).toBe("APPLIED:SAVE20");

      // Verify AXTree backendNodeId click rejects occluded elements unless force: true
      await rawSend("Runtime.evaluate", {
        expression: `(() => {
          const btn = document.getElementById('apply-btn');
          const r = btn.getBoundingClientRect();
          const shield = document.createElement('div');
          shield.id = 'click-shield';
          shield.style.cssText = 'position:fixed;z-index:9999;background:rgba(0,0,0,0.2);left:' + r.left + 'px;top:' + r.top + 'px;width:' + Math.max(r.width, 40) + 'px;height:' + Math.max(r.height, 40) + 'px;';
          document.body.appendChild(shield);
        })()`,
        returnByValue: true
      });
      await expect(
        browserManager.click({ selector: `@${btnRefMatch![1]}`, actionTimeoutMs: 150 })
      ).rejects.toThrow(/covered by.*#click-shield/i);
      await rawSend("Runtime.evaluate", {
        expression: "document.getElementById('click-shield')?.remove()",
        returnByValue: true
      });

      // 2.4 JPEG + WebP + clip screenshots
      const pngShot = await browserManager.screenshot({ format: "png" });
      const jpegClip = await browserManager.screenshot({
        format: "jpeg",
        quality: 60,
        clip: { x: 0, y: 0, width: 220, height: 140 }
      });
      const webpShot = await browserManager.screenshot({ format: "webp", quality: 70 });
      expect(pngShot.mimeType).toBe("image/png");
      expect(jpegClip.mimeType).toBe("image/jpeg");
      expect(jpegClip.width).toBe(220);
      expect(jpegClip.height).toBe(140);
      expect(jpegClip.bytes).toBeGreaterThan(100);
      expect(webpShot.mimeType).toBe("image/webp");
      expect(webpShot.bytes).toBeGreaterThan(100);

      // 2.4 Screencast start -> trigger paint -> latest frame received -> stop
      const scStart = await browserManager.screencast({ action: "start", format: "jpeg", quality: 65, bufferSize: 4 });
      expect(scStart.ok).toBe(true);
      expect(scStart.active).toBe(true);
      let latestFrame: { data?: string; mimeType?: string } | null = null;
      let totalFramesReceived = 0;
      for (let attempt = 0; attempt < 20; attempt++) {
        await rawSend("Runtime.evaluate", {
          expression: `document.getElementById('out').textContent = 'FRAME_' + ${attempt}`,
          returnByValue: true
        });
        await new Promise(r => setTimeout(r, 75));
        const scLatest = (await browserManager.screencast({ action: "latest" })) as {
          ok?: boolean;
          frame?: { data?: string; mimeType?: string } | null;
          status?: { totalFramesReceived?: number };
        };
        totalFramesReceived = scLatest.status?.totalFramesReceived ?? 0;
        if (scLatest.frame && typeof scLatest.frame.data === "string" && scLatest.frame.data.length > 0) {
          latestFrame = scLatest.frame;
          break;
        }
      }
      expect(totalFramesReceived).toBeGreaterThanOrEqual(1);
      expect(latestFrame?.mimeType).toBe("image/jpeg");
      expect((latestFrame?.data ?? "").length).toBeGreaterThan(100);
      const scStop = await browserManager.screencast({ action: "stop" });
      expect(scStop.ok).toBe(true);
      expect(scStop.active).toBe(false);
    }, 30_000);

    it("verifies Fetch.enable network mock, HAR 1.2 export, emulation, Web Vitals, and tab ownership/closeTab on live Chrome", async () => {
      const server = http.createServer((req, res) => {
        if (req.url === "/api/real") {
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ source: "server" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(`<!doctype html><html><head><title>Phase2 Live</title></head><body>
          <h1>Phase 2 Live Page</h1>
          <div id="api-result">pending</div>
          <div id="tz-result">pending</div>
          <button id="fetch-btn" onclick="fetch('/api/mocked').then(r=>r.json()).then(d=>{document.getElementById('api-result').textContent=d.source}).catch(e=>{document.getElementById('api-result').textContent='ERR'})">Fetch</button>
          <button id="tz-btn" onclick="document.getElementById('tz-result').textContent=Intl.DateTimeFormat().resolvedOptions().timeZone">TZ</button>
        </body></html>`);
      });

      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}/`;

      try {
        await browserManager.navigate({ url: baseUrl, timeoutMs: 15_000 });
        // Wait for Chrome to emit at least one LCP paint entry before user input stops LCP observation
        const rawSend = (browserManager as unknown as {
          send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
        }).send.bind(browserManager);
        await rawSend("Runtime.evaluate", {
          expression: `new Promise(resolve => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(true); } };
            try {
              const obs = new PerformanceObserver(list => {
                if (list.getEntries().length > 0) { obs.disconnect(); finish(); }
              });
              obs.observe({ type: 'largest-contentful-paint', buffered: true });
            } catch { finish(); }
            setTimeout(finish, 1500);
          })`,
          awaitPromise: true,
          returnByValue: true
        });

        // 2.3 Fetch.enable network mock
        const mockAdd = await browserManager.networkMock({
          action: "add",
          id: "mock-api",
          urlPattern: "*/api/mocked",
          status: 200,
          body: JSON.stringify({ source: "cdp-fetch-mock" })
        });
        expect(mockAdd.ok).toBe(true);
        expect(mockAdd.rules).toHaveLength(1);

        await browserManager.click({ selector: "#fetch-btn" });
        await browserManager.waitFor({ text: "cdp-fetch-mock", timeoutMs: 5000 });
        const apiSnap = await browserManager.snapshot({ textOnly: true, selector: "#api-result" });
        expect(apiSnap.textContent).toBe("cdp-fetch-mock");

        await browserManager.networkMock({ action: "clear" });

        // 2.3 HAR 1.2 export
        const netHar = await browserManager.networkMessages({ format: "har", limit: 20 });
        expect(netHar.har?.log.version).toBe("1.2");
        expect(netHar.har?.log.entries.length).toBeGreaterThanOrEqual(1);

        // 2.3 Emulation (timezone + CPU + network preset)
        const emu = await browserManager.emulate({
          cpuThrottlingRate: 2,
          networkPreset: "4g",
          timezoneId: "Asia/Tokyo"
        });
        expect(emu.ok).toBe(true);
        await browserManager.click({ selector: "#tz-btn" });
        const tzSnap = await browserManager.snapshot({ textOnly: true, selector: "#tz-result" });
        expect(tzSnap.textContent).toBe("Asia/Tokyo");

        // 2.3 Audit Web Vitals (verify real PerformanceObserver-collected LCP/TTFB/CLS after paint)
        const audit = await browserManager.audit();
        expect(audit.webVitals).toBeDefined();
        expect(typeof audit.webVitals?.ttfbMs).toBe("number");
        expect(audit.webVitals!.ttfbMs!).toBeGreaterThanOrEqual(0);
        expect(typeof audit.webVitals?.cls).toBe("number");
        expect(audit.webVitals!.cls!).toBeGreaterThanOrEqual(0);
        expect(typeof audit.webVitals?.lcpMs).toBe("number");
        expect(audit.webVitals!.lcpMs!).toBeGreaterThan(0);

        // 2.2 Multi-agent tab ownership + closeTab
        const opened = await browserManager.newTab({ url: baseUrl, select: true, ownerId: "agent-alpha" });
        expect(opened.ok).toBe(true);
        expect(opened.ownerId).toBe("agent-alpha");

        await expect(
          browserManager.selectTab(opened.targetId, { ownerId: "agent-beta" })
        ).rejects.toThrow(/tab-taken/i);

        const forcedSelect = await browserManager.selectTab(opened.targetId, { ownerId: "agent-beta", force: true });
        expect(forcedSelect.ok).toBe(true);
        expect(forcedSelect.ownerId).toBe("agent-beta");

        const closed = await browserManager.closeTab({ targetId: opened.targetId, ownerId: "agent-beta" });
        expect(closed.ok).toBe(true);
        expect(closed.targetId).toBe(opened.targetId);

        await expect(
          browserManager.selectTab(opened.targetId, { ownerId: "agent-beta" })
        ).rejects.toThrow(/tab-closed/i);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 30_000);
  });
});

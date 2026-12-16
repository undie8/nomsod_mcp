import { describe, expect, it, vi } from "vitest";
import {
  executeBrowserSnapshot,
  resolveBrowserFrameContext
} from "../src/agent/browser-frame-and-snapshot.js";
import {
  dispatchTrustedMouseClick,
  executeBrowserKeypress,
  executeBrowserResize
} from "../src/agent/browser-input-actions.js";

describe("Phase 13: Extracted browser frame, snapshot & input action modules", () => {
  it("resolveBrowserFrameContext resolves nested iframes and accumulates frame owner offsets", async () => {
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: "https://example.com/app?token=secret" },
            childFrames: [
              {
                frame: { id: "child-1", parentId: "root", name: "outer", url: "https://example.com/outer" },
                childFrames: [
                  {
                    frame: { id: "child-2", parentId: "child-1", name: "payment", url: "https://pay.example.com/card" }
                  }
                ]
              }
            ]
          }
        };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 42 };
      }
      if (method === "DOM.getFrameOwner") {
        return { backendNodeId: params?.frameId === "child-2" ? 200 : 100 };
      }
      if (method === "DOM.resolveNode") {
        return params?.backendNodeId === 200
          ? { object: { objectId: "obj-200" } }
          : { object: {} }; // forces DOM.getBoxModel fallback for child-1
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { left: 15, top: 25 } } };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [100, 200, 300, 200] } };
      }
      return {};
    });

    const resolved = await resolveBrowserFrameContext("payment", {
      send,
      safeUrl: raw => raw.split("?")[0]
    });

    expect(resolved).toEqual({
      executionContextId: 42,
      frameInfo: { id: "child-2", name: "payment", url: "https://pay.example.com/card" },
      offsetX: 115,
      offsetY: 225,
      offsetResolved: true
    });

    await expect(
      resolveBrowserFrameContext("nonexistent-frame", {
        send,
        safeUrl: raw => raw.split("?")[0]
      })
    ).rejects.toThrow(/Frame not found.*Available frames \(3\)/);
  });

  it("executeBrowserSnapshot updates refMetadata, applies query/diff, and tracks truncation", async () => {
    const refMetadata = new Map();
    let lastSnapshot = { url: "", lines: [] as string[] };
    let callCount = 0;

    const ctx = {
      ensureBrowser: vi.fn(async () => {}),
      assertNoActiveDialog: vi.fn(() => {}),
      send: vi.fn(async () => {
        callCount += 1;
        return {
          result: {
            value: {
              url: "https://example.com/dashboard?session=abc",
              title: "Dashboard",
              lines:
                callCount === 1
                  ? ["@e1 button \"Save\"", "@e2 link \"Docs\""]
                  : ["@e1 button \"Save\"", "@e2 link \"Docs\"", "@e3 button \"Publish\""],
              refs: [
                { refId: "e1", role: "button", name: "Save" },
                { refId: "e3", role: "button", name: "Publish" }
              ]
            }
          }
        };
      }),
      safeUrl: (raw: string) => raw.split("?")[0],
      isAttachedMode: () => false,
      getRefMetadata: () => refMetadata,
      getHasErrors: () => false,
      getConsoleLogs: () => [],
      getLastSnapshot: () => lastSnapshot,
      setLastSnapshot: (url: string, lines: string[]) => {
        lastSnapshot = { url, lines };
      }
    };

    const first = await executeBrowserSnapshot({}, ctx);
    expect(first.url).toBe("https://example.com/dashboard");
    expect(first.refCount).toBe(2);
    expect(refMetadata.get("e1")?.name).toBe("Save");

    const second = await executeBrowserSnapshot({ diff: true }, ctx);
    expect(second.htmlSnippet).toContain("Publish");
    expect(second.diffStats?.added).toBe(1);
  });

  it("executeBrowserKeypress and executeBrowserResize validate inputs and compute modifier masks", async () => {
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const recordStep = vi.fn();
    const ctx = {
      ensureBrowser: vi.fn(async () => {}),
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params });
        return {};
      }),
      recordStep
    };

    const keyRes = await executeBrowserKeypress({ key: "Enter", modifiers: ["Control", "Shift"] }, ctx);
    expect(keyRes).toEqual({ ok: true, key: "Enter" });
    expect(sent[0]).toEqual({
      method: "Input.dispatchKeyEvent",
      params: { type: "keyDown", key: "Enter", code: "Enter", modifiers: 10, windowsVirtualKeyCode: 13 }
    });
    expect(recordStep).toHaveBeenCalledWith({ action: "keypress", key: "Enter", modifiers: ["Control", "Shift"] });

    await expect(executeBrowserKeypress({ key: "F99" }, ctx)).rejects.toThrow(/Unsupported key/);

    const resizeRes = await executeBrowserResize({ width: 1280, height: 720, mobile: false, deviceScaleFactor: 2 }, ctx);
    expect(resizeRes).toEqual({ ok: true, width: 1280, height: 720, mobile: false });
    await expect(executeBrowserResize({ width: 100, height: 720 }, ctx)).rejects.toThrow(/Invalid viewport size/);
  });

  it("dispatchTrustedMouseClick unblocks promptly when a synchronous JS dialog opens on mouseReleased", async () => {
    let dialogListener: (() => void) | undefined;
    const send = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
        // Simulate Chrome blocking mouseReleased ACK until dialog is handled
        return new Promise<Record<string, unknown>>(() => {
          setTimeout(() => dialogListener?.(), 15);
        });
      }
      return Promise.resolve({});
    });
    const on = vi.fn((method: string, cb: (_params: any) => void) => {
      if (method === "Page.javascriptDialogOpening") {
        dialogListener = () => cb({});
      }
      return () => {
        dialogListener = undefined;
      };
    });

    await dispatchTrustedMouseClick(100.4, 200.6, "left", 1, { send, on });
    expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.objectContaining({ type: "mousePressed", x: 100, y: 201 }));
    expect(dialogListener).toBeUndefined();
  });
});

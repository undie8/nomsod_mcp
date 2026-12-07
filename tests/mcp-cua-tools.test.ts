import http from "node:http";
import type { AddressInfo } from "node:net";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNomsodMcpHandler, MCP_MAX_REQUEST_BODY_BYTES } from "../src/gateway/mcp.js";
import type { ComputerHub } from "../src/gateway/hub-client.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function startFixture(overrides?: Partial<ComputerHub>) {
  const calls: Array<{ deviceId: string; method: string; params: unknown; timeoutMs?: number }> = [];
  const tinyPng = Buffer.from("fake-window-png").toString("base64");

  const request = vi.fn(async (deviceId: string, method: string, params?: unknown, timeoutMs?: number) => {
    calls.push({ deviceId, method, params, timeoutMs });
    if (method === "desktop.status") {
      return { ok: true, enabled: true, installed: true, connected: true, platform: "win32", arch: "x64" };
    }
    if (method === "desktop.list_windows") {
      return {
        ok: true,
        engine: "background",
        windows: [{ id: 200, windowId: 200, title: "Notepad", processName: "notepad.exe", pid: 100 }]
      };
    }
    if (method === "desktop.inspect_window") {
      return {
        ok: true,
        tool: "get_window_state",
        isError: false,
        text: "window tree",
        structuredContent: { elements: [{ element_token: "s1:1" }] },
        images: [{ data: tinyPng, mimeType: "image/png", bytes: Buffer.byteLength(tinyPng, "base64") }],
        durationMs: 25
      };
    }
    if (method === "desktop.click" && !(params as Record<string, unknown>)?.elementToken && !(params as Record<string, unknown>)?.pid) {
      return { ok: true, x: 10, y: 20, button: "left", double: false };
    }
    if (method === "desktop.action" && (params as { action?: string })?.action === "broken_tool") {
      return {
        ok: false,
        tool: "broken_tool",
        isError: true,
        text: "stale_element_token",
        images: [],
        durationMs: 2,
        error: "stale_element_token"
      };
    }
    return {
      ok: true,
      tool: method.replace("desktop.", ""),
      isError: false,
      text: "ok",
      images: [],
      durationMs: 10
    };
  });

  const createTempMedia = vi.fn(async () => ({
    token: "tok-1",
    url: "https://mcp.nomsod.net/media/tok-1",
    mimeType: "image/png",
    bytes: 15,
    expiresAt: Date.now() + 600_000,
    ttlSeconds: 600
  }));

  const handler = createNomsodMcpHandler({
    listDevices: async () => [],
    request,
    createTempMedia,
    ...overrides
  });
  cleanup.push(() => handler.close());

  const nodeHandler = toNodeHandler(handler, { maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
  const server = http.createServer((req, res) => void nodeHandler(req, res));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  );

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

  async function callTool(name: string, args: Record<string, unknown>, id = 1) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    if (response.headers.get("content-type")?.includes("application/json")) {
      return JSON.parse(raw).result;
    }
    const line = raw.split(/\r?\n/).find(l => l.startsWith("data: "));
    expect(line).toBeDefined();
    return JSON.parse(line!.slice(6)).result;
  }

  return { callTool, calls, request, createTempMedia, tinyPng };
}

describe("Unified Nomsod desktop_* MCP tools", () => {
  it("routes all unified desktop_* tools to exact desktop.* agent methods with appropriate timeouts", async () => {
    const { callTool, calls } = await startFixture();

    await callTool("desktop_status", { deviceId: "undie", includeHealthReport: true, includeActions: true }, 1);
    await callTool("desktop_list_windows", { deviceId: "undie", app: "Notepad", includeApps: true }, 2);
    await callTool("desktop_inspect_window", { deviceId: "undie", pid: 100, windowId: 200 }, 3);
    await callTool("desktop_verify_window", { deviceId: "undie", pid: 100, windowId: 200, expect: [{ window: { exists: true } }] }, 4);
    await callTool("desktop_click", { deviceId: "undie", pid: 100, windowId: 200, elementToken: "s1:1" }, 5);
    await callTool("desktop_click", { deviceId: "undie", x: 10, y: 20, button: "left" }, 6);
    await callTool("desktop_set_value", { deviceId: "undie", pid: 100, elementToken: "s1:2", value: "abc" }, 7);
    await callTool("desktop_invoke_menu", { deviceId: "undie", pid: 100, windowId: 200, path: ["File", "Save"] }, 8);
    await callTool("desktop_run_steps", { deviceId: "undie", steps: [{ click: { role: "button", name: "OK" } }] }, 9);
    await callTool("desktop_run_script", { deviceId: "undie", script: "return 42;", timeoutMs: 60_000 }, 10);
    await callTool("desktop_action", { deviceId: "undie", action: "launch_app", arguments: { name: "Calculator" } }, 11);

    expect(calls.map(c => c.method)).toEqual([
      "desktop.status",
      "desktop.list_windows",
      "desktop.inspect_window",
      "desktop.verify_window",
      "desktop.click",
      "desktop.click",
      "desktop.set_value",
      "desktop.invoke_menu",
      "desktop.run_steps",
      "desktop.run_script",
      "desktop.action"
    ]);
    expect(calls[8].timeoutMs).toBe(165_000);
    expect(calls[9].timeoutMs).toBe(105_000);
    expect(calls[10].timeoutMs).toBe(75_000);
  });

  it("attaches temp media preview links and image blocks without embedding raw base64 in JSON text", async () => {
    const { callTool, createTempMedia, tinyPng } = await startFixture();

    const result = await callTool("desktop_inspect_window", {
      deviceId: "mac",
      pid: 42,
      windowId: 99,
      previewTtlSeconds: 300,
      oneTimeView: true
    });

    expect(result.isError).toBeUndefined();
    expect(createTempMedia).toHaveBeenCalledTimes(1);
    expect(result.content).toHaveLength(2);
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).not.toContain(tinyPng);

    const meta = JSON.parse(result.content[0].text);
    expect(meta.imageCount).toBe(1);
    expect(meta.previewUrl).toBe("https://mcp.nomsod.net/media/tok-1");
    expect(meta.previewMaxViews).toBe(1);

    expect(result.content[1]).toEqual({
      type: "image",
      data: tinyPng,
      mimeType: "image/png"
    });
  });

  it("propagates isError=true from background desktop engine failures", async () => {
    const { callTool } = await startFixture();
    const res = await callTool("desktop_action", { deviceId: "undie", action: "broken_tool" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.error).toBe("stale_element_token");
  });

  it("rejects out-of-range Zod arguments and invalid cross-field combinations before dispatch", async () => {
    const { callTool, request } = await startFixture();

    const badSteps = await callTool("desktop_run_steps", {
      deviceId: "undie",
      steps: Array.from({ length: 65 }, () => ({}))
    });
    expect(badSteps.isError).toBe(true);

    const badDelay = await callTool("desktop_run_steps", {
      deviceId: "undie",
      steps: [{}],
      delayMs: 2500
    });
    expect(badDelay.isError).toBe(true);

    const badThaiScript = await callTool("desktop_run_script", {
      deviceId: "undie",
      script: "ก".repeat(22_000)
    });
    expect(badThaiScript.isError).toBe(true);

    const badActionName = await callTool("desktop_action", {
      deviceId: "undie",
      action: "../bad-name"
    });
    expect(badActionName.isError).toBe(true);

    const bothFalse = await callTool("desktop_inspect_window", {
      deviceId: "undie",
      pid: 1,
      windowId: 1,
      includeScreenshot: false,
      includeAccessibilityTree: false
    });
    expect(bothFalse.isError).toBe(true);

    const emptyVerify = await callTool("desktop_verify_window", {
      deviceId: "undie",
      pid: 1,
      windowId: 1,
      expect: []
    });
    expect(emptyVerify.isError).toBe(true);

    const badBgClick = await callTool("desktop_click", {
      deviceId: "undie",
      pid: 1
    });
    expect(badBgClick.isError).toBe(true);

    const badRightClick = await callTool("desktop_click", {
      deviceId: "undie",
      targetKind: "desktop",
      x: 1,
      y: 2,
      action: "right_click"
    });
    expect(badRightClick.isError).toBe(true);

    expect(request).not.toHaveBeenCalled();
  });
});

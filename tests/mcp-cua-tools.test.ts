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
    if (method === "cua.status") {
      return { ok: true, enabled: true, installed: true, connected: true, platform: "win32", arch: "x64" };
    }
    if (method === "cua.list_windows") {
      return {
        ok: true,
        windows: { ok: true, tool: "list_windows", isError: false, text: "[]", images: [], durationMs: 5 }
      };
    }
    if (method === "cua.window_state") {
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
    if (method === "cua.call" && (params as { tool?: string })?.tool === "broken_tool") {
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
      tool: method.replace("cua.", ""),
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

describe("MCP Cua Driver tools", () => {
  it("routes all 10 cua_* tools to their exact agent methods with appropriate timeouts", async () => {
    const { callTool, calls } = await startFixture();

    await callTool("cua_status", { deviceId: "undie", includeHealthReport: true, includeTools: true }, 1);
    await callTool("cua_list_windows", { deviceId: "undie", app: "Notepad", includeApps: true }, 2);
    await callTool("cua_window_state", { deviceId: "undie", pid: 100, windowId: 200 }, 3);
    await callTool("cua_verify_state", { deviceId: "undie", pid: 100, windowId: 200, expect: [{ window: { exists: true } }] }, 4);
    await callTool("cua_click", { deviceId: "undie", pid: 100, windowId: 200, elementToken: "s1:1" }, 5);
    await callTool("cua_set_value", { deviceId: "undie", pid: 100, elementToken: "s1:2", value: "abc" }, 6);
    await callTool("cua_invoke_menu", { deviceId: "undie", pid: 100, windowId: 200, path: ["File", "Save"] }, 7);
    await callTool("cua_run_steps", { deviceId: "undie", steps: [{ click: { role: "button", name: "OK" } }] }, 8);
    await callTool("cua_run_script", { deviceId: "undie", script: "return 42;", timeoutMs: 60_000 }, 9);
    await callTool("cua_call", { deviceId: "undie", tool: "launch_app", arguments: { name: "Calculator" } }, 10);

    expect(calls.map(c => c.method)).toEqual([
      "cua.status",
      "cua.list_windows",
      "cua.window_state",
      "cua.verify_state",
      "cua.click",
      "cua.set_value",
      "cua.invoke_menu",
      "cua.run_steps",
      "cua.run_script",
      "cua.call"
    ]);
    expect(calls[7].timeoutMs).toBe(165_000);
    expect(calls[8].timeoutMs).toBe(105_000);
    expect(calls[9].timeoutMs).toBe(75_000);
  });

  it("attaches temp media preview links and image blocks without embedding raw base64 in JSON text", async () => {
    const { callTool, createTempMedia, tinyPng } = await startFixture();

    const result = await callTool("cua_window_state", {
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

  it("propagates isError=true from Cua Driver tool failures", async () => {
    const { callTool } = await startFixture();
    const res = await callTool("cua_call", { deviceId: "undie", tool: "broken_tool" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.error).toBe("stale_element_token");
  });

  it("rejects out-of-range Zod arguments and invalid cross-field combinations before dispatch", async () => {
    const { callTool, request } = await startFixture();

    const badSteps = await callTool("cua_run_steps", {
      deviceId: "undie",
      steps: Array.from({ length: 65 }, () => ({}))
    });
    expect(badSteps.isError).toBe(true);

    const badDelay = await callTool("cua_run_steps", {
      deviceId: "undie",
      steps: [{}],
      delayMs: 2500
    });
    expect(badDelay.isError).toBe(true);

    const badThaiScript = await callTool("cua_run_script", {
      deviceId: "undie",
      script: "ก".repeat(22_000)
    });
    expect(badThaiScript.isError).toBe(true);

    const badToolName = await callTool("cua_call", {
      deviceId: "undie",
      tool: "../bad-name"
    });
    expect(badToolName.isError).toBe(true);

    const bothFalse = await callTool("cua_window_state", {
      deviceId: "undie",
      pid: 1,
      windowId: 1,
      includeScreenshot: false,
      includeAccessibilityTree: false
    });
    expect(bothFalse.isError).toBe(true);

    const emptyVerify = await callTool("cua_verify_state", {
      deviceId: "undie",
      pid: 1,
      windowId: 1,
      expect: []
    });
    expect(emptyVerify.isError).toBe(true);

    const emptyClick = await callTool("cua_click", {
      deviceId: "undie",
      pid: 1
    });
    expect(emptyClick.isError).toBe(true);

    expect(request).not.toHaveBeenCalled();
  });
});

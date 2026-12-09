import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import {
  CuaDriverManager,
  findCuaDriverBinary,
  isCuaEnabled,
  normalizeMcpToolResult
} from "../src/agent/cua-helper.js";

const FAKE_SERVER_CODE = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let calls = 0;

function reply(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

rl.on("line", line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === "initialize") {
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-cua-driver", version: "0.69.0-test" }
      }
    });
    return;
  }
  if (req.method === "notifications/initialized") {
    return;
  }
  if (req.method === "tools/list") {
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          { name: "list_windows", description: "List windows" },
          { name: "get_window_state", description: "Inspect window" },
          { name: "run_steps", description: "Batch steps" },
          { name: "run_script", description: "QuickJS script" }
        ]
      }
    });
    return;
  }
  if (req.method === "tools/call") {
    calls += 1;
    const { name, arguments: args } = req.params;
    if (name === "slow_tool") {
      setTimeout(() => {
        reply({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "done" }] }
        });
      }, 4000);
      return;
    }
    if (name === "crash_tool") {
      process.stderr.write("simulated crash\\n");
      process.exit(42);
    }
    if (name === "error_tool") {
      reply({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "stale_element_token" }]
        }
      });
      return;
    }
    if (name === "get_window_state") {
      const tinyPng = Buffer.from("fake-png-bytes").toString("base64");
      const content = [{ type: "text", text: JSON.stringify({ pid: process.pid, calls, args }) }];
      if (args.include_screenshot !== false) {
        content.push({ type: "image", mimeType: "image/png", data: tinyPng });
      }
      reply({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content,
          structuredContent: { snapshot_id: "s1", elements: [{ element_token: "s1:1", role: "button" }] }
        }
      });
      return;
    }
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              tool: name,
              pid: process.pid,
              calls,
              args,
              argKeys: Object.keys(args || {})
            })
          }
        ]
      }
    });
    return;
  }
  reply({
    jsonrpc: "2.0",
    id: req.id,
    error: { code: -32601, message: "Method not found" }
  });
});

rl.on("close", () => {
  process.exit(0);
});
`;

let tmpDir = "";
let fakeServerPath = "";
const managers: CuaDriverManager[] = [];

function createFakeManager(extra: Partial<ConstructorParameters<typeof CuaDriverManager>[0]> = {}) {
  const mgr = new CuaDriverManager({
    binaryPath: process.execPath,
    spawnArgs: [fakeServerPath],
    idleTimeoutMs: 0,
    clientVersion: "0.4.43-test",
    ...extra
  });
  managers.push(mgr);
  return mgr;
}

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-cua-test-"));
  fakeServerPath = path.join(tmpDir, "fake-cua-mcp.mjs");
  await fs.writeFile(fakeServerPath, FAKE_SERVER_CODE, "utf8");
});

afterEach(async () => {
  for (const mgr of managers.splice(0).reverse()) {
    await mgr.close();
  }
});

afterAll(async () => {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

describe("Cua Driver config & helpers", () => {
  it("parses NOMSOD_CUA_ENABLED flags", () => {
    expect(isCuaEnabled({})).toBe(true);
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "true" })).toBe(true);
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "0" })).toBe(false);
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "false" })).toBe(false);
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "OFF" })).toBe(false);
  });

  it("finds explicit NOMSOD_CUA_BIN only when the file exists", () => {
    expect(findCuaDriverBinary({ NOMSOD_CUA_BIN: fakeServerPath })).toBe(fakeServerPath);
    expect(findCuaDriverBinary({ NOMSOD_CUA_BIN: path.join(tmpDir, "missing-bin") })).toBeNull();
  });

  it("normalizes MCP text, structuredContent, images, and error results", () => {
    const b64 = Buffer.from("hello-img").toString("base64");
    const ok = normalizeMcpToolResult(
      "get_window_state",
      {
        content: [
          { type: "text", text: '{"status":"ok"}' },
          { type: "image", mimeType: "image/jpeg", data: b64 }
        ],
        structuredContent: { count: 1 }
      },
      12
    );
    expect(ok.ok).toBe(true);
    expect(ok.isError).toBe(false);
    expect(ok.parsedText).toEqual({ status: "ok" });
    expect(ok.structuredContent).toEqual({ count: 1 });
    expect(ok.images).toEqual([{ data: b64, mimeType: "image/jpeg", bytes: 9 }]);

    const err = normalizeMcpToolResult(
      "click",
      { isError: true, content: [{ type: "text", text: "stale_element_token" }] },
      5
    );
    expect(err.ok).toBe(false);
    expect(err.isError).toBe(true);
    expect(err.error).toBe("stale_element_token");
  });
});

describe("CuaDriverManager stdio lifecycle", () => {
  it("returns clean status when disabled or missing without throwing", async () => {
    const disabled = new CuaDriverManager({ enabled: false });
    const dRes = await disabled.status();
    expect(dRes.ok).toBe(false);
    expect(dRes.enabled).toBe(false);
    expect(dRes.installed).toBe(false);

    const missing = new CuaDriverManager({ binaryPath: path.join(tmpDir, "nope.exe") });
    const mRes = await missing.status();
    expect(mRes.ok).toBe(false);
    expect(mRes.enabled).toBe(true);
    expect(mRes.installed).toBe(false);
    expect(mRes.installHint).toContain("cua.ai/driver");
  });

  it("reuses one persistent stdio child across calls and coalesces concurrent startup", async () => {
    const mgr = createFakeManager();
    const [a, b] = await Promise.all([
      mgr.listWindows({ app: "Notepad" }),
      mgr.listWindows({ app: "Calc", includeApps: true })
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.apps?.ok).toBe(true);

    const pidA = (a.windows.parsedText as { pid: number }).pid;
    const pidB = (b.windows.parsedText as { pid: number }).pid;
    expect(pidA).toBe(pidB);
    expect(mgr.isRunning()).toBe(true);

    await mgr.close();
    expect(mgr.isRunning()).toBe(false);
  });

  it("reports status with permissions, optional healthReport, and live tool list", async () => {
    const mgr = createFakeManager();
    const res = await mgr.status({ includeHealthReport: true, includeTools: true });
    expect(res.ok).toBe(true);
    expect(res.installed).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.serverInfo).toEqual({ name: "fake-cua-driver", version: "0.69.0-test" });
    expect(res.permissions?.ok).toBe(true);
    expect(res.healthReport?.ok).toBe(true);
    expect(res.toolCount).toBe(4);
    expect(res.tools?.map(t => t.name)).toContain("run_script");
  });

  it("maps typed tool arguments cleanly without sending undefined or conflicting target keys", async () => {
    const mgr = createFakeManager();

    const state = await mgr.windowState({
      pid: 123,
      windowId: 456,
      includeScreenshot: true,
      since: null,
      maxElements: 100
    });
    expect(state.images.length).toBe(1);
    expect((state.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      window_id: 456,
      include_screenshot: true,
      since: null,
      max_elements: 100
    });
    expect(state.structuredContent).toEqual({
      snapshot_id: "s1",
      elements: [{ element_token: "s1:1", role: "button" }]
    });

    const treeOnly = await mgr.windowState({
      pid: 123,
      windowId: 456,
      includeScreenshot: false
    });
    expect(treeOnly.images.length).toBe(0);

    const clickWin = await mgr.click({
      pid: 123,
      windowId: 456,
      elementToken: "s1:1",
      deliveryMode: "background"
    });
    const clickWinBody = clickWin.parsedText as { tool: string; args: Record<string, unknown>; argKeys: string[] };
    expect(clickWinBody.tool).toBe("click");
    expect(clickWinBody.args.target).toEqual({ kind: "window", pid: 123, window_id: 456 });
    expect(clickWinBody.argKeys).not.toContain("pid");
    expect(clickWinBody.argKeys).not.toContain("window_id");

    const dbl = await mgr.click({
      pid: 123,
      elementToken: "s1:1",
      action: "double_click"
    });
    const dblBody = dbl.parsedText as { tool: string; args: Record<string, unknown>; argKeys: string[] };
    expect(dblBody.tool).toBe("double_click");
    expect(dblBody.args.pid).toBe(123);
    expect(dblBody.argKeys).not.toContain("target");

    const desktopClick = await mgr.click({
      targetKind: "desktop",
      x: 50,
      y: 80,
      button: "right"
    });
    const dBody = desktopClick.parsedText as { tool: string; args: Record<string, unknown> };
    expect(dBody.tool).toBe("click");
    expect(dBody.args.button).toBe("right");
    expect(dBody.args.target).toEqual({ kind: "desktop", display_id: "primary" });

    const rClick = await mgr.click({
      pid: 123,
      windowId: 456,
      elementToken: "s1:1",
      action: "right_click"
    });
    const rBody = rClick.parsedText as { tool: string; args: Record<string, unknown>; argKeys: string[] };
    expect(rBody.tool).toBe("right_click");
    expect(rBody.args.pid).toBe(123);
    expect(rBody.args.window_id).toBe(456);
    expect(rBody.argKeys).not.toContain("target");

    const verified = await mgr.verifyState({
      pid: 123,
      windowId: 456,
      expect: [{ window: { exists: true } }],
      stableSamples: 1,
      timeoutMs: 0
    });
    expect((verified.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      window_id: 456,
      expect: [{ window: { exists: true } }],
      stable_samples: 1,
      timeout_ms: 0
    });

    const setVal = await mgr.setValue({
      pid: 123,
      elementToken: "s1:2",
      value: "สวัสดี"
    });
    expect((setVal.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      element_token: "s1:2",
      value: "สวัสดี"
    });

    const typed = await mgr.typeText({
      pid: 123,
      windowId: 456,
      elementToken: "s1:3",
      text: "พิมพ์ไทย",
      deliveryMode: "background"
    });
    expect((typed.parsedText as { tool: string; args: Record<string, unknown> }).tool).toBe("type_text");
    expect((typed.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      window_id: 456,
      element_token: "s1:3",
      text: "พิมพ์ไทย",
      delivery_mode: "background"
    });

    const singleKey = await mgr.keyPress({
      pid: 123,
      key: "enter",
      deliveryMode: "background"
    });
    expect((singleKey.parsedText as { tool: string; args: Record<string, unknown> }).tool).toBe("press_key");
    expect((singleKey.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      key: "return",
      delivery_mode: "background"
    });

    const comboKey = await mgr.keyPress({
      pid: 123,
      windowId: 456,
      key: "s",
      modifiers: ["meta", "alt"]
    });
    expect((comboKey.parsedText as { tool: string; args: Record<string, unknown> }).tool).toBe("hotkey");
    expect((comboKey.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      window_id: 456,
      keys: ["cmd", "option", "s"]
    });

    const moved = await mgr.moveCursor({
      x: 120,
      y: 240,
      pid: 123,
      windowId: 456,
      deliveryMode: "background"
    });
    expect((moved.parsedText as { tool: string; args: Record<string, unknown> }).tool).toBe("move_cursor");
    expect((moved.parsedText as { args: Record<string, unknown> }).args).toEqual({
      x: 120,
      y: 240,
      target: { kind: "window", pid: 123, window_id: 456 },
      delivery_mode: "background"
    });

    const menu = await mgr.invokeMenu({
      pid: 123,
      windowId: 456,
      path: ["File", "New Card"],
      deliveryMode: "background"
    });
    expect((menu.parsedText as { args: Record<string, unknown> }).args).toEqual({
      pid: 123,
      window_id: 456,
      path: ["File", "New Card"],
      delivery_mode: "background"
    });

    const steps = await mgr.runSteps({
      app: "Contacts",
      steps: [{ click: { role: "button", name: "Save" } }],
      delayMs: 100,
      observe: {}
    });
    expect((steps.parsedText as { args: Record<string, unknown> }).args).toEqual({
      app: "Contacts",
      steps: [{ click: { role: "button", name: "Save" } }],
      delay_ms: 100,
      observe: {}
    });

    const script = await mgr.runScript({
      script: "return await cua.listApps();",
      timeoutMs: 15_000,
      maxCalls: 50
    });
    expect((script.parsedText as { args: Record<string, unknown> }).args).toEqual({
      script: "return await cua.listApps();",
      timeout_ms: 15_000,
      max_calls: 50
    });
  });

  it("enforces local validation limits before RPC", async () => {
    const mgr = createFakeManager();
    await expect(
      mgr.windowState({ pid: 1, windowId: 1, includeScreenshot: false, includeAccessibilityTree: false })
    ).rejects.toThrow(/cannot both be false/i);

    await expect(mgr.verifyState({ pid: 1, windowId: 1, expect: [] })).rejects.toThrow(/1 to 8/i);
    await expect(mgr.click({ pid: 1 })).rejects.toThrow(/elementToken/i);
    await expect(mgr.click({ elementToken: "s1:1" })).rejects.toThrow(/pid/i);
    await expect(mgr.click({ targetKind: "desktop", x: 1, y: 2, action: "right_click" })).rejects.toThrow(/requires pid/i);
    await expect(mgr.invokeMenu({ pid: 1, windowId: 1, path: [] })).rejects.toThrow(/1 to 16/i);
    await expect(mgr.runSteps({ steps: Array.from({ length: 65 }, () => ({})) })).rejects.toThrow(/1 to 64/i);
    await expect(mgr.runScript({ script: "ก".repeat(22_000) })).rejects.toThrow(/65536/);
    await expect(mgr.rawCall({ tool: "../evil" })).rejects.toThrow(/Invalid Cua Driver tool name/i);
  });

  it("handles tool errors, timeouts, and automatic respawn after crash", async () => {
    const mgr = createFakeManager();

    const errRes = await mgr.rawCall({ tool: "error_tool" });
    expect(errRes.ok).toBe(false);
    expect(errRes.isError).toBe(true);
    expect(errRes.error).toBe("stale_element_token");

    await expect(mgr.rawCall({ tool: "slow_tool", timeoutMs: 1_000 })).rejects.toThrow(/timed out/i);

    const first = await mgr.rawCall({ tool: "ping" });
    const firstPid = (first.parsedText as { pid: number }).pid;

    await expect(mgr.rawCall({ tool: "crash_tool" })).rejects.toThrow(/simulated crash/);
    expect(mgr.isRunning()).toBe(false);

    const second = await mgr.rawCall({ tool: "ping" });
    const secondPid = (second.parsedText as { pid: number }).pid;
    expect(second.ok).toBe(true);
    expect(secondPid).not.toBe(firstPid);
  });

  it("returns compact action summaries by default and full schemas only when includeActionSchemas=true", async () => {
    const mgr = createFakeManager();
    const compact = await mgr.status({ includeTools: true });
    expect(compact.ok).toBe(true);
    expect(compact.tools && compact.tools.length).toBeGreaterThan(0);
    expect(compact.tools![0]).toHaveProperty("name");
    expect(compact.tools![0]).not.toHaveProperty("inputSchema");

    const full = await mgr.status({ includeTools: true, includeActionSchemas: true });
    expect(full.ok).toBe(true);
    expect(full.tools && full.tools.length).toBeGreaterThan(0);
    expect(full.tools![0]).toHaveProperty("name");
  });
});

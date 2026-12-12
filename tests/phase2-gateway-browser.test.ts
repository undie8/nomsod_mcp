import { describe, expect, it, vi } from "vitest";
import { createNomsodMcpHandler, parseMcpToolsets, runWithMcpRequestContext } from "../src/gateway/mcp.js";
import { normalizeOAuthResource } from "../src/gateway/oauth.js";
import { prepareShellInvocation } from "../src/agent/shell-helper.js";
import { BrowserManager } from "../src/agent/browser-manager.js";

function createFakeHub(requestImpl?: (deviceId: string, action: string, params?: any) => Promise<any>) {
  return {
    listDevices: vi.fn().mockResolvedValue([]),
    request: vi.fn().mockImplementation(requestImpl || (async () => ({ ok: true }))),
    createPreviewLink: vi.fn().mockResolvedValue(null),
    getRuntimeStatus: vi.fn().mockResolvedValue({ ok: true })
  } as any;
}

async function listToolsViaHandler(handler: ReturnType<typeof createNomsodMcpHandler>, toolsetsRaw?: string) {
  const toolsets = parseMcpToolsets(toolsetsRaw);
  const req = new Request("http://127.0.0.1:3220/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {}
    })
  });
  const res = await runWithMcpRequestContext({ toolsets }, () => handler.fetch(req));
  const text = await res.text();
  const dataLine = text.split(/\r?\n/).find((l: string) => l.startsWith("data: "));
  const parsed = dataLine ? JSON.parse(dataLine.slice(6)) : JSON.parse(text);
  return (parsed?.result?.tools || []).map((t: any) => String(t.name));
}

describe("Phase 2 — MCP Toolsets / Slim Mode", () => {
  it("parses toolset aliases and filters registered tools cleanly", async () => {
    expect(parseMcpToolsets(undefined)).toBeNull();
    expect(parseMcpToolsets("all")).toBeNull();
    expect(parseMcpToolsets("core")).toEqual(
      new Set(["cluster-context", "device-info", "filesystem", "commands-runtime"])
    );
    expect(parseMcpToolsets("core,browser")).toEqual(
      new Set(["cluster-context", "device-info", "filesystem", "commands-runtime", "browser"])
    );

    const handler = createNomsodMcpHandler(createFakeHub());
    const allTools = await listToolsViaHandler(handler);
    const slimTools = await listToolsViaHandler(handler, "core");
    const browserOnly = await listToolsViaHandler(handler, "browser");

    expect(allTools.length).toBeGreaterThan(slimTools.length);
    expect(slimTools).toContain("read_text_file");
    expect(slimTools).toContain("execute_command");
    expect(slimTools).not.toContain("browser_navigate");
    expect(slimTools).not.toContain("desktop_click");

    expect(browserOnly).toContain("browser_navigate");
    expect(browserOnly).not.toContain("read_text_file");
  });
});

describe("Phase 2 — Transfer Chunk Pipelining", () => {
  it("pipelines chunk N+1 read while chunk N is being written", async () => {
    let inFlightReads = 0;
    let maxConcurrentReadWithWrite = 0;
    let writeInFlight = false;
    const chunks = [
      { bytesRead: 4, nextOffset: 4, totalBytes: 12, eof: false, dataBase64: Buffer.from("abcd").toString("base64"), fileSha256: "deadbeef" },
      { bytesRead: 4, nextOffset: 8, totalBytes: 12, eof: false, dataBase64: Buffer.from("efgh").toString("base64") },
      { bytesRead: 4, nextOffset: 12, totalBytes: 12, eof: true, dataBase64: Buffer.from("ijkl").toString("base64") }
    ];

    const hub = createFakeHub(async (_deviceId, action, params) => {
      if (action === "fs.read_chunk") {
        inFlightReads += 1;
        if (writeInFlight) {
          maxConcurrentReadWithWrite = Math.max(maxConcurrentReadWithWrite, inFlightReads);
        }
        await new Promise(r => setTimeout(r, 15));
        inFlightReads -= 1;
        return params.offset === 0 ? chunks[0] : params.offset === 4 ? chunks[1] : chunks[2];
      }
      if (action === "fs.write_chunk") {
        writeInFlight = true;
        if (inFlightReads > 0) {
          maxConcurrentReadWithWrite = Math.max(maxConcurrentReadWithWrite, inFlightReads);
        }
        await new Promise(r => setTimeout(r, 25));
        writeInFlight = false;
        return { path: params.path, bytes: 12, sha256: "deadbeef" };
      }
      return { ok: true };
    });

    const handler = createNomsodMcpHandler(hub);
    const req = new Request("http://127.0.0.1:3220/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "transfer_file",
          arguments: {
            sourceDeviceId: "dev_a",
            sourcePath: "/tmp/a.bin",
            targetDeviceId: "dev_b",
            targetPath: "/tmp/b.bin",
            overwrite: true
          }
        }
      })
    });
    const res = await runWithMcpRequestContext({}, () => handler.fetch(req));
    const text = await res.text();
    expect(text).toContain("chunksTransferred");
    expect(maxConcurrentReadWithWrite).toBeGreaterThanOrEqual(1);
  });
});

describe("Phase 2 — Cross-OS Shell & OAuth Resource Normalization", () => {
  it("normalizes trailing slashes on OAuth resource URLs", () => {
    expect(normalizeOAuthResource("https://mcp.nomsod.net/mcp/", "https://mcp.nomsod.net/mcp")).toBe(
      "https://mcp.nomsod.net/mcp"
    );
    expect(normalizeOAuthResource("https://mcp.nomsod.net/mcp///", "https://mcp.nomsod.net/mcp")).toBe(
      "https://mcp.nomsod.net/mcp"
    );
    expect(normalizeOAuthResource(null, "https://mcp.nomsod.net/mcp")).toBe(
      "https://mcp.nomsod.net/mcp"
    );
    expect(normalizeOAuthResource("/", "https://mcp.nomsod.net/mcp/")).toBe(
      "https://mcp.nomsod.net/mcp"
    );
    expect(normalizeOAuthResource("   ", "https://mcp.nomsod.net/mcp")).toBe(
      "https://mcp.nomsod.net/mcp"
    );
  });

  it("uses login shell (-lc) for default Linux async bash invocations", async () => {
    const inv = await prepareShellInvocation({
      command: "echo hello",
      platform: "linux",
      asyncMode: true
    });
    // On Windows test runner /bin/bash doesn't exist so it falls back to /bin/sh -c;
    // on Linux/macOS with /bin/bash it uses /bin/bash -lc.
    if (inv.executable === "/bin/bash") {
      expect(inv.args[0]).toBe("-lc");
    } else {
      expect(inv.executable).toBe("/bin/sh");
      expect(inv.args[0]).toBe("-c");
    }
  });
});

describe("Phase 2 — Browser iframe Targeting & Bounded Network Bodies", () => {
  it("resolves child iframe via Page.getFrameTree + Page.createIsolatedWorld and adds offset on click", async () => {
    const bm = new BrowserManager() as any;
    bm.ensureBrowser = vi.fn().mockResolvedValue(undefined);
    bm.assertNoActiveDialog = vi.fn();
    bm.dispatchTrustedMouseClick = vi.fn().mockResolvedValue(undefined);
    bm.send = vi.fn().mockImplementation(async (method: string, params: any) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-1", url: "https://app.example.com" },
            childFrames: [
              { frame: { id: "child-2", name: "payment_frame", url: "https://pay.example.com/form" } }
            ]
          }
        };
      }
      if (method === "Page.createIsolatedWorld") {
        expect(params.frameId).toBe("child-2");
        return { executionContextId: 42 };
      }
      if (method === "DOM.getFrameOwner") {
        return { backendNodeId: 99 };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [100, 200, 500, 200, 500, 600, 100, 600] } };
      }
      if (method === "Runtime.evaluate") {
        expect(params.contextId).toBe(42);
        return { result: { value: { success: true, syntheticUsed: false, x: 15, y: 25 } } };
      }
      return {};
    });

    const res = await bm.click({ selector: "#pay-btn", frame: "payment_frame" });
    expect(res.ok).toBe(true);
    expect(res.x).toBe(115);
    expect(res.y).toBe(225);
    expect(bm.dispatchTrustedMouseClick).toHaveBeenCalledWith(115, 225, "left", 1);
  });

  it("accumulates viewport offsets across nested iframes via DOM.resolveNode + getBoundingClientRect", async () => {
    const bm = new BrowserManager() as any;
    bm.ensureBrowser = vi.fn().mockResolvedValue(undefined);
    bm.assertNoActiveDialog = vi.fn();
    bm.dispatchTrustedMouseClick = vi.fn().mockResolvedValue(undefined);
    bm.send = vi.fn().mockImplementation(async (method: string, params: any) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-1", url: "https://app.example.com" },
            childFrames: [
              {
                frame: { id: "outer-2", name: "outer", url: "https://outer.example.com" },
                childFrames: [
                  { frame: { id: "inner-3", name: "inner", url: "https://inner.example.com" } }
                ]
              }
            ]
          }
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
      if (method === "DOM.getFrameOwner") {
        return { backendNodeId: params.frameId === "inner-3" ? 30 : 20 };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params.objectId === "obj-30") return { result: { value: { left: 40, top: 60 } } };
        if (params.objectId === "obj-20") return { result: { value: { left: 100, top: 50 } } };
      }
      if (method === "Runtime.evaluate") {
        expect(params.contextId).toBe(77);
        return { result: { value: { success: true, syntheticUsed: false, x: 10, y: 15 } } };
      }
      return {};
    });

    const res = await bm.click({ selector: "#go", frame: "inner" });
    expect(res.ok).toBe(true);
    expect(res.x).toBe(150);
    expect(res.y).toBe(125);
  });

  it("captures bounded redacted text/JSON response bodies in networkMessages when includeBodies=true", async () => {
    const bm = new BrowserManager() as any;
    bm.ensureBrowser = vi.fn().mockResolvedValue(undefined);
    bm.networkRequests = [
      { requestId: "req-1", method: "GET", url: "https://api.example.com/v1/items", type: "Fetch", mimeType: "application/json", status: 200, timestamp: 1000 },
      { requestId: "req-2", method: "GET", url: "https://cdn.example.com/logo.png", type: "Image", mimeType: "image/png", status: 200, timestamp: 1001 }
    ];
    bm.send = vi.fn().mockImplementation(async (method: string, params: any) => {
      if (method === "Network.getResponseBody" && params.requestId === "req-1") {
        return {
          base64Encoded: false,
          body: JSON.stringify({ ok: true, token: "secret", padding: "x".repeat(400) })
        };
      }
      return {};
    });

    const res = await bm.networkMessages({ includeBodies: true, maxBodyBytes: 256 });
    expect(res.requests).toHaveLength(2);
    expect(res.requests[0].body).toBeDefined();
    expect(res.requests[0].body!.length).toBeLessThanOrEqual(256);
    expect(res.requests[0].bodyTruncated).toBe(true);
    expect(res.requests[1].body).toBeUndefined();
  });
});

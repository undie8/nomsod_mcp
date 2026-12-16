import http from "node:http";
import type { AddressInfo } from "node:net";
import { URL } from "node:url";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TempMediaStore } from "../src/supervisor/temp-media.js";
import { createNomsodMcpHandler, MCP_MAX_REQUEST_BODY_BYTES } from "../src/gateway/mcp.js";

const TEST_PUBLIC_BASE = ["https", "mcp.local.test"].join("://");
const LOCAL_SCHEME = ["http", "127.0.0.1"].join("://");
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

async function startTempMediaServer(
  store: TempMediaStore,
  peerProvider?: () => Promise<string[]>
): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `${LOCAL_SCHEME}`);
    if (await store.serveHttp(req, res, url, peerProvider)) return;
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `${LOCAL_SCHEME}:${(server.address() as AddressInfo).port}`;
}

async function parseMcpResponse(response: Response) {
  const raw = await response.text();
  if (response.headers.get("content-type")?.includes("application/json")) return JSON.parse(raw);
  const line = raw.split(/\r?\n/).find(value => value.startsWith("data: "));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice(6));
}

describe("TempMediaStore", () => {
  it("creates temporary image links with 10-minute default TTL and serves bytes with security headers", async () => {
    let clock = 1_700_000_000_000;
    const store = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0,
      now: () => clock
    });
    cleanup.push(() => store.stop());

    const payload = Buffer.from("fake-png-bytes");
    const created = store.create({
      base64: payload.toString("base64"),
      mimeType: "image/png",
      filename: "screenshot.png"
    });

    expect(created.ttlSeconds).toBe(600);
    expect(created.expiresAt).toBe(clock + 600_000);
    expect(created.bytes).toBe(payload.length);
    expect(created.url).toBe(`${TEST_PUBLIC_BASE}/m/${created.token}`);

    const baseUrl = await startTempMediaServer(store);
    const res = await fetch(`${baseUrl}/m/${created.token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(Buffer.from(await res.arrayBuffer()).equals(payload)).toBe(true);

    // Advance clock past 10 minutes -> expired
    clock += 600_000;
    const expiredRes = await fetch(`${baseUrl}/m/${created.token}`);
    expect(expiredRes.status).toBe(404);
    expect(store.stats().items).toBe(0);
  });

  it("forces download disposition for SVG to prevent origin XSS", async () => {
    const store = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0
    });
    cleanup.push(() => store.stop());

    const svgText = "<svg><rect width=\"10\" height=\"10\"/></svg>";
    const created = store.create({
      base64: Buffer.from(svgText).toString("base64"),
      mimeType: "image/svg+xml",
      filename: "diagram.svg"
    });

    const baseUrl = await startTempMediaServer(store);
    const res = await fetch(`${baseUrl}/m/${created.token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("supports maxViews and does not consume views on HEAD requests", async () => {
    const store = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0
    });
    cleanup.push(() => store.stop());

    const created = store.create({
      base64: Buffer.from("one-time-image").toString("base64"),
      mimeType: "image/png",
      maxViews: 1
    });

    const baseUrl = await startTempMediaServer(store);
    const headRes = await fetch(`${baseUrl}/m/${created.token}`, { method: "HEAD" });
    expect(headRes.status).toBe(200);

    const firstGet = await fetch(`${baseUrl}/m/${created.token}`);
    expect(firstGet.status).toBe(200);

    const secondGet = await fetch(`${baseUrl}/m/${created.token}`);
    expect(secondGet.status).toBe(404);
  });

  it("evicts oldest entries when maxItems capacity is reached", () => {
    const store = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      maxItems: 2,
      sweepIntervalMs: 0
    });
    cleanup.push(() => store.stop());

    const first = store.create({ base64: Buffer.from("111").toString("base64"), mimeType: "image/png" });
    const second = store.create({ base64: Buffer.from("222").toString("base64"), mimeType: "image/png" });
    const third = store.create({ base64: Buffer.from("333").toString("base64"), mimeType: "image/png" });

    expect(store.get(first.token)).toBeNull();
    expect(store.get(second.token)).not.toBeNull();
    expect(store.get(third.token)).not.toBeNull();
    expect(store.stats().items).toBe(2);
  });

  it("falls back to peer gateway over HTTP when token is not in local store", async () => {
    const peerStore = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0
    });
    const localStore = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0
    });
    cleanup.push(() => peerStore.stop(), () => localStore.stop());

    const payload = Buffer.from("cross-node-image-bytes");
    const created = peerStore.create({
      base64: payload.toString("base64"),
      mimeType: "image/png",
      maxViews: 1
    });

    const peerBase = await startTempMediaServer(peerStore);
    const localBase = await startTempMediaServer(localStore, async () => [peerBase]);

    // HEAD should succeed via peer without consuming one-time view
    const headRes = await fetch(`${localBase}/m/${created.token}`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("image/png");

    // First GET fetches from peer and consumes the one-time view
    const firstGet = await fetch(`${localBase}/m/${created.token}`);
    expect(firstGet.status).toBe(200);
    expect(firstGet.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(firstGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await firstGet.arrayBuffer()).equals(payload)).toBe(true);

    // Second GET returns 404 because peer consumed the one-time view
    const secondGet = await fetch(`${localBase}/m/${created.token}`);
    expect(secondGet.status).toBe(404);
  });

  it("emits RFC 5987 UTF-8 filename* alongside ASCII fallback for Thai PDFs directly and across peer proxy", async () => {
    const peerStore = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0
    });
    const localStore = new TempMediaStore({
      publicBase: TEST_PUBLIC_BASE,
      sweepIntervalMs: 0
    });
    cleanup.push(() => peerStore.stop(), () => localStore.stop());

    const thaiName = "สรุปผลการแข่งขัน_ศิลปหัตถกรรม74_2569.pdf";
    const created = peerStore.create({
      base64: Buffer.from("%PDF-1.7-test").toString("base64"),
      mimeType: "application/pdf",
      filename: thaiName
    });
    const pureThai = peerStore.create({
      base64: Buffer.from("%PDF-1.7-pure").toString("base64"),
      mimeType: "application/pdf",
      filename: "รายงาน.pdf"
    });
    const hostile = peerStore.create({
      base64: Buffer.from("data").toString("base64"),
      mimeType: "application/octet-stream",
      filename: "../../evil;\r\n\"bad'name\".zip"
    });

    const peerBase = await startTempMediaServer(peerStore);
    const localBase = await startTempMediaServer(localStore, async () => [peerBase]);

    const expectedEncoded = encodeURIComponent(thaiName);
    const directRes = await fetch(`${peerBase}/m/${created.token}`);
    expect(directRes.status).toBe(200);
    expect(directRes.headers.get("content-type")).toBe("application/pdf");
    const directDisp = directRes.headers.get("content-disposition") || "";
    expect(directDisp).toBe(`attachment; filename="74_2569.pdf"; filename*=UTF-8''${expectedEncoded}`);

    const proxiedRes = await fetch(`${localBase}/m/${created.token}`);
    expect(proxiedRes.status).toBe(200);
    expect(proxiedRes.headers.get("content-disposition")).toBe(directDisp);

    const pureThaiRes = await fetch(`${peerBase}/m/${pureThai.token}`);
    expect(pureThaiRes.headers.get("content-disposition")).toBe(
      `attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent("รายงาน.pdf")}`
    );

    const hostileRes = await fetch(`${peerBase}/m/${hostile.token}`);
    const hostileDisp = hostileRes.headers.get("content-disposition") || "";
    expect(hostileDisp).toContain("attachment; filename=");
    expect(hostileDisp).toContain(".zip");
    expect(hostileDisp).not.toMatch(/[\r\n/\\]/);
    expect(hostileDisp).not.toContain("..");
  });
});

describe("MCP visual tools temporary preview links", () => {
  it("attaches previewUrl to capture_screenshot, read_image_file, and browser_screenshot responses", async () => {
    const mockToken = "tok_1234567890abcdef12345678";
    const mockUrl = `${TEST_PUBLIC_BASE}/m/${mockToken}`;
    const createTempMedia = vi.fn(async ({ mimeType, ttlSeconds }: { mimeType: string; ttlSeconds?: number; maxViews?: number }) => {
      const effectiveTtl = ttlSeconds ?? 600;
      return {
        token: mockToken,
        url: mockUrl,
        mimeType,
        bytes: 4,
        expiresAt: 1_700_000_000_000 + effectiveTtl * 1000,
        ttlSeconds: effectiveTtl
      };
    });

    const request = vi.fn(async (_deviceId: string, method: string) => {
      if (method === "desktop.screenshot") {
        return { base64: "dGVzdA==", mimeType: "image/png", bytes: 4, width: 1920, height: 1080, capturedAt: 1_700_000_000_000 };
      }
      if (method === "fs.read_image") {
        return { base64: "dGVzdA==", mimeType: "image/jpeg", bytes: 4, width: 800, height: 600 };
      }
      if (method === "browser.screenshot") {
        return { base64: "dGVzdA==", mimeType: "image/png", bytes: 4, width: 1280, height: 720 };
      }
      return {};
    });

    const handler = createNomsodMcpHandler({
      listDevices: async () => [],
      request,
      createTempMedia
    });
    cleanup.push(() => handler.close());

    const nodeHandler = toNodeHandler(handler, { maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
    const server = http.createServer((req, res) => void nodeHandler(req, res));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
    const mcpUrl = `${LOCAL_SCHEME}:${(server.address() as AddressInfo).port}/mcp`;

    const callTool = async (name: string, args: Record<string, unknown>, id: number) => {
      const response = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
      });
      expect(response.status).toBe(200);
      const parsed = await parseMcpResponse(response);
      return JSON.parse(parsed.result.content[0].text);
    };

    const shot = await callTool("capture_screenshot", {
      deviceId: "undie",
      previewTtlSeconds: 120,
      oneTimeView: true
    }, 1);
    expect(shot.previewUrl).toBe(mockUrl);
    expect(shot.previewTtlSeconds).toBe(120);
    expect(shot.previewMaxViews).toBe(1);
    expect(shot.previewExpiresAt).toBe(new Date(1_700_000_120_000).toISOString());

    const img = await callTool("read_image_file", {
      deviceId: "undie",
      path: "D:\\test.jpg",
      previewTtlSeconds: 300,
      previewMaxViews: 3
    }, 2);
    expect(img.previewUrl).toBe(mockUrl);
    expect(img.previewTtlSeconds).toBe(300);
    expect(img.previewMaxViews).toBe(3);

    const browserShot = await callTool("browser_screenshot", { deviceId: "undie" }, 3);
    expect(browserShot.previewUrl).toBe(mockUrl);
    expect(browserShot.previewTtlSeconds).toBe(600);
    expect(browserShot.previewMaxViews).toBeUndefined();

    expect(createTempMedia).toHaveBeenCalledTimes(3);
    expect(createTempMedia).toHaveBeenNthCalledWith(1, expect.objectContaining({ ttlSeconds: 120, maxViews: 1 }));
    expect(createTempMedia).toHaveBeenNthCalledWith(2, expect.objectContaining({ ttlSeconds: 300, maxViews: 3 }));
    expect(createTempMedia).toHaveBeenNthCalledWith(3, expect.objectContaining({ ttlSeconds: undefined, maxViews: undefined }));
  });
});

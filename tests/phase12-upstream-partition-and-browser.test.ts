import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  createTargetViaBrowserWs,
  fetchHttpDevToolsTargets
} from "../src/agent/browser-chrome-discovery.js";
import {
  collectNetworkMessages,
  safeDiagnosticText
} from "../src/agent/browser-diagnostics.js";
import {
  executeBrowserScroll,
  validateUploadFiles,
  type BrowserPageActionsContext
} from "../src/agent/browser-page-actions.js";
import { ClusterUpstreamMcpStore } from "../src/supervisor/upstream-mcp-store.js";

describe("Phase 12 — UpstreamMCP partition recovery & browser extracted modules", () => {
  const servers: http.Server[] = [];
  const wssList: WebSocketServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (wssList.length > 0) {
      const wss = wssList.pop()!;
      await new Promise<void>(resolve => wss.close(() => resolve()));
    }
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>(resolve => s.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("converges ClusterUpstreamMcpStore across an offline partition including tombstones", async () => {
    const rootA = await makeTempDir("nomsod-umcp-part-a-");
    const rootB = await makeTempDir("nomsod-umcp-part-b-");
    const clusterId = "cluster-part12";
    const clusterKey = "ck_part12_upstream_key_1234567890";
    let partitioned = false;
    let urlA = "";
    let urlB = "";

    const storeA = new ClusterUpstreamMcpStore({
      rootDir: rootA,
      nodeName: "NodeA",
      clusterId,
      clusterKey,
      resolvePeers: async () => (partitioned || !urlB ? [] : [urlB])
    });
    const storeB = new ClusterUpstreamMcpStore({
      rootDir: rootB,
      nodeName: "NodeB",
      clusterId,
      clusterKey,
      resolvePeers: async () => (partitioned || !urlA ? [] : [urlA])
    });
    await Promise.all([storeA.initialize(), storeB.initialize()]);

    const startNode = async (store: ClusterUpstreamMcpStore): Promise<string> => {
      const srv = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if (await store.servePeerHttp(req, res, url)) return;
        res.writeHead(404);
        res.end("not_found");
      });
      servers.push(srv);
      await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    };

    urlA = await startNode(storeA);
    urlB = await startNode(storeB);

    // Seed baseline records and sync cleanly
    await storeA.save({
      id: "shared-srv",
      name: "Shared v1",
      transport: "stdio",
      command: "node",
      args: ["v1.js"]
    });
    await storeA.save({
      id: "doomed-srv",
      name: "Doomed",
      transport: "stdio",
      command: "node",
      args: ["doomed.js"]
    });
    await storeB.syncWithPeers();
    expect((await storeB.list()).map(s => s.id).sort()).toEqual(["doomed-srv", "shared-srv"]);

    // Partition network and diverge on both sides
    partitioned = true;
    await storeA.save({
      id: "shared-srv",
      name: "Shared v2",
      transport: "stdio",
      command: "node",
      args: ["v2.js"]
    });
    await storeA.delete("doomed-srv");
    await storeB.save({
      id: "nodeb-srv",
      name: "NodeB Only",
      transport: "stdio",
      command: "node",
      args: ["b.js"]
    });

    // Heal partition and sync bidirectionally
    partitioned = false;
    await storeA.syncWithPeers();
    await storeB.syncWithPeers();

    const listA = await storeA.list();
    const listB = await storeB.list();
    expect(listA.map(s => s.id).sort()).toEqual(["nodeb-srv", "shared-srv"]);
    expect(listB.map(s => s.id).sort()).toEqual(["nodeb-srv", "shared-srv"]);
    expect(listB.find(s => s.id === "shared-srv")?.name).toBe("Shared v2");
  });

  it("handles HTTP target discovery errors and CDP Target.createTarget over loopback WS", async () => {
    // 1. Malformed non-array /json/list throws
    const srvBad = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ notAnArray: true }));
    });
    servers.push(srvBad);
    await new Promise<void>(resolve => srvBad.listen(0, "127.0.0.1", resolve));
    const badPort = (srvBad.address() as AddressInfo).port;
    await expect(fetchHttpDevToolsTargets(badPort)).rejects.toThrow(/Unexpected Chrome DevTools targets/i);

    // 2. Valid /json/list filters only page targets
    const srvGood = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          { id: "p1", type: "page", title: "Home", url: "https://example.com" },
          { id: "w1", type: "service_worker", title: "SW", url: "https://example.com/sw.js" }
        ])
      );
    });
    servers.push(srvGood);
    await new Promise<void>(resolve => srvGood.listen(0, "127.0.0.1", resolve));
    const goodPort = (srvGood.address() as AddressInfo).port;
    const targets = await fetchHttpDevToolsTargets(goodPort);
    expect(targets).toHaveLength(1);
    expect(targets?.[0].id).toBe("p1");

    // 3. createTargetViaBrowserWs succeeds and handles CDP errors
    let nextResponse: Record<string, unknown> = { id: 1, result: { targetId: "tab-42" } };
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wssList.push(wss);
    await new Promise<void>(resolve => wss.once("listening", resolve));
    wss.on("connection", ws => {
      ws.on("message", () => {
        ws.send(JSON.stringify(nextResponse));
      });
    });
    const wsPort = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${wsPort}`;

    await expect(createTargetViaBrowserWs(wsUrl, "https://example.com")).resolves.toBe("tab-42");

    nextResponse = { id: 1, error: { message: "quota exceeded" } };
    await expect(createTargetViaBrowserWs(wsUrl, "https://example.com")).rejects.toThrow(/quota exceeded/i);
  });

  it("redacts diagnostic secrets and collects bounded network bodies", async () => {
    const redacted = safeDiagnosticText(
      "Authorization: Bearer abc.def.ghi api_key=secret123 sk-1234567890abcdef eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123"
    );
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("secret123");
    expect(redacted).not.toContain("sk-1234567890abcdef");
    expect(redacted).not.toContain("signature123");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("[SECRET REDACTED]");
    expect(redacted).toContain("[JWT REDACTED]");

    const send = vi.fn(async () => ({
      base64Encoded: false,
      body: "token=secret_val Bearer supersecret"
    }));
    const res = await collectNetworkMessages(
      [
        { requestId: "r1", url: "https://a.test/img.png", mimeType: "image/png", status: 200, timestamp: 1 },
        { requestId: "r2", url: "https://a.test/api", mimeType: "application/json", status: 500, timestamp: 2 }
      ],
      { failuresOnly: true, includeBodies: true, maxBodyBytes: 512 },
      send
    );
    expect(res.count).toBe(1);
    expect(res.requests[0].requestId).toBe("r2");
    expect(res.requests[0].body).toContain("Bearer [REDACTED]");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("validates upload file paths and executes directional scroll via DI", async () => {
    const dir = await makeTempDir("nomsod-upload-");
    const file = path.join(dir, "sample.txt");
    await fs.writeFile(file, "hello", "utf8");

    await expect(validateUploadFiles([file])).resolves.toEqual([file]);
    await expect(validateUploadFiles([])).rejects.toThrow(/between 1 and 20/i);
    await expect(validateUploadFiles(["relative/file.txt"])).rejects.toThrow(/absolute/i);
    await expect(validateUploadFiles([dir])).rejects.toThrow(/regular files/i);

    const evaluated: string[] = [];
    const ctx: BrowserPageActionsContext = {
      ensureBrowser: async () => {},
      assertNoActiveDialog: () => {},
      send: async (_m, p) => {
        evaluated.push(String(p?.expression ?? ""));
        return { result: { value: { ok: true } } };
      },
      on: () => () => {},
      getActiveWs: () => null,
      click: async () => ({}),
      withRecordingSuppressed: fn => fn(),
      buildTargetSpecWithHealing: () => ({ spec: { rawLabel: "", isRef: false } }),
      getRefMeta: () => undefined,
      recordStep: () => {},
      pruneStaleInflightRequests: () => {},
      getInflightRequestCount: () => 0,
      getLastNetworkActivityAt: () => Date.now()
    };

    const scrolled = await executeBrowserScroll({ direction: "up", amount: 300 }, ctx);
    expect(scrolled).toEqual({ ok: true, deltaX: 0, deltaY: -300 });
    expect(evaluated[0]).toContain("top: -300");
  });
});

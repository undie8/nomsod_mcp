import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentResilientLookup,
  extractSafeActionDetail as extractAgentActionDetail,
  safeEqualControlKey
} from "../src/agent/agent-guardian-helpers.js";
import { BrowserManager } from "../src/agent/browser-manager.js";
import {
  clampTimeout,
  compactArgs,
  getCuaInstallHint,
  isCuaEnabled,
  normalizeMcpToolResult,
  summarizeActionDescription,
  tryParseJson
} from "../src/agent/cua-utils.js";
import {
  createResilientLookup,
  extractSafeActionDetail as extractSupportActionDetail,
  isAllowedSupportMethod
} from "../src/agent/support-helpers.js";
import { compareSemver, deriveUpdateOrigin, psSingleQuote } from "../src/agent/support-updater.js";
import { handleControlStoreRoutes } from "../src/supervisor/control-store-routes.js";
import { isHttpHealthy, startMacHousekeeping } from "../src/supervisor/mac-housekeeping.js";
import { reconcileMemoryDiskLocked } from "../src/supervisor/memory-store-disk.js";
import {
  buildVirtualSshDevices,
  createPeerJsonRequester,
  loadOrCreateControlKey
} from "../src/supervisor/supervisor-peer-client.js";

describe("Phase 25 extracted agent & supervisor modules", () => {
  it("redacts text params and compares control keys safely in agent-guardian-helpers", () => {
    expect(extractAgentActionDetail({ text: "secret-password" })).toBe("[redacted]");
    expect(extractAgentActionDetail({ path: "/tmp/file.txt" })).toBe("/tmp/file.txt");
    expect(safeEqualControlKey("abc123", "abc123")).toBe(true);
    expect(safeEqualControlKey("abc123", "abc124")).toBe(false);
    expect(safeEqualControlKey("", "abc")).toBe(false);
    expect(typeof createAgentResilientLookup([])).toBe("function");
    expect(typeof createResilientLookup([])).toBe("function");
  });

  it("handles CUA utility helpers cleanly", () => {
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "0" })).toBe(false);
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "true" })).toBe(true);
    expect(getCuaInstallHint("win32")).toContain("install.ps1");
    expect(getCuaInstallHint("darwin")).toContain("install.sh");
    expect(compactArgs({ a: 1, b: undefined, c: "x" })).toEqual({ a: 1, c: "x" });
    expect(clampTimeout(100, 30_000)).toBe(1_000);
    expect(clampTimeout(999_999, 30_000)).toBe(240_000);
    expect(summarizeActionDescription("Click an element. More details here.")).toBe("Click an element.");
    expect(tryParseJson("{\"ok\":true}")).toEqual({ ok: true });
    expect(tryParseJson("plain text")).toBeUndefined();
    const res = normalizeMcpToolResult("list_windows", {
      isError: false,
      content: [{ type: "text", text: "{\"windows\":[]}" }]
    }, 42);
    expect(res.ok).toBe(true);
    expect(res.parsedText).toEqual({ windows: [] });
  });

  it("enforces support-helpers allowlist and redaction", () => {
    expect(isAllowedSupportMethod("fs.read")).toBe(true);
    expect(isAllowedSupportMethod("desktop.click")).toBe(true);
    expect(isAllowedSupportMethod("ssh.probe")).toBe(false);
    expect(extractSupportActionDetail({ text: "secret" })).toBe("[redacted]");
    expect(extractSupportActionDetail).toBe(extractAgentActionDetail);
  });

  it("handles support-updater semver and origin helpers", () => {
    expect(compareSemver("0.4.133", "0.4.132")).toBeGreaterThan(0);
    expect(compareSemver("0.4.132", "0.4.132")).toBe(0);
    expect(compareSemver("0.4.131", "0.4.132")).toBeLessThan(0);
    expect(deriveUpdateOrigin("wss://mcp.gbase.me/agent")).toBe("https://mcp.gbase.me");
    expect(deriveUpdateOrigin("ws://127.0.0.1:3219/agent")).toBe("http://127.0.0.1:3219");
    expect(psSingleQuote("it's")).toBe("it''s");
  });

  it("caches BrowserManager CDP connection context across calls", () => {
    const mgr = new BrowserManager();
    const ctx1 = (mgr as any).getConnectionContext();
    const ctx2 = (mgr as any).getConnectionContext();
    expect(ctx1).toBe(ctx2);
  });

  it("reports scanned=false when memory-store disk readdir fails", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mem-scan-"));
    const readdirSpy = vi.spyOn(fs, "readdir").mockRejectedValueOnce(new Error("EACCES"));
    try {
      const res = await reconcileMemoryDiskLocked({
        memoriesDir: tmpDir,
        nodeName: "test-node",
        maxFileBytes: 65_536,
        maxRevisions: 5,
        recordCache: new Map(),
        manifest: { version: 1, nodeName: "test-node", updatedAtMs: 0, entries: Object.create(null) },
        now: () => 123_456,
        memoryFilePath: id => path.join(tmpDir, `${id}.json`),
        tryReadBounded: async () => null
      });
      expect(res).toEqual({ changed: false, scanned: false });
    } finally {
      readdirSpy.mockRestore();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("checks HTTP health and returns a stoppable handle in mac-housekeeping", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(req.url === "/ok" ? 200 : 500);
      res.end("ok");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      expect(await isHttpHealthy(`http://127.0.0.1:${port}/ok`)).toBe(true);
      expect(await isHttpHealthy(`http://127.0.0.1:${port}/fail`)).toBe(false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    const handle = startMacHousekeeping({
      root: os.tmpdir(),
      agentHealthPort: 3232,
      intervalMs: 60_000,
      refreshTunnelReady: async () => {},
      getLocalTunnelReady: () => true,
      getDrainRecommended: () => false
    });
    expect(typeof handle.stop).toBe("function");
    expect(() => handle.stop()).not.toThrow();
  });

  it("handles supervisor-peer-client control key, virtual SSH devices, and empty-key requester", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-ctl-key-"));
    const prevKey = process.env.NOMSOD_CONTROL_KEY;
    const prevPath = process.env.NOMSOD_CONTROL_KEY_PATH;
    delete process.env.NOMSOD_CONTROL_KEY;
    delete process.env.NOMSOD_CONTROL_KEY_PATH;
    try {
      const k1 = loadOrCreateControlKey(tmpDir);
      const k2 = loadOrCreateControlKey(tmpDir);
      expect(k1.startsWith("nsc_")).toBe(true);
      expect(k2).toBe(k1);
    } finally {
      if (prevKey !== undefined) process.env.NOMSOD_CONTROL_KEY = prevKey;
      if (prevPath !== undefined) process.env.NOMSOD_CONTROL_KEY_PATH = prevPath;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const virtual = buildVirtualSshDevices(
      {
        listTargets: () => [
          {
            id: "nas1",
            deviceId: "ssh_nas1",
            label: "NAS 1",
            host: "100.64.0.10",
            port: 22,
            username: "admin",
            platform: "linux",
            online: true
          }
        ]
      } as any,
      "Undie"
    );
    expect(virtual).toHaveLength(1);
    expect(virtual[0]).toMatchObject({
      deviceId: "ssh_nas1",
      displayName: "NAS 1",
      platform: "linux",
      viaNode: "Undie",
      isSshTarget: true
    });

    const requester = createPeerJsonRequester("nomsod-main-v1", "");
    expect(await requester("http://127.0.0.1:1", "GET", "/health")).toBeNull();
  });

  it("dispatches control-store-routes and returns false for unknown paths", async () => {
    let statusCode = 0;
    let body = "";
    const mockRes = {
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk?: string) => {
        body = chunk || "";
      }
    } as unknown as http.ServerResponse;

    const deps = {
      profileStore: {
        getGlobalContext: vi.fn(async () => ({ policy: null, skills: [] }))
      },
      sessionStore: {},
      memoryStore: {},
      sshMeshStore: {},
      relayStore: {},
      clusterSecretsStore: {}
    } as any;

    const handled = await handleControlStoreRoutes(
      { method: "GET" } as http.IncomingMessage,
      mockRes,
      new URL("http://127.0.0.1:3221/profile/context?maxSkills=10"),
      deps
    );
    expect(handled).toBe(true);
    expect(statusCode).toBe(200);
    expect(JSON.parse(body)).toEqual({ policy: null, skills: [] });

    const unhandled = await handleControlStoreRoutes(
      { method: "GET" } as http.IncomingMessage,
      mockRes,
      new URL("http://127.0.0.1:3221/not-a-store-route"),
      deps
    );
    expect(unhandled).toBe(false);
  });
});

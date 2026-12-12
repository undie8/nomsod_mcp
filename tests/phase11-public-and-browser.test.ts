import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertLoopbackWsUrl,
  assertNavigableUrl,
  safeUrl
} from "../src/agent/browser-chrome-discovery.js";
import {
  executeBrowserSteps,
  type BrowserWorkflowDriver
} from "../src/agent/browser-workflow-runner.js";
import {
  createPublicHttpServer,
  type PublicHttpServerDeps
} from "../src/supervisor/public-http-server.js";

describe("Phase 11 — public-http-server DI & browser module decomposition", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>(resolve => s.close(() => resolve()));
    }
  });

  function makePublicDeps(overrides: Partial<PublicHttpServerDeps> = {}): PublicHttpServerDeps {
    return {
      root: process.cwd(),
      version: "0.4.119",
      clusterId: "cluster_test",
      clusterKey: "cluster_secret",
      publicBase: "https://example.test",
      getLocalTunnelReady: () => true,
      deviceIds: () => ["dev_a"],
      resolveDistributionPeers: async () => [],
      syncSupportSessionsWithPeers: async () => ({}),
      renderSupportCmd: token => `@echo off\r\nrem ${token}\r\n`,
      renderSupportRunPs1: token => `# support ${token}\n`,
      getPeerPublicStatus: () =>
        ({
          state: "listening",
          port: 19443,
          since: 1,
          lastErrorCode: null
        }) as any,
      hub: {
        id: "hub_test",
        listDevices: () => [
          {
            deviceId: "dev_a",
            hostname: "HostA",
            platform: "win32",
            arch: "x64",
            connectedAt: 1,
            lastSeenAt: 2,
            isSupportGuest: false
          } as any,
          {
            deviceId: "sup_guest",
            hostname: "Guest",
            platform: "win32",
            arch: "x64",
            connectedAt: 1,
            lastSeenAt: 2,
            isSupportGuest: true
          } as any
        ],
        request: async () => ({ jobs: [] }),
        handleUpgrade: vi.fn()
      },
      oauth: {
        handle: async () => false,
        isAuthorized: async () => true,
        challenge: res => {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
        },
        verifyBearerRequest: async () => ({
          email: "verified@example.com",
          tokenKey: "tok_verified"
        })
      },
      dashboard: { handle: async () => false },
      enrollment: {
        bootstrap: async (token, platform) =>
          token === "good_enroll_token"
            ? ({ clusterId: "cluster_test", platform, ok: true } as any)
            : undefined
      },
      tempMedia: { serveHttp: async () => false },
      runtimeManager: {
        status: () => ({ active: { id: "gen_1" } } as any),
        proxy: (req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              email: req.headers["x-nomsod-account-email"] ?? null,
              tokenKey: req.headers["x-nomsod-token-key"] ?? null
            })
          );
        }
      },
      clusterMonitor: {
        current: () => ({
          consistent: true,
          missingDevices: 0,
          drainRecommended: false,
          checkedAt: "2026-12-12T00:00:00.000Z",
          inconsistentRounds: 0,
          expectedPeers: 1,
          onlinePeers: 1,
          peers: [{ reachable: true, tunnelReady: true } as any]
        })
      },
      supportRateLimiter: { allow: () => true },
      supportSessions: { findPendingByRedeemToken: () => undefined },
      ...overrides
    };
  }

  async function listen(deps: PublicHttpServerDeps): Promise<string> {
    const server = createPublicHttpServer(deps);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it("serves /health excluding support guests and handles /enroll/bootstrap auth", async () => {
    const base = await listen(makePublicDeps());

    const healthRes = await fetch(`${base}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as any;
    expect(health.ok).toBe(true);
    expect(health.version).toBe("0.4.119");
    expect(health.connectedDevices).toBe(1);
    expect(health.cluster.readyTunnelPeers).toBe(1);

    const badEnroll = await fetch(`${base}/enroll/bootstrap`);
    expect(badEnroll.status).toBe(401);

    const okEnroll = await fetch(`${base}/enroll/bootstrap?platform=win32`, {
      headers: { authorization: "Bearer good_enroll_token" }
    });
    expect(okEnroll.status).toBe(200);
    const bundle = (await okEnroll.json()) as any;
    expect(bundle.platform).toBe("win32");
  });

  it("enforces /support/* rate limits and strips spoofed /mcp identity headers", async () => {
    const base = await listen(
      makePublicDeps({
        supportRateLimiter: { allow: () => false }
      })
    );

    const rateRes = await fetch(`${base}/support/tok123/NomsodSupport.cmd`);
    expect(rateRes.status).toBe(429);
    expect(rateRes.headers.get("retry-after")).toBe("60");

    const mcpRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "x-nomsod-account-email": "spoofed@evil.test",
        "x-nomsod-token-key": "spoofed_key"
      }
    });
    expect(mcpRes.status).toBe(200);
    const forwarded = (await mcpRes.json()) as any;
    expect(forwarded.email).toBe("verified@example.com");
    expect(forwarded.tokenKey).toBe("tok_verified");
  });

  it("sanitizes URLs and validates navigable/loopback browser endpoints", () => {
    expect(safeUrl("https://user:pass@example.com/path?token=secret#frag")).toBe(
      "https://example.com/path"
    );

    expect(() => assertNavigableUrl("https://example.com")).not.toThrow();
    expect(() => assertNavigableUrl("about:blank")).not.toThrow();
    expect(() => assertNavigableUrl("data:text/html,hi", { attachedPort: null })).not.toThrow();
    expect(() => assertNavigableUrl("data:text/html,hi", { attachedPort: 9222 })).toThrow(/data:/i);
    expect(() => assertNavigableUrl("javascript:alert(1)")).toThrow(/javascript:/i);
    expect(() => assertNavigableUrl("")).toThrow(/empty/i);

    const ws = assertLoopbackWsUrl("ws://127.0.0.1:9222/devtools/browser/abc", 9222);
    expect(ws.hostname).toBe("127.0.0.1");
    expect(() => assertLoopbackWsUrl("ws://192.168.1.10:9222/devtools/browser/abc", 9222)).toThrow(
      /loopback/i
    );
    expect(() => assertLoopbackWsUrl("ws://127.0.0.1:9333/devtools/browser/abc", 9222)).toThrow(
      /loopback/i
    );
  });

  it("executes multi-step browser workflows with stopOnError and diff observation", async () => {
    const calls: string[] = [];
    const driver: BrowserWorkflowDriver = {
      ensureBrowser: async () => {
        calls.push("ensureBrowser");
      },
      navigate: async p => {
        calls.push(`navigate:${p.url}`);
        return { url: p.url };
      },
      click: async () => {
        calls.push("click");
        throw new Error("element not found");
      },
      type: async p => {
        calls.push(`type:${p.text}`);
        return { typed: p.text };
      },
      keypress: async () => ({}),
      hover: async () => ({}),
      scroll: async () => ({}),
      selectOption: async () => ({}),
      waitFor: async () => ({}),
      uploadFiles: async () => ({}),
      snapshot: async p => ({
        title: "Demo",
        url: "https://example.com",
        mode: p.mode ?? "compact",
        htmlSnippet: "[new] hello",
        hasErrors: false
      })
    };

    const stopped = await executeBrowserSteps(
      {
        steps: [
          { action: "navigate", url: "https://example.com" },
          { action: "click", selector: "#missing" },
          { action: "type", selector: "#q", text: "skipped" }
        ],
        stopOnError: true,
        observe: "diff"
      },
      driver
    );

    expect(stopped.ok).toBe(false);
    expect(stopped.totalSteps).toBe(3);
    expect(stopped.completedSteps).toBe(1);
    expect(stopped.steps).toHaveLength(2);
    expect(stopped.snapshot?.htmlSnippet).toBe("[new] hello");
    expect(calls).toEqual(["ensureBrowser", "navigate:https://example.com", "click"]);

    const continued = await executeBrowserSteps(
      {
        steps: [
          { action: "click", selector: "#missing" },
          { action: "wait", sleepMs: 10 },
          { action: "type", selector: "#q", text: "ran" }
        ],
        stopOnError: false
      },
      driver
    );

    expect(continued.ok).toBe(false);
    expect(continued.completedSteps).toBe(2);
    expect(continued.steps).toHaveLength(3);
    expect(continued.steps[1].ok).toBe(true);
    expect(continued.steps[2].ok).toBe(true);
  });
});

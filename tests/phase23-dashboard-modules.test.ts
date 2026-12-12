import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import {
  escapeHtml,
  isSameOriginAction,
  readJsonBody,
  renderDashboardPage,
  renderLoginPage,
  resolveRequestBaseUrl
} from "../src/supervisor/dashboard-html.js";
import { handleDashboardActionRoute } from "../src/supervisor/dashboard-actions.js";
import type { DashboardDeps } from "../src/supervisor/dashboard.js";

function makeReq(
  body: string | null,
  headers: Record<string, string> = {},
  remoteAddress = "127.0.0.1"
): IncomingMessage {
  const stream = Readable.from(body === null ? [] : [Buffer.from(body, "utf8")]);
  return Object.assign(stream, {
    headers,
    socket: { remoteAddress }
  }) as unknown as IncomingMessage;
}

function makeRes(): {
  res: ServerResponse;
  getStatus: () => number;
  getJson: () => Record<string, unknown>;
} {
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return this;
    }
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => status,
    getJson: () => JSON.parse(body || "{}") as Record<string, unknown>
  };
}

function makeDeps(overrides: Partial<DashboardDeps> = {}): DashboardDeps {
  return {
    oauth: {
      verifyDashboardSession: () => ({ email: "owner@example.com" }),
      isGoogleAuthEnabled: () => true,
      startDashboardGoogleLogin: () => {},
      clearDashboardCookieHeader: () => ""
    } as unknown as DashboardDeps["oauth"],
    nodeName: "undie",
    clusterId: "cluster-test",
    version: "0.4.131",
    publicBaseUrl: "https://mcp.example.com",
    listDevices: () => [],
    isTunnelReady: () => true,
    isRuntimeAlive: () => true,
    profileStore: {} as DashboardDeps["profileStore"],
    sessionStore: {} as DashboardDeps["sessionStore"],
    memoryStore: {} as DashboardDeps["memoryStore"],
    sshMeshStore: {} as DashboardDeps["sshMeshStore"],
    ...overrides
  };
}

describe("Phase 23: dashboard-html and dashboard-actions modules", () => {
  it("renders escaped HTML pages and validates same-origin / request base URL helpers", async () => {
    expect(escapeHtml(`<a href="x">&'test'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;");

    const loginHtml = renderLoginPage("0.4.131", true);
    expect(loginHtml).toContain("v0.4.131");
    expect(loginHtml).toContain("Sign in with Google");
    expect(renderLoginPage("0.4.131", false)).toContain("not configured");

    const dashHtml = renderDashboardPage("0.4.131", "user+<1>@example.com");
    expect(dashHtml).toContain("user+&lt;1&gt;@example.com");
    expect(dashHtml).toContain("id=\"cmdPaletteBtn\"");

    const url = new URL("http://127.0.0.1:41900/dashboard/api/enroll");
    const okReq = makeReq("{}", {
      host: "127.0.0.1:41900",
      origin: "https://mcp.example.com",
      "x-nomsod-action": "1",
      "sec-fetch-site": "same-origin"
    });
    expect(isSameOriginAction(okReq, url, true, "https://mcp.example.com")).toBe(true);

    const crossReq = makeReq("{}", {
      host: "127.0.0.1:41900",
      origin: "https://evil.example.com",
      "x-nomsod-action": "1"
    });
    expect(isSameOriginAction(crossReq, url, true, "https://mcp.example.com")).toBe(false);

    expect(resolveRequestBaseUrl(okReq, url, "https://mcp.example.com/")).toBe("https://mcp.example.com");
    expect(
      resolveRequestBaseUrl(
        makeReq(null, { "x-forwarded-host": "hub.local", "x-forwarded-proto": "https" }),
        url
      )
    ).toBe("https://hub.local");

    await expect(readJsonBody(makeReq(`{"ok":true}`))).resolves.toEqual({ ok: true });
    await expect(readJsonBody(makeReq("[]"))).rejects.toThrow("invalid_json_object");
    await expect(readJsonBody(makeReq("x".repeat(64)), 16)).rejects.toThrow("payload_too_large");
  });

  it("enforces auth, CSRF, availability, and dispatches action routes cleanly", async () => {
    const baseHeaders = {
      host: "127.0.0.1:41900",
      origin: "http://127.0.0.1:41900",
      "x-nomsod-action": "1",
      "sec-fetch-site": "same-origin"
    };

    // Unauthenticated -> 401
    {
      const deps = makeDeps({
        oauth: { verifyDashboardSession: () => null } as unknown as DashboardDeps["oauth"]
      });
      const r = makeRes();
      const handled = await handleDashboardActionRoute(
        makeReq("{}", baseHeaders),
        r.res,
        new URL("http://127.0.0.1:41900/dashboard/api/enroll"),
        "POST",
        deps
      );
      expect(handled).toBe(true);
      expect(r.getStatus()).toBe(401);
    }

    // Missing CSRF header -> 403
    {
      const r = makeRes();
      const handled = await handleDashboardActionRoute(
        makeReq("{}", { host: "127.0.0.1:41900", origin: "http://127.0.0.1:41900" }),
        r.res,
        new URL("http://127.0.0.1:41900/dashboard/api/enroll"),
        "POST",
        makeDeps()
      );
      expect(handled).toBe(true);
      expect(r.getStatus()).toBe(403);
      expect(r.getJson().error).toBe("csrf_rejected");
    }

    // Enroll happy path
    {
      const r = makeRes();
      const deps = makeDeps({
        createInstallCommand: (platform) => ({
          platform,
          expiresIn: 600,
          windowsCommand: "irm https://example.com/win | iex",
          macosCommand: "curl -fsSL https://example.com/mac | bash"
        })
      });
      const handled = await handleDashboardActionRoute(
        makeReq(JSON.stringify({ platform: "macos" }), baseHeaders),
        r.res,
        new URL("http://127.0.0.1:41900/dashboard/api/enroll"),
        "POST",
        deps
      );
      expect(handled).toBe(true);
      expect(r.getStatus()).toBe(200);
      expect(r.getJson()).toMatchObject({
        ok: true,
        platform: "macos",
        command: "curl -fsSL https://example.com/mac | bash"
      });
    }

    // SSH targets sync-keys tolerates empty/malformed body
    {
      const syncSshTargetKeys = vi.fn(async () => ({
        ok: true,
        keysHash: "abc123",
        activeKeyCount: 2,
        revokedKeyCount: 0,
        totalTargets: 1,
        synced: 1,
        skipped: 0,
        failed: 0,
        results: []
      }));
      const r = makeRes();
      const handled = await handleDashboardActionRoute(
        makeReq("not-json", baseHeaders),
        r.res,
        new URL("http://127.0.0.1:41900/dashboard/api/ssh-targets/sync-keys"),
        "POST",
        makeDeps({ syncSshTargetKeys })
      );
      expect(handled).toBe(true);
      expect(r.getStatus()).toBe(200);
      expect(syncSshTargetKeys).toHaveBeenCalledWith({ idOrDeviceId: undefined, force: false });
    }

    // Cluster sync-repos unavailable -> 501
    {
      const r = makeRes();
      const handled = await handleDashboardActionRoute(
        makeReq(null, baseHeaders),
        r.res,
        new URL("http://127.0.0.1:41900/dashboard/api/cluster/sync-repos"),
        "POST",
        makeDeps()
      );
      expect(handled).toBe(true);
      expect(r.getStatus()).toBe(501);
      expect(r.getJson().error).toBe("repo_sync_unavailable");
    }

    // Unmatched route -> false
    {
      const r = makeRes();
      const handled = await handleDashboardActionRoute(
        makeReq(null, baseHeaders),
        r.res,
        new URL("http://127.0.0.1:41900/dashboard/api/unknown"),
        "POST",
        makeDeps()
      );
      expect(handled).toBe(false);
    }
  });
});

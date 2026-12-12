import http from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "../src/agent/actions.js";
import { summarizeDirectoryTree, type NativeTreeSummaryResult } from "../src/agent/native-helper.js";
import { OAuthService } from "../src/gateway/oauth.js";
import {
  isIpv6LinkLocal,
  isIpv6Multicast,
  isIpv6UniqueLocal
} from "../src/shared/ssrf-ip.js";
import { handleControlStoreRoutes, type ControlStoreRoutesDeps } from "../src/supervisor/control-store-routes.js";
import { ClusterDashboard, type DashboardDeps } from "../src/supervisor/dashboard.js";
import { createPeerHttpServer, type PeerHttpServerDeps } from "../src/supervisor/peer-http-server.js";
import { createPeerJsonRequester } from "../src/supervisor/supervisor-peer-client.js";

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

async function listenEphemeral(server: http.Server): Promise<number> {
  openServers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    s.closeAllConnections?.();
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("phase33 final polish", () => {
  describe("bitmask IPv6 range helpers", () => {
    it("accurately classifies link-local (fe80::/10), unique-local (fc00::/7), and multicast (ff00::/8)", () => {
      expect(isIpv6LinkLocal("fe80::1")).toBe(true);
      expect(isIpv6LinkLocal("fe90::abcd")).toBe(true);
      expect(isIpv6LinkLocal("febf:ffff::1")).toBe(true);
      expect(isIpv6LinkLocal("fe80::1%eth0")).toBe(true);
      expect(isIpv6LinkLocal("[fe80::1]")).toBe(true);
      expect(isIpv6LinkLocal("fec0::1")).toBe(false);
      expect(isIpv6LinkLocal("fe7f::1")).toBe(false);
      expect(isIpv6LinkLocal("2001:db8::1")).toBe(false);

      expect(isIpv6UniqueLocal("fc00::1")).toBe(true);
      expect(isIpv6UniqueLocal("fd12:3456::1")).toBe(true);
      expect(isIpv6UniqueLocal("fdff::1")).toBe(true);
      expect(isIpv6UniqueLocal("fbff::1")).toBe(false);
      expect(isIpv6UniqueLocal("fe00::1")).toBe(false);

      expect(isIpv6Multicast("ff00::1")).toBe(true);
      expect(isIpv6Multicast("ff02::1")).toBe(true);
      expect(isIpv6Multicast("ffff::1")).toBe(true);
      expect(isIpv6Multicast("feff::1")).toBe(false);
      expect(isIpv6Multicast("::1")).toBe(false);
      expect(isIpv6Multicast("not-an-ip")).toBe(false);
    });
  });

  describe("/workers proxy behavioral HTTP security", () => {
    it("strips incoming cookie and upstream set-cookie, and blocks cross-origin POST on non-/workers/api paths", async () => {
      let receivedCookie: string | undefined;
      const upstream = http.createServer((req, res) => {
        receivedCookie = req.headers.cookie;
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "upstream_session=leak; Path=/; HttpOnly",
          "www-authenticate": "Basic realm=\"upstream\""
        });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      });
      const upstreamPort = await listenEphemeral(upstream);

      const prevUrl = process.env.NOMSOD_WORKERS_DASHBOARD_URL;
      const prevFallback = process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL;
      process.env.NOMSOD_WORKERS_DASHBOARD_URL = `http://127.0.0.1:${upstreamPort}`;
      process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL = `http://127.0.0.1:${upstreamPort}`;

      try {
        const dashboard = new ClusterDashboard({
          version: "0.4.143",
          publicBaseUrl: "https://mcp.example.test",
          oauth: {
            verifyDashboardSession: () => ({ email: "owner@example.test" }),
            isGoogleAuthEnabled: () => true
          }
        } as unknown as DashboardDeps);

        const frontServer = http.createServer(async (req, res) => {
          const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
          const handled = await dashboard.handle(req, res, url);
          if (!handled && !res.headersSent) {
            res.writeHead(404);
            res.end();
          }
        });
        const frontPort = await listenEphemeral(frontServer);

        // 1. GET /workers/api/ping must strip request cookie and response set-cookie
        const getRes = await fetch(`http://127.0.0.1:${frontPort}/workers/api/ping`, {
          headers: { cookie: "nomsod_dashboard=secret_cookie_value" }
        });
        expect(getRes.status).toBe(200);
        expect(receivedCookie).toBeUndefined();
        expect(getRes.headers.get("set-cookie")).toBeNull();
        expect(getRes.headers.get("www-authenticate")).toBeNull();
        const body = (await getRes.json()) as { ok: boolean; path: string };
        expect(body.ok).toBe(true);
        expect(body.path).toBe("/api/ping");

        // 2. Cross-origin POST on non-/workers/api/* path must return 403
        const postRes = await fetch(`http://127.0.0.1:${frontPort}/workers/submit`, {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "content-type": "application/json"
          },
          body: JSON.stringify({ action: "noop" })
        });
        expect(postRes.status).toBe(403);
        const postBody = (await postRes.json()) as { error: string };
        expect(postBody.error).toBe("cross_origin_forbidden");
      } finally {
        if (prevUrl === undefined) delete process.env.NOMSOD_WORKERS_DASHBOARD_URL;
        else process.env.NOMSOD_WORKERS_DASHBOARD_URL = prevUrl;
        if (prevFallback === undefined) delete process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL;
        else process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL = prevFallback;
      }
    });
  });

  describe("control-store-routes relay event validation", () => {
    it("rejects unknown RelayEventType on /relays/save and /relays/send with HTTP 400", async () => {
      const saveSpy = vi.fn();
      const sendSpy = vi.fn();
      const deps = {
        relayStore: {
          save: saveSpy,
          send: sendSpy
        },
        clusterSecretsStore: {
          getDecryptedMap: async () => ({})
        }
      } as unknown as ControlStoreRoutesDeps;

      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        const handled = await handleControlStoreRoutes(req, res, url, deps);
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end();
        }
      });
      const port = await listenEphemeral(server);

      const saveRes = await fetch(`http://127.0.0.1:${port}/relays/save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "test-relay",
          provider: "webhook",
          url: "https://hooks.example.test/abc",
          events: ["totally_invalid_event"]
        })
      });
      expect(saveRes.status).toBe(400);
      const saveBody = (await saveRes.json()) as { error?: string };
      expect(saveBody.error || "").toMatch(/invalid relay event/i);
      expect(saveSpy).not.toHaveBeenCalled();

      const sendRes = await fetch(`http://127.0.0.1:${port}/relays/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: "hello",
          event: "totally_invalid_event"
        })
      });
      expect(sendRes.status).toBe(400);
      const sendBody = (await sendRes.json()) as { error?: string };
      expect(sendBody.error || "").toMatch(/invalid relay event/i);
      expect(sendSpy).not.toHaveBeenCalled();
    });
  });

  describe("OAuth revocation anti-entropy peer endpoints", () => {
    it("merges revocations via signed POST and serves full map via signed GET /internal/oauth/revocations", async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-oauth-rev-"));
      tempDirs.push(dir);
      const oauth = new OAuthService("https://mcp.example.test", "owner-key-123");
      await oauth.initialize();

      const clusterId = "test-cluster";
      const clusterKey = "super-secret-cluster-key-0123456789abcdef";

      const peerServer = createPeerHttpServer({
        root: dir,
        version: "0.4.143",
        clusterId,
        clusterKey,
        nodeName: "node-a",
        getLocalTunnelReady: () => true,
        getLocalDeviceId: () => "dev-a",
        deviceIds: () => ["dev-a"],
        syncSupportSessionsWithPeers: async () => undefined,
        hub: {
          id: "hub-a",
          listDevices: () => [],
          hasDevice: () => false,
          isSupportGuestDevice: () => false,
          request: async () => ({}),
          endSupportDevice: async () => false,
          updateSupportDeviceLabel: () => false,
          handleUpgrade: () => undefined
        },
        registry: {
          listRecords: () => [],
          hasDevice: () => false
        },
        enrollment: {
          servePeerHttp: async () => false
        },
        tempMedia: {
          serveHttp: async () => false
        },
        profileStore: { servePeerHttp: async () => false },
        sessionStore: { servePeerHttp: async () => false },
        memoryStore: { servePeerHttp: async () => false },
        sshMeshStore: { servePeerHttp: async () => false },
        sshTargetStore: { servePeerHttp: async () => false },
        upstreamMcpStore: { servePeerHttp: async () => false },
        relayStore: { servePeerHttp: async () => false },
        clusterSecretsStore: { servePeerHttp: async () => false },
        supportSessions: {
          exportRecords: () => [],
          mergePeerRecords: async () => 0,
          redeemSession: async () => ({ ok: false as const, reason: "invalid" as const }),
          renameSession: async () => null,
          revokeSession: async () => null
        },
        oauth
      } as unknown as PeerHttpServerDeps);

      const port = await listenEphemeral(peerServer);
      const baseUrl = `http://127.0.0.1:${port}`;
      const peerJsonRequest = createPeerJsonRequester(clusterId, clusterKey);

      // Unauthenticated GET must be rejected with 401
      const unauthRes = await fetch(`${baseUrl}/internal/oauth/revocations`);
      expect(unauthRes.status).toBe(401);

      // Signed POST merges revocation
      const tokenHash = "a".repeat(64);
      const expiresAtMs = Date.now() + 3_600_000;
      const postRes = await peerJsonRequest(baseUrl, "POST", "/internal/oauth/revocations", {
        revocations: { [tokenHash]: expiresAtMs }
      });
      expect(postRes).not.toBeNull();
      expect(postRes!.status).toBe(200);
      expect(postRes!.json.ok).toBe(true);
      expect(postRes!.json.applied).toBe(1);
      expect((postRes!.json.revocations as Record<string, number>)[tokenHash]).toBe(expiresAtMs);

      // Signed GET returns full revocation map
      const getRes = await peerJsonRequest(baseUrl, "GET", "/internal/oauth/revocations");
      expect(getRes).not.toBeNull();
      expect(getRes!.status).toBe(200);
      expect(getRes!.json.ok).toBe(true);
      expect((getRes!.json.revocations as Record<string, number>)[tokenHash]).toBe(expiresAtMs);
    });
  });

  describe("fs.tree_summary action & summarizeDirectoryTree edge cases", () => {
    it("handles maxDepth, maxEntries truncation, ignored dirs, symlinks, equal-size tie-breaking, and negative bounds", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-tree-edge-"));
      tempDirs.push(root);

      await fs.writeFile(path.join(root, "b.txt"), "12345", "utf8");
      await fs.writeFile(path.join(root, "a.txt"), "12345", "utf8");
      await fs.mkdir(path.join(root, "sub", "deep"), { recursive: true });
      await fs.writeFile(path.join(root, "sub", "c.ts"), "1234567890", "utf8");
      await fs.writeFile(path.join(root, "sub", "deep", "d.ts"), "123456789012345", "utf8");
      await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
      await fs.writeFile(path.join(root, "node_modules", "pkg", "index.js"), "ignored", "utf8");
      try {
        await fs.symlink(path.join(root, "a.txt"), path.join(root, "link.txt"));
      } catch {
        // Symlink creation may require privilege on some Windows hosts; skip gracefully
      }

      // Via executeAction("fs.tree_summary")
      const full = (await executeAction("fs.tree_summary", {
        path: root,
        topLargest: 10
      })) as NativeTreeSummaryResult;
      expect(full.fileCount).toBe(4);
      expect(full.dirCount).toBe(2);
      expect(full.skippedIgnoredDirs).toBe(1);
      expect(full.truncated).toBe(false);
      // Equal-size tie-breaker must order a.txt before b.txt
      const equalSized = full.topLargestFiles.filter(f => f.bytes === 5).map(f => f.path);
      expect(equalSized).toEqual(["a.txt", "b.txt"]);

      // maxDepth: 0 should not recurse into sub/
      const shallow = await summarizeDirectoryTree({ path: root, maxDepth: 0 });
      expect(shallow.fileCount).toBe(2);
      expect(shallow.dirCount).toBe(1);

      // maxEntries: 2 should truncate
      const truncated = await summarizeDirectoryTree({ path: root, maxEntries: 2 });
      expect(truncated.truncated).toBe(true);
      expect(truncated.fileCount + truncated.dirCount).toBe(2);

      // Negative bounds should fall back safely to defaults rather than returning 0/empty
      const negFallback = await summarizeDirectoryTree({
        path: root,
        maxDepth: -3,
        maxEntries: -5,
        topLargest: -1
      });
      expect(negFallback.fileCount).toBe(4);
      expect(negFallback.topLargestFiles.length).toBeGreaterThan(0);
    });
  });
});

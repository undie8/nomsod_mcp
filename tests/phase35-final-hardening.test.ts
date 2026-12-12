import http from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { ClusterDashboard, type DashboardDeps } from "../src/supervisor/dashboard.js";
import { createPeerHttpServer, type PeerHttpServerDeps } from "../src/supervisor/peer-http-server.js";
import { createPeerJsonRequester } from "../src/supervisor/supervisor-peer-client.js";
import {
  createSupportClusterCoordinator,
  type SupportClusterCoordinatorDeps
} from "../src/supervisor/support-cluster-coordinator.js";
import { assertSafeHttpUpstreamUrl } from "../src/supervisor/upstream-mcp-http.js";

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

describe("phase35 final hardening", () => {
  it("blocks IPv4 multicast and reserved ranges in upstream-mcp-http while keeping LAN RFC1918 allowed", () => {
    expect(() => assertSafeHttpUpstreamUrl("http://224.0.0.1:8080/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://239.255.255.250:1900/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://240.0.0.1:8080/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://255.255.255.255:8080/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.50:8080/mcp")).not.toThrow();
  });

  it("enforces MAX_REVOKED_TTL_MS and rejects prototype-pollution keys in OAuthStore.revokeTokenKey", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-revoke-key-"));
    tempDirs.push(dir);
    const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster-key-1234567890", dir);
    await store.load();

    const before = Date.now();
    const tenYears = before + 10 * 365 * 24 * 60 * 60 * 1000;
    const oneYear = 365 * 24 * 60 * 60 * 1000;

    await store.revokeTokenKey("__proto__", tenYears);
    await store.revokeTokenKey("constructor", tenYears);
    await store.revokeTokenKey("prototype", tenYears);
    await store.revokeTokenKey("dash:valid-token-hash", tenYears);

    const exported = store.exportRevokedTokens(before);
    expect(Object.hasOwn(exported, "__proto__")).toBe(false);
    expect(Object.hasOwn(exported, "constructor")).toBe(false);
    expect(Object.hasOwn(exported, "prototype")).toBe(false);
    expect(exported["dash:valid-token-hash"]).toBeGreaterThanOrEqual(before + oneYear - 5_000);
    expect(exported["dash:valid-token-hash"]).toBeLessThanOrEqual(Date.now() + oneYear + 5_000);
  });

  it("strips proxy-authorization inbound and proxy-authenticate outbound on /workers proxy", async () => {
    let receivedProxyAuth: string | undefined;
    const upstream = http.createServer((req, res) => {
      receivedProxyAuth = req.headers["proxy-authorization"];
      res.writeHead(200, {
        "content-type": "application/json",
        "proxy-authenticate": "Basic realm=\"proxy\""
      });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await listenEphemeral(upstream);

    const prevUrl = process.env.NOMSOD_WORKERS_DASHBOARD_URL;
    const prevFallback = process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL;
    process.env.NOMSOD_WORKERS_DASHBOARD_URL = `http://127.0.0.1:${upstreamPort}`;
    process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL = `http://127.0.0.1:${upstreamPort}`;

    try {
      const dashboard = new ClusterDashboard({
        version: "0.4.145",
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

      const res = await fetch(`http://127.0.0.1:${frontPort}/workers/api/ping`, {
        headers: { "proxy-authorization": "Basic dXNlcjpwYXNz" }
      });
      expect(res.status).toBe(200);
      expect(receivedProxyAuth).toBeUndefined();
      expect(res.headers.get("proxy-authenticate")).toBeNull();
    } finally {
      if (prevUrl === undefined) delete process.env.NOMSOD_WORKERS_DASHBOARD_URL;
      else process.env.NOMSOD_WORKERS_DASHBOARD_URL = prevUrl;
      if (prevFallback === undefined) delete process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL;
      else process.env.NOMSOD_WORKERS_DASHBOARD_FALLBACK_URL = prevFallback;
    }
  });

  it("accepts signed >256 KiB OAuth revocation sync payloads up to 1 MiB", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-oauth-large-"));
    tempDirs.push(dir);
    const clusterId = "test-cluster";
    const clusterKey = "super-secret-cluster-key-0123456789abcdef";
    const store = new OAuthStore(path.join(dir, "oauth.json"), clusterKey, dir);
    const oauth = new OAuthService("https://mcp.example.test", "owner-key-123", store);
    await oauth.initialize();

    const peerServer = createPeerHttpServer({
      root: dir,
      version: "0.4.145",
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
      registry: { listRecords: () => [] },
      enrollment: { servePeerHttp: async () => false },
      tempMedia: { serveHttp: async () => false },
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
        listSessions: () => [],
        findByRedeemToken: () => undefined,
        redeemSession: async () => ({ ok: false as const, reason: "invalid" as const }),
        revokeSession: async () => null
      },
      oauth
    } as unknown as PeerHttpServerDeps);

    const port = await listenEphemeral(peerServer);
    const baseUrl = `http://127.0.0.1:${port}`;
    const peerJsonRequest = createPeerJsonRequester(clusterId, clusterKey);

    // Build a ~310 KiB payload (~3,500 entries of 69-char keys) exceeding the old 256 KiB cap
    const revocations: Record<string, number> = {};
    const exp = Date.now() + 3_600_000;
    for (let i = 0; i < 3_500; i += 1) {
      revocations[`dash:${String(i).padStart(64, "0")}`] = exp;
    }
    const serializedSize = Buffer.byteLength(JSON.stringify({ revocations }), "utf8");
    expect(serializedSize).toBeGreaterThan(256 * 1024);

    const postRes = await peerJsonRequest(
      baseUrl,
      "POST",
      "/internal/oauth/revocations",
      { revocations },
      10_000,
      1024 * 1024
    );
    expect(postRes).not.toBeNull();
    expect(postRes!.status).toBe(200);
    expect(postRes!.json.applied).toBe(3_500);
  });

  it("filters malformed peer inventory entries with non-string deviceId without throwing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-coord-inv-"));
    tempDirs.push(dir);
    const coordinator = createSupportClusterCoordinator({
      root: dir,
      nodeName: "node-a",
      clusterKey: "secret-key",
      registry: {
        listRecords: () => [],
        markClusterRole: async () => undefined
      },
      supportSessions: {
        exportRecords: () => [],
        mergePeerRecords: async () => ({ applied: 0, newlyRevokedDeviceIds: [] }),
        listSessions: () => [],
        findPendingByRedeemToken: () => undefined,
        redeemSession: async () => ({ ok: false, reason: "invalid" }),
        renameSession: async () => null,
        revokeSession: async () => null,
        verifySupportToken: () => ({ ok: false, reason: "invalid" })
      },
      peerJsonRequest: async (_baseUrl: string, _method: string, target: string) => {
        if (target === "/internal/devices/inventory") {
          return {
            status: 200,
            json: {
              ok: true,
              nodeName: "node-b",
              liveDevices: [
                null,
                { deviceId: 12345 },
                { deviceId: "" },
                { deviceId: "dev-valid", displayName: "PeerBox", online: true }
              ],
              knownDevices: [
                { deviceId: null },
                { deviceId: "dev-known-valid" }
              ]
            }
          };
        }
        return { status: 200, json: { ok: true, devices: [] } };
      },
      getHub: () => ({
        endSupportDevice: async () => false,
        updateSupportDeviceLabel: () => false,
        listDevices: () => []
      }),
      getSshMeshStore: () => ({ listNodes: () => [] }),
      getSshTargetStore: () => ({ listTargets: () => [] }),
      getResolveAuthenticatedPeers: () => async () => ["http://127.0.0.1:9999"]
    } as unknown as SupportClusterCoordinatorDeps);

    const inventory = await coordinator.buildDeviceInventoryAcrossCluster();
    const ids = inventory.map(d => d.deviceId).sort();
    expect(ids).toEqual(["dev-known-valid", "dev-valid"]);
  });
});

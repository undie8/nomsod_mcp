import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { executeSupervisorShutdown } from "../src/supervisor/supervisor-helpers.js";
import { ClusterSshTargetStore, resolveSshOnlineStaleMs } from "../src/supervisor/ssh-target-store.js";
import { createSshTargetDispatcher } from "../src/supervisor/ssh-target-dispatcher.js";
import { createToolAuditLogger } from "../src/gateway/audit-log.js";
import { extractMappedIpv4, isBlockedTransitionIpv6 } from "../src/shared/ssrf-ip.js";
import { assertSafeBinarySourceUrl } from "../src/agent/actions-binary.js";
import { assertSafeRelayUrlResolved } from "../src/supervisor/relay-http.js";
import { assertSafeHttpUpstreamUrlResolved } from "../src/supervisor/upstream-mcp-http.js";
import { isSameOriginPost } from "../src/gateway/oauth-helpers.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { signClusterToken } from "../src/shared/cluster-token.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeReq(headers: Record<string, string>): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage;
}

describe("Phase 29 (v0.4.139) 9.5+ Polish & Hardening", () => {
  describe("Pillar 3: Fault-isolated shutdown, SSH failover/staleness, and reqId audit correlation", () => {
    it("invokes closeAllConnections after httpGraceMs and returns errors when shutdown steps fail", async () => {
      let closeAllCalled = false;
      let closeCb: (() => void) | undefined;
      const hangingServer = {
        closeIdleConnections: () => {},
        closeAllConnections: () => {
          closeAllCalled = true;
          closeCb?.();
        },
        close: (cb?: () => void) => {
          closeCb = cb;
        }
      };

      let hubClosed = false;
      const reported: string[] = [];
      const result = await executeSupervisorShutdown({
        servers: [hangingServer],
        stopTimers: () => {},
        storeAndPeerSteps: [
          {
            label: "failingStore",
            stop: () => {
              throw new Error("disk full");
            }
          }
        ],
        shutdownRuntime: async () => {},
        closeHub: () => {
          hubClosed = true;
        },
        httpGraceMs: 25,
        forceExitMs: 2_000,
        onError: label => reported.push(label)
      });

      expect(closeAllCalled).toBe(true);
      expect(hubClosed).toBe(true);
      expect(reported).toEqual(["failingStore"]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].label).toBe("failingStore");
    });

    it("triggers onForceExit(1) when shutdown stalls past forceExitMs", async () => {
      let forcedCode: number | null = null;
      let releaseRuntime!: () => void;
      const runtimeGate = new Promise<void>(resolve => {
        releaseRuntime = resolve;
      });

      const shutdownPromise = executeSupervisorShutdown({
        servers: [],
        stopTimers: () => {},
        storeAndPeerSteps: [],
        shutdownRuntime: () => runtimeGate,
        closeHub: () => {},
        forceExitMs: 30,
        onForceExit: code => {
          forcedCode = code;
          releaseRuntime();
        }
      });

      await shutdownPromise;
      expect(forcedCode).toBe(1);
    });

    it("computes stale SSH target online status in listEffectiveTargets() and fails over in runPeriodicProbeSweep()", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-p29-ssh-"));
      try {
        const store = new ClusterSshTargetStore({
          rootDir: tmpDir,
          stateFilePath: path.join(tmpDir, "ssh-targets.json"),
          nodeName: "NodeA",
          clusterId: "cluster-test",
          clusterKey: "test-key",
          resolvePeers: async () => []
        });
        await store.start();
        const saved = await store.saveTarget({
          id: "office-pc",
          label: "Office PC",
          host: "192.168.1.96",
          port: 22,
          username: "admin",
          viaNode: "OfflineRelay"
        });

        await store.recordProbeResult(saved.id, {
          ok: true,
          id: saved.id,
          deviceId: saved.deviceId,
          viaNode: "OfflineRelay",
          latencyMs: 10,
          platform: "windows",
          remoteHostname: "OFFICE-PC"
        });

        const futureMs = Date.now() + resolveSshOnlineStaleMs() + 60_000;
        const effective = store.listEffectiveTargets(false, futureMs);
        expect(effective).toHaveLength(1);
        expect(effective[0].online).toBe(false);

        const probedRelays: string[] = [];
        const fakeHub = {
          listDevices: () => [
            {
              deviceId: "dev_fallback",
              displayName: "FallbackRelay",
              hostname: "FallbackRelay",
              online: true,
              isSupportGuest: false
            }
          ],
          request: async (deviceId: string, method: string) => {
            probedRelays.push(`${deviceId}:${method}`);
            return {
              ok: true,
              remoteHostname: "OFFICE-PC",
              platform: "windows",
              latencyMs: 12
            };
          }
        };

        const fakeMesh = {
          listNodes: () => [],
          listRevokedNodeIds: () => [],
          listActivePublicKeys: () => [],
          listRevokedPublicKeys: () => []
        };

        const dispatcher = createSshTargetDispatcher({
          nodeName: "NodeA",
          hub: fakeHub as never,
          sshMeshStore: fakeMesh as never,
          sshTargetStore: store
        });

        await dispatcher.runPeriodicProbeSweep(0);
        expect(probedRelays[0]).toBe("dev_fallback:ssh_target.exec_rpc");
        const refreshed = store.listEffectiveTargets(false, Date.now());
        expect(refreshed[0].online).toBe(true);
        await store.stop();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("persists reqId in tool-audit.jsonl entries for request correlation", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-p29-audit-"));
      try {
        const auditPath = path.join(tmpDir, "tool-audit.jsonl");
        const logger = createToolAuditLogger({ filePath: auditPath });
        logger.record({
          reqId: "req-abc12345",
          tool: "list_computers",
          ok: true,
          durationMs: 14
        });
        await logger.flush();

        const raw = fs.readFileSync(auditPath, "utf8").trim();
        const parsed = JSON.parse(raw) as { reqId?: string; tool?: string; ok?: boolean };
        expect(parsed.reqId).toBe("req-abc12345");
        expect(parsed.tool).toBe("list_computers");
        expect(parsed.ok).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Pillar 2: Shared IPv6 transition SSRF guards, OAuth/Dashboard hardening, and fail-closed OTA", () => {
    it("extracts mapped IPv4 and blocks NAT64, 6to4, Teredo, and IPv4-compatible IPv6 transition ranges", () => {
      expect(extractMappedIpv4("::ffff:127.0.0.1")).toBe("127.0.0.1");
      expect(extractMappedIpv4("::ffff:7f00:1")).toBe("127.0.0.1");
      expect(extractMappedIpv4("::ffff:a9fe:a9fe")).toBe("169.254.169.254");
      expect(extractMappedIpv4("2001:4860:4860::8888")).toBeNull();

      expect(isBlockedTransitionIpv6("64:ff9b::169.254.169.254")).toBe(true);
      expect(isBlockedTransitionIpv6("64:ff9b:1::a9fe:a9fe")).toBe(true);
      expect(isBlockedTransitionIpv6("2002:a9fe:a9fe::1")).toBe(true);
      expect(isBlockedTransitionIpv6("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toBe(true);
      expect(isBlockedTransitionIpv6("2001::1")).toBe(true);
      expect(isBlockedTransitionIpv6("::127.0.0.1")).toBe(true);
      expect(isBlockedTransitionIpv6("::7f00:1")).toBe(true);
      expect(isBlockedTransitionIpv6("2606:4700:4700::1111")).toBe(false);
    });

    it("blocks IPv6 transition literals across actions-binary, relay-http, and upstream-mcp-http while keeping LAN RFC1918 upstream MCP allowed", async () => {
      const blockedUrls = [
        "https://[64:ff9b::169.254.169.254]/latest/meta-data",
        "https://[2002:a9fe:a9fe::1]/hook",
        "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/mcp"
      ];
      for (const url of blockedUrls) {
        await expect(assertSafeBinarySourceUrl(new URL(url))).rejects.toThrow(/blocked|private|loopback|reserved/i);
        await expect(assertSafeRelayUrlResolved(url, "Webhook URL")).rejects.toThrow(/blocked|private|loopback|reserved/i);
        await expect(assertSafeHttpUpstreamUrlResolved(url)).rejects.toThrow(/blocked|private|loopback|reserved/i);
      }

      // Standing guardrail: LAN RFC1918 upstream MCP on non-internal port remains allowed
      await expect(assertSafeHttpUpstreamUrlResolved("http://192.168.1.50:8080/mcp")).resolves.toBeUndefined();
    });

    it("fails closed in isSameOriginPost when Origin, Referer, and Sec-Fetch-Site are all absent", () => {
      const base = "https://mcp.nomsod.net";
      expect(isSameOriginPost(makeReq({}), base)).toBe(false);
      expect(isSameOriginPost(makeReq({ "sec-fetch-site": "cross-site" }), base)).toBe(false);
      expect(isSameOriginPost(makeReq({ "sec-fetch-site": "same-origin" }), base)).toBe(true);
      expect(isSameOriginPost(makeReq({ origin: "https://mcp.nomsod.net" }), base)).toBe(true);
      expect(isSameOriginPost(makeReq({ origin: "https://evil.example" }), base)).toBe(false);
      expect(isSameOriginPost(makeReq({ referer: "https://mcp.nomsod.net/oauth/authorize" }), base)).toBe(true);
      expect(isSameOriginPost(makeReq({ origin: "https://mcp.nomsod.net" }), "not-a-url")).toBe(false);
    });

    it("revokes dashboard session cookies server-side on logout via revokeDashboardSession()", async () => {
      const store = new OAuthStore(undefined, "test-cluster-key-dash-revoke");
      const service = new OAuthService("https://mcp.nomsod.net", "owner-key-123", store, {
        googleAuth: {
          clientId: "cid",
          clientSecret: "csec",
          allowedEmails: ["owner@example.com"]
        }
      });
      await service.initialize();

      const signingKey = (process.env.NOMSOD_CLUSTER_KEY || "owner-key-123").trim();
      const token = signClusterToken("ndsh1", { email: "owner@example.com" }, signingKey, 3600);
      const req = makeReq({ cookie: `nomsod_dash=${token}` });

      expect(service.verifyDashboardSession(req)).toEqual({ email: "owner@example.com" });
      service.revokeDashboardSession(req);
      expect(service.verifyDashboardSession(req)).toBeNull();
    });

    it("enforces fail-closed OTA signing and HTTPS-only macOS bootstrap in release/update scripts", () => {
      const publishPs1 = fs.readFileSync(path.join(REPO_ROOT, "scripts/release/publish.ps1"), "utf8");
      expect(publishPs1).toContain("[switch]$AllowUnsigned");
      expect(publishPs1).toContain("Refusing to publish unsigned release manifests");

      for (const rel of [
        "scripts/windows/update.ps1",
        "scripts/windows/sync-distribution.ps1",
        "scripts/macos/update.sh",
        "scripts/macos/sync-distribution.sh"
      ]) {
        const script = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
        expect(script).toMatch(/refusing unverified|refusing unsigned update|cannot verify manifest signature/i);
      }

      const macBootstrap = fs.readFileSync(path.join(REPO_ROOT, "scripts/bootstrap/macos.sh"), "utf8");
      expect(macBootstrap).toContain("--proto '=https' --tlsv1.2");
      expect(macBootstrap).toMatch(/must use https:\/\//i);
    });
  });
});

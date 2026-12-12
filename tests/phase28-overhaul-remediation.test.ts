import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSafeBinarySourceUrl } from "../src/agent/actions-binary.js";
import { archiveIncidentsLog } from "../src/bootstrap/logging.js";
import { getMcpRequestContext, runWithMcpRequestContext } from "../src/gateway/request-context.js";
import { signClusterToken } from "../src/shared/cluster-token.js";
import {
  PEER_SYNC_TOKEN_PREFIX,
  createPeerRequestAuth,
  verifyPeerAuthHeaders,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";
import { createSshTargetDispatcher } from "../src/supervisor/ssh-target-dispatcher.js";
import {
  ClusterSshTargetStore,
  DEFAULT_SSH_ONLINE_STALE_MS,
  isSshTargetEffectivelyOnline
} from "../src/supervisor/ssh-target-store.js";
import { executeSupervisorShutdown } from "../src/supervisor/supervisor-helpers.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("Phase 28 overhaul remediation (v0.4.138)", () => {
  describe("Track 1: Ed25519 release signing, pre-body peer auth & IPv6 SSRF", () => {
    it("signs and verifies release manifests + installer SHA-256 and rejects tampered manifests", () => {
      const dir = makeTempDir("nomsod-sign-");
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const privPath = path.join(dir, "release-signing.key.pem");
      const pubPath = path.join(dir, "release-public.pem");
      const installerPath = path.join(dir, "NomsodMCP-Setup.exe");
      const manifestPath = path.join(dir, "windows.json");

      writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }));
      writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }));
      writeFileSync(installerPath, "dummy-installer-binary-content");
      writeFileSync(
        manifestPath,
        JSON.stringify({ version: "0.4.138", zipSha256: "a".repeat(64) }, null, 2)
      );

      const scriptPath = path.join(REPO_ROOT, "scripts", "release", "release-signing.mjs");
      execFileSync(
        process.execPath,
        [scriptPath, "sign", "--manifest", manifestPath, "--private", privPath, "--installer", installerPath],
        { stdio: "pipe" }
      );

      const signed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      expect(signed.signatureAlg).toBe("ed25519");
      expect(typeof signed.signature).toBe("string");
      expect(typeof signed.installerSha256).toBe("string");

      // Valid verification succeeds
      execFileSync(
        process.execPath,
        [scriptPath, "verify", "--manifest", manifestPath, "--public", pubPath, "--installer", installerPath],
        { stdio: "pipe" }
      );

      // Tampering with version fails verification
      signed.version = "0.4.999";
      writeFileSync(manifestPath, JSON.stringify(signed, null, 2));
      expect(() =>
        execFileSync(
          process.execPath,
          [scriptPath, "verify", "--manifest", manifestPath, "--public", pubPath],
          { stdio: "pipe" }
        )
      ).toThrow();
    });

    it("rejects unauthenticated peer headers pre-body and enforces fail-closed bodySha256 on non-empty bodies", () => {
      const clusterId = "cluster-test-28";
      const clusterKey = "k".repeat(64);
      const body = JSON.stringify({ hello: "world" });
      const validAuth = createPeerRequestAuth(clusterId, clusterKey, "POST", "http://127.0.0.1:34106", "/peer/sync", body);
      const validHeaders = validAuth.headers;
      const makeReq = (headers: Record<string, string>) =>
        ({
          method: "POST",
          headers,
          socket: { localAddress: "127.0.0.1", localPort: 34106 }
        }) as unknown as IncomingMessage;

      // Missing auth fails pre-body check
      expect(verifyPeerAuthHeaders(makeReq({}), "/peer/sync", clusterId, clusterKey).ok).toBe(false);

      // Valid headers pass pre-body check without consuming nonce, then pass full verify
      const preCheck = verifyPeerAuthHeaders(makeReq(validHeaders), "/peer/sync", clusterId, clusterKey);
      expect(preCheck.ok).toBe(true);
      const fullCheck = verifyPeerAuthRequest(makeReq(validHeaders), "/peer/sync", clusterId, clusterKey, body);
      expect(fullCheck.ok).toBe(true);

      // Replay of same nonce is rejected
      expect(verifyPeerAuthRequest(makeReq(validHeaders), "/peer/sync", clusterId, clusterKey, body).ok).toBe(false);

      // Token WITHOUT bodySha256 is rejected when request has a non-empty body (fail-closed)
      const nonceNoHash = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      const tokenNoHash = signClusterToken(
        PEER_SYNC_TOKEN_PREFIX,
        {
          clusterId,
          purpose: "peer-sync",
          method: "POST",
          targetHost: "127.0.0.1:34106",
          requestTarget: "/peer/sync",
          reqNonce: nonceNoHash,
          expAt: Math.floor(Date.now() / 1000) + 60
        },
        clusterKey
      );
      const noHashHeaders = {
        authorization: `Bearer ${tokenNoHash}`,
        "x-nomsod-req-nonce": nonceNoHash
      };
      expect(verifyPeerAuthRequest(makeReq(noHashHeaders), "/peer/sync", clusterId, clusterKey, body).ok).toBe(false);
    });

    it("blocks IPv6 transition SSRF addresses (NAT64, 6to4, Teredo, IPv4-compat) and returns pinned IP for public URLs", async () => {
      const blockedUrls = [
        "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
        "http://[2002:a9fe:a9fe::1]/",
        "http://[2001:0::1]/",
        "http://[::169.254.169.254]/"
      ];
      for (const url of blockedUrls) {
        await expect(assertSafeBinarySourceUrl(new URL(url))).rejects.toThrow(/blocked|private|internal|metadata|loopback/i);
      }

      const ok = await assertSafeBinarySourceUrl(new URL("https://1.1.1.1/file.bin"));
      expect(ok.pinnedAddress).toBe("1.1.1.1");
      expect(ok.family).toBe(4);
    });
  });

  describe("Track 3: Shutdown fault isolation, incident archiving & request correlation IDs", () => {
    it("isolates failing shutdown steps with Promise.allSettled and still runs runtime shutdown + hub close", async () => {
      const order: string[] = [];
      const errors: Array<{ label: string; error: unknown }> = [];
      const res = await executeSupervisorShutdown({
        stopTimers: () => {
          order.push("stopTimers");
        },
        servers: [
          {
            close: (cb) => {
              order.push("server.close");
              cb?.();
            }
          }
        ],
        storeAndPeerSteps: [
          {
            label: "brokenStore",
            stop: async () => {
              order.push("brokenStore");
              throw new Error("disk busy");
            }
          },
          {
            label: "healthyStore",
            stop: async () => {
              order.push("healthyStore");
            }
          }
        ],
        shutdownRuntime: async () => {
          order.push("shutdownRuntime");
        },
        closeHub: () => {
          order.push("closeHub");
        },
        onError: (label, error) => errors.push({ label, error })
      });

      expect(order).toEqual(["stopTimers", "server.close", "brokenStore", "healthyStore", "shutdownRuntime", "closeHub"]);
      expect(res.errors).toHaveLength(1);
      expect(errors[0]?.label).toBe("brokenStore");
    });

    it("delegates archiveIncidentsLog to shared/incidents.ts and returns archived path", async () => {
      const dir = makeTempDir("nomsod-inc-");
      const incPath = path.join(dir, "incidents.log");
      writeFileSync(incPath, JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "boom" }) + "\n");

      const archived = await archiveIncidentsLog(dir);
      expect(archived).toBeTruthy();
      expect(archived).toMatch(/incidents\.\d{8}-\d{6}\.log$/);
      expect(existsSync(archived!)).toBe(true);
      expect(existsSync(incPath)).toBe(false);
    });

    it("auto-generates an 8-char hex reqId inside runWithMcpRequestContext", () => {
      let seenReqId: string | undefined;
      runWithMcpRequestContext({ accountEmail: "tester@example.com" }, () => {
        seenReqId = getMcpRequestContext()?.reqId;
      });
      expect(seenReqId).toMatch(/^[0-9a-f]{8}$/);
    });
  });

  describe("Live SSH fixes: staleness TTL, cross-node sync & viaNode failover telemetry", () => {
    it("marks SSH targets stale after DEFAULT_SSH_ONLINE_STALE_MS and bumps updatedAtMs on markActivity", async () => {
      const dir = makeTempDir("nomsod-ssh-store-");
      const store = new ClusterSshTargetStore({
        rootDir: dir,
        nodeName: "Undie",
        clusterId: "c1",
        clusterKey: "k".repeat(64),
        resolvePeers: async () => []
      });
      await store.start();
      const saved = await store.saveTarget({
        id: "office_pc",
        label: "Office PC",
        host: "192.168.1.96",
        username: "admin",
        viaNode: "Undie"
      });

      const baseNow = Date.now();
      expect(
        isSshTargetEffectivelyOnline(
          { ...saved, online: true, lastCheckedAtMs: baseNow - 60_000, lastSeenAtMs: baseNow - 60_000 },
          baseNow
        )
      ).toBe(true);
      expect(
        isSshTargetEffectivelyOnline(
          {
            ...saved,
            online: true,
            lastCheckedAtMs: baseNow - DEFAULT_SSH_ONLINE_STALE_MS - 1_000,
            lastSeenAtMs: baseNow - DEFAULT_SSH_ONLINE_STALE_MS - 1_000
          },
          baseNow
        )
      ).toBe(false);

      const beforeUpdatedAt = saved.updatedAtMs;
      await new Promise(r => setTimeout(r, 10));
      await store.markActivity("office_pc", true);
      const after = store.getTarget("office_pc");
      expect(after?.online).toBe(true);
      expect(after?.updatedAtMs).toBeGreaterThan(beforeUpdatedAt);
      store.stop();
    });

    it("preserves attemptedViaNodes and per-node errors across SSH failover instead of hiding preferred viaNode", async () => {
      const dir = makeTempDir("nomsod-ssh-disp-");
      const store = new ClusterSshTargetStore({
        rootDir: dir,
        nodeName: "Undie",
        clusterId: "c1",
        clusterKey: "k".repeat(64),
        resolvePeers: async () => []
      });
      await store.start();
      await store.saveTarget({
        id: "office_pc",
        label: "Office PC",
        host: "192.168.1.96",
        username: "admin",
        viaNode: "Undie"
      });

      const fakeHub = {
        listDevices: () => [
          { deviceId: "dev_undie", displayName: "Undie", hostname: "Undie", online: true, platform: "win32" },
          {
            deviceId: "dev_mac",
            displayName: "GUNs-MacBook-Air.local",
            hostname: "GUNs-MacBook-Air.local",
            online: true,
            platform: "darwin"
          }
        ],
        request: vi.fn(async (deviceId: string) => {
          if (deviceId === "dev_undie") {
            return { ok: false, error: "ssh: connect to host 192.168.1.96 port 22: Connection timed out" };
          }
          return { ok: false, error: "ssh: connect to host 192.168.1.96 port 22: Operation timed out" };
        })
      };

      const fakeMesh = {
        listKeys: () => ({ active: [], revoked: [] })
      };

      const dispatcher = createSshTargetDispatcher({
        nodeName: "Undie",
        hub: fakeHub as unknown as Parameters<typeof createSshTargetDispatcher>[0]["hub"],
        sshMeshStore: fakeMesh as unknown as Parameters<typeof createSshTargetDispatcher>[0]["sshMeshStore"],
        sshTargetStore: store
      });

      const probe = (await dispatcher.dispatchSshTargetRequest("ssh_office_pc", "ssh.probe", {}, 5_000)) as {
        ok: boolean;
        viaNode?: string;
        error?: string;
      };

      expect(probe.ok).toBe(false);
      expect(probe.viaNode).toBe("Undie -> GUNs-MacBook-Air.local");
      expect(probe.error).toContain("Undie:");
      expect(probe.error).toContain("GUNs-MacBook-Air.local:");

      dispatcher.clearTimers();
      store.stop();
    });
  });
});

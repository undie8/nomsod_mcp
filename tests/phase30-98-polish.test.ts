import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createToolAuditLogger, readRecentAuditEntries } from "../src/gateway/audit-log.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { signClusterToken } from "../src/shared/cluster-token.js";
import { extractMappedIpv4, isBlockedTransitionIpv6 } from "../src/shared/ssrf-ip.js";
import { ClusterSshTargetStore } from "../src/supervisor/ssh-target-store.js";
import { createCoalescedShutdownRunner } from "../src/supervisor/supervisor-helpers.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("Phase 30 — 9.8+ Polish Verification (v0.4.140)", () => {
  describe("Pillar 2: Self-hardened IPv6 normalization & durable revocation", () => {
    it("normalizes non-canonical IPv6 literals in extractMappedIpv4 and isBlockedTransitionIpv6", () => {
      expect(extractMappedIpv4("0:0:0:0:0:ffff:127.0.0.1")).toBe("127.0.0.1");
      expect(extractMappedIpv4("0000:0000:0000:0000:0000:ffff:7f00:0001")).toBe("127.0.0.1");
      expect(extractMappedIpv4("[::FFFF:169.254.169.254]")).toBe("169.254.169.254");
      expect(extractMappedIpv4("2606:4700:4700::1111")).toBeNull();

      expect(isBlockedTransitionIpv6("0064:ff9b::127.0.0.1")).toBe(true);
      expect(isBlockedTransitionIpv6("0064:ff9b:0001::10.0.0.1")).toBe(true);
      expect(isBlockedTransitionIpv6("2001:0000:4136:e378::1")).toBe(true);
      expect(isBlockedTransitionIpv6("2002:0a00:0001::1")).toBe(true);
      expect(isBlockedTransitionIpv6("0:0:0:0:0:0:127.0.0.1")).toBe(true);
      expect(isBlockedTransitionIpv6("::")).toBe(false);
      expect(isBlockedTransitionIpv6("::1")).toBe(false);
      expect(isBlockedTransitionIpv6("0:0:0:0:0:0:0:1")).toBe(false);
      expect(isBlockedTransitionIpv6("2606:4700:4700::1111")).toBe(false);
    });

    it("persists revoked dashboard sessions across OAuthService restarts", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-p30-oauth-"));
      try {
        const oauthFile = path.join(tmpDir, "oauth.json");
        const clusterKey = "test-cluster-key-phase30-persistent-revocation";
        const googleAuth = {
          clientId: "cid",
          clientSecret: "csec",
          allowedEmails: ["owner@example.com"]
        };

        const store1 = new OAuthStore(oauthFile, clusterKey, tmpDir);
        const oauth1 = new OAuthService("https://mcp.nomsod.net", clusterKey, store1, { googleAuth });

        const signingKey = (process.env.NOMSOD_CLUSTER_KEY || clusterKey).trim();
        const token = signClusterToken("ndsh1", { email: "owner@example.com" }, signingKey, 3600);
        const req = {
          headers: { cookie: `nomsod_dash=${encodeURIComponent(token)}` }
        } as unknown as IncomingMessage;

        expect(oauth1.verifyDashboardSession(req)).toEqual({ email: "owner@example.com" });
        await oauth1.revokeDashboardSession(req);
        expect(oauth1.verifyDashboardSession(req)).toBeNull();

        // Simulate supervisor restart with fresh OAuthStore + OAuthService instances
        const store2 = new OAuthStore(oauthFile, clusterKey, tmpDir);
        const oauth2 = new OAuthService("https://mcp.nomsod.net", clusterKey, store2, { googleAuth });
        expect(oauth2.verifyDashboardSession(req)).toBeNull();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("enforces https:// on ManifestUrl in scripts/windows/update.ps1", () => {
      const updatePs1 = fs.readFileSync(path.join(REPO_ROOT, "scripts/windows/update.ps1"), "utf8");
      expect(updatePs1).toContain('Refusing non-HTTPS ManifestUrl');
      expect(updatePs1).toContain('$ManifestUrl.StartsWith("https://"');
    });
  });

  describe("Pillar 3: SSH statusStale, reqId audit filter, and shutdownPromise", () => {
    it("marks stale SSH targets with statusStale: true while keeping confirmed-offline targets distinct", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-p30-ssh-"));
      try {
        const store = new ClusterSshTargetStore({
          rootDir: tmpDir,
          stateFilePath: path.join(tmpDir, "ssh-targets.json"),
          nodeName: "NodeA",
          clusterId: "cluster-test",
          clusterKey: "test-cluster-key",
          resolvePeers: async () => []
        });
        await store.start();
        const staleSaved = await store.saveTarget({ id: "stale-host", label: "Stale", host: "192.168.1.96", username: "admin" });
        const downSaved = await store.saveTarget({ id: "down-host", label: "Down", host: "192.168.1.97", username: "admin" });
        const freshSaved = await store.saveTarget({ id: "fresh-host", label: "Fresh", host: "192.168.1.98", username: "admin" });

        await store.recordProbeResult(staleSaved.id, { ok: true, id: staleSaved.id, deviceId: staleSaved.deviceId, viaNode: "NodeA", latencyMs: 10, platform: "windows", remoteHostname: "STALE" });
        await store.recordProbeResult(downSaved.id, { ok: false, id: downSaved.id, deviceId: downSaved.deviceId, viaNode: "NodeA", latencyMs: 0, error: "timeout" });
        await store.recordProbeResult(freshSaved.id, { ok: true, id: freshSaved.id, deviceId: freshSaved.deviceId, viaNode: "NodeA", latencyMs: 10, platform: "windows", remoteHostname: "FRESH" });

        const now = Date.now();
        const staleRec = store.getTarget("stale-host")!;
        staleRec.lastCheckedAtMs = now - 60 * 60_000;
        staleRec.lastSeenAtMs = now - 60 * 60_000;
        const downRec = store.getTarget("down-host")!;
        downRec.lastCheckedAtMs = now - 60 * 60_000;

        const effective = store.listEffectiveTargets(false, now);
        const byId = new Map(effective.map(t => [t.id, t]));

        expect(byId.get("stale-host")?.online).toBe(false);
        expect(byId.get("stale-host")?.statusStale).toBe(true);
        expect(byId.get("down-host")?.online).toBe(false);
        expect(byId.get("down-host")?.statusStale).toBeUndefined();
        expect(byId.get("fresh-host")?.online).toBe(true);
        expect(byId.get("fresh-host")?.statusStale).toBeUndefined();

        await store.stop();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("filters tool-audit.jsonl entries by reqId via readRecentAuditEntries", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-p30-audit-"));
      try {
        const auditPath = path.join(tmpDir, "tool-audit.jsonl");
        const logger = createToolAuditLogger({ filePath: auditPath });
        logger.record({ reqId: "req-alpha", tool: "list_computers", ok: true, durationMs: 11 });
        logger.record({
          reqId: "req-beta",
          tool: "execute_command",
          ok: false,
          durationMs: 25,
          error: "Permission denied"
        });
        await logger.flush();

        const alphaOnly = await readRecentAuditEntries(auditPath, { reqId: "req-alpha" });
        expect(alphaOnly).toHaveLength(1);
        expect(alphaOnly[0]?.reqId).toBe("req-alpha");
        expect(alphaOnly[0]?.tool).toBe("list_computers");

        const betaOnly = await readRecentAuditEntries(auditPath, { reqId: "req-beta", errorsOnly: true });
        expect(betaOnly).toHaveLength(1);
        expect(betaOnly[0]?.reqId).toBe("req-beta");
        expect(betaOnly[0]?.error).toContain("Permission denied");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("coalesces concurrent/duplicate shutdown invocations via createCoalescedShutdownRunner", async () => {
      const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "src/supervisor/main.ts"), "utf8");
      expect(mainSrc).toContain("createCoalescedShutdownRunner(");

      let executions = 0;
      let resolveRun!: (code: number) => void;
      const run = createCoalescedShutdownRunner(
        () =>
          new Promise<number>(resolve => {
            executions += 1;
            resolveRun = resolve;
          })
      );

      const p1 = run();
      const p2 = run();
      const p3 = run();
      expect(p1).toBe(p2);
      expect(p2).toBe(p3);
      expect(executions).toBe(1);

      resolveRun(0);
      expect(await Promise.all([p1, p2, p3])).toEqual([0, 0, 0]);
      expect(executions).toBe(1);
    });
  });
});

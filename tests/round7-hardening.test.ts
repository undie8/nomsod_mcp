import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { redactAuditValue } from "../src/gateway/audit-log.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { fetchJson, fetchPeerHubView } from "../src/supervisor/cluster-consistency.js";
import { signPeerHealthProof } from "../src/supervisor/cluster-sync-utils.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";
import {
  assertSafeHttpUpstreamUrlResolved,
  ClusterUpstreamMcpStore
} from "../src/supervisor/upstream-mcp-store.js";

const readRepoFile = (rel: string) => readFileSync(path.resolve(rel), "utf8");

describe("Round 7 hardening — OAuth, Audit, Cluster Sync, Upstream MCP, Scripts", () => {
  it("does not burn an OAuth authorization code when validate predicate fails", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-r7-oauth-"));
    try {
      const store = new OAuthStore(path.join(dir, "oauth.json"));
      const code = await store.issueAuthorizationCode({
        clientId: "client-a",
        redirectUri: "http://[::1]:8080/callback",
        scope: "mcp",
        resource: "https://mcp.example.test/mcp",
        codeChallenge: "challenge-123",
        expiresAt: Date.now() + 60_000
      });

      // Wrong clientId must fail without burning the code
      const rejected = await store.consumeAuthorizationCode(code, rec => rec.clientId === "client-wrong");
      expect(rejected).toBeUndefined();

      // Correct clientId must still succeed
      const accepted = await store.consumeAuthorizationCode(code, rec => rec.clientId === "client-a");
      expect(accepted?.clientId).toBe("client-a");
      expect(accepted?.redirectUri).toBe("http://[::1]:8080/callback");

      // Replay must fail now that it was consumed
      const replayed = await store.consumeAuthorizationCode(code, rec => rec.clientId === "client-a");
      expect(replayed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports IPv6 loopback http://[::1] in OAuth redirect_uri validation", () => {
    const oauthHelpersSource = readRepoFile("src/gateway/oauth-helpers.ts");
    const oauthTokenSource = readRepoFile("src/gateway/oauth-token.ts");
    expect(oauthHelpersSource).toContain('"[::1]"');
    expect(oauthTokenSource).toContain("consumeAuthorizationCode(code, candidate =>");
  });

  it("redacts expanded sensitive keys, non-HTTP URI credentials, and API/JWT tokens in audit logs", () => {
    const redacted = redactAuditValue({
      bearer: "tok-1",
      jwt: "tok-2",
      private_key: "-----BEGIN PRIVATE KEY-----",
      credentials: { user: "a", pass: "b" },
      dbUrl: "postgres://admin:supersecret@db.internal:5432/prod",
      redisUrl: "redis://:myredispass@127.0.0.1:6379/0",
      openai: "key=sk-1234567890abcdefghijklmnop",
      github: "ghp_1234567890abcdefghijklmnopqrstuvwx",
      google: "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234567",
      jwtInline: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
    }) as Record<string, unknown>;

    expect(redacted.bearer).toBe("[REDACTED]");
    expect(redacted.jwt).toBe("[REDACTED]");
    expect(redacted.private_key).toBe("[REDACTED]");
    expect(redacted.credentials).toBe("[REDACTED]");
    expect(String(redacted.dbUrl)).not.toContain("supersecret");
    expect(String(redacted.dbUrl)).toContain("postgres://admin:[REDACTED]@db.internal:5432/prod");
    expect(String(redacted.redisUrl)).not.toContain("myredispass");
    expect(String(redacted.openai)).not.toContain("sk-1234567890");
    expect(String(redacted.github)).not.toContain("ghp_1234567890");
    expect(String(redacted.google)).not.toContain("AIzaSyAbCdEf");
    expect(String(redacted.jwtInline)).not.toContain("eyJhbGciOiJIUzI1NiIs");
  });

  it("verifies x-nomsod-peer-proof in fetchPeerHubView and rejects oversized fetchJson responses", async () => {
    const clusterId = "cluster-r7-test";
    const clusterKey = "super-secret-cluster-key-r7";

    const server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/oversized") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, pad: "x".repeat(80 * 1024) }));
        return;
      }
      if (u.pathname === "/health") {
        const nonce = u.searchParams.get("nonce") || "";
        const payload = JSON.stringify({
          ok: true,
          clusterId,
          gatewayNode: "peer-1",
          hubId: "hub-1",
          deviceIds: ["dev-1"],
          tunnelReady: true
        });
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (nonce && u.searchParams.get("forged") !== "1") {
          headers["x-nomsod-peer-proof"] = signPeerHealthProof(
            clusterId,
            clusterKey,
            nonce,
            `127.0.0.1:${port}`,
            payload
          );
        }
        res.writeHead(200, headers);
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const validView = await fetchPeerHubView(base, 2_000, { clusterId, clusterKey });
      expect(validView.reachable).toBe(true);
      expect(validView.deviceIds).toEqual(["dev-1"]);

      const wrongKeyView = await fetchPeerHubView(base, 2_000, { clusterId, clusterKey: "wrong-key" });
      expect(wrongKeyView.reachable).toBe(false);

      const oversized = await fetchJson(`${base}/oversized`, 2_000);
      expect(oversized).toBeUndefined();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("prevents SSH mesh peer sync from resurrecting a locally revoked node", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-r7-ssh-"));
    try {
      const store = new ClusterSshMeshStore({
        rootDir: dir,
        nodeName: "test-node",
        stateFilePath: path.join(dir, "ssh-mesh.json"),
        clusterId: "cluster-r7",
        clusterKey: "cluster-key-r7",
        resolvePeers: async () => []
      });
      const baseRecord = {
        deviceId: "dev-revoked",
        displayName: "Revoked Box",
        alias: "nomsod-revoked",
        hostname: "revoked.local",
        platform: "linux" as const,
        sshUser: "alice",
        sshPort: 22,
        tailscaleIp: "100.64.0.10",
        lanIps: ["192.168.1.10"],
        clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyAlpha11111111111111111111111111111111 nomsod-mesh:dev-revoked",
        hostPublicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyAlpha11111111111111111111111111111111"],
        sshdListening: true,
        updatedAtMs: Date.now()
      };
      await store.upsertNode(baseRecord);
      await store.revokeNode("dev-revoked");

      // Attempt to merge a remote unrevoked snapshot with a newer timestamp
      const changed = await store.mergeRemoteNodes([
        {
          ...baseRecord,
          updatedAtMs: Date.now() + 60_000,
          revoked: false
        }
      ]);
      expect(changed).toBe(0);
      const node = store.listNodes(true).find(n => n.deviceId === "dev-revoked");
      expect(node?.revoked).toBe(true);
      await store.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on unresolvable DNS in assertSafeHttpUpstreamUrlResolved and validates HTTP URLs in save()", async () => {
    await expect(
      assertSafeHttpUpstreamUrlResolved("https://nonexistent.nomsod-r7-test.invalid/mcp")
    ).rejects.toThrow();

    const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-r7-mcp-"));
    try {
      const store = new ClusterUpstreamMcpStore({
        rootDir: dir,
        nodeName: "test-node",
        storeDir: path.join(dir, "upstream-mcps"),
        clusterId: "cluster-r7",
        clusterKey: "cluster-key-r7"
      });
      await expect(
        store.save({
          id: "bad-metadata",
          transport: "http",
          url: "http://169.254.169.254/latest/meta-data"
        })
      ).rejects.toThrow();
      await store.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Windows and macOS lifecycle & security guardrails in scripts", () => {
    const bootRunner = readRepoFile("scripts/windows/boot-runner.ps1");
    expect(bootRunner).toContain("Test-AnyOtherRoleRunning");
    expect(bootRunner).toContain("$proc.Dispose()");
    expect(bootRunner).toMatch(/finally\s*\{[\s\S]*Stop-ManagedChild\s+\$child/);

    const setupBoot = readRepoFile("scripts/windows/setup-boot-mode.ps1");
    expect(setupBoot).toContain("Test-SystemBootTaskExists");

    const installPs1 = readRepoFile("scripts/windows/install.ps1");
    expect(installPs1).toContain("$preserveSystemWatchdog");
    expect(installPs1).toContain('($Mode -in @("Both", "Supervisor"))');

    const autologon = readRepoFile("scripts/windows/autologon.ps1");
    expect(autologon).toContain("Invoke-DisarmAutoLogonState");
    expect(autologon).toContain("rolled back armed auto-logon state");

    const watchdog = readRepoFile("scripts/windows/watchdog.ps1");
    expect(watchdog).toContain("updater.lock");
    expect(watchdog).toContain("[int]::TryParse");

    const macInstall = readRepoFile("scripts/macos/install.sh");
    expect(macInstall).toContain("<key>AbandonProcessGroup</key>");
    expect(macInstall.indexOf("install-role.txt")).toBeLessThan(
      macInstall.lastIndexOf("com.nomsod.mcp.supervisor")
    );

    const macMenuBar = readRepoFile("scripts/macos/NomsodMcpMenuBar.swift");
    expect(macMenuBar).not.toContain("/usr/bin/curl");
    expect(macMenuBar).toContain("URLSession.shared.data(for: request)");
    expect(macMenuBar).toContain("Task.detached");
  });
});

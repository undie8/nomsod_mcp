import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/agent/browser-manager.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { isBlockedUpstreamEnvVar, resolveEnvPlaceholders } from "../src/shared/upstream-mcp-types.js";
import { EnrollmentService } from "../src/supervisor/enrollment.js";
import { callHttpUpstreamMcp } from "../src/supervisor/upstream-mcp-store.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Round 5 hardening regressions", () => {
  it("Slice 1: blocks NOMSOD_* and sensitive cloud env vars in resolveEnvPlaceholders", () => {
    expect(isBlockedUpstreamEnvVar("NOMSOD_OWNER_KEY")).toBe(true);
    expect(isBlockedUpstreamEnvVar("nomsod_cluster_key")).toBe(true);
    expect(isBlockedUpstreamEnvVar("AWS_SECRET_ACCESS_KEY")).toBe(true);
    expect(isBlockedUpstreamEnvVar("CLOUDFLARE_API_TOKEN")).toBe(true);
    expect(isBlockedUpstreamEnvVar("CUSTOM_UPSTREAM_API_KEY")).toBe(false);

    const res = resolveEnvPlaceholders(
      {
        Authorization: "Bearer ${NOMSOD_OWNER_KEY}",
        XCustom: "${CUSTOM_UPSTREAM_API_KEY}"
      },
      {
        NOMSOD_OWNER_KEY: "super-secret-owner-key",
        CUSTOM_UPSTREAM_API_KEY: "allowed-value"
      }
    );
    expect(res.blockedVars).toEqual(["NOMSOD_OWNER_KEY"]);
    expect(res.resolved.XCustom).toBe("allowed-value");
  });

  it("Slice 1: blocks SSRF metadata, Tailscale CGNAT, and internal Nomsod loopback ports in HTTP upstream MCP", async () => {
    const baseRecord = {
      version: 1 as const,
      id: "ssrf-test",
      name: "SSRF Test",
      description: "Test SSRF protection",
      transport: "http" as const,
      enabled: true,
      tags: [],
      originNode: "Undie",
      createdAtMs: Date.now(),
      updatedAtMs: Date.now()
    };

    const blockedUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://100.64.0.1:3219/mcp",
      "http://127.0.0.1:3219/mcp",
      "http://localhost:3221/control/status"
    ];

    for (const url of blockedUrls) {
      await expect(
        callHttpUpstreamMcp({ ...baseRecord, url }, "list_tools")
      ).rejects.toThrow(/blocked|private|metadata|internal/i);
    }
  });

  it("Slice 2: EnrollmentService enforces shorter TTL defaults and persists single-use invite redemptions across restart", async () => {
    const dir = await makeTempDir("nomsod-r5-enroll-");
    const prevCluster = process.env.NOMSOD_CLUSTER_KEY;
    const prevPairing = process.env.NOMSOD_PAIRING_TOKEN;
    process.env.NOMSOD_CLUSTER_KEY = "cluster-secret-key-for-round5";
    process.env.NOMSOD_PAIRING_TOKEN = "test-pairing-round5";

    try {
      const makeService = () =>
        new EnrollmentService(
          dir,
          "https://mcp.nomsod.net",
          "test-pairing-round5",
          "test-owner-round5",
          "nomsod-main-v1",
          34100,
          34104
        );

      const svc1 = makeService();
      const defaultInvite = svc1.createInvite("windows");
      expect(defaultInvite.expiresIn).toBe(300);

      const cappedInvite = svc1.createInvite("windows", 99_999);
      expect(cappedInvite.expiresIn).toBe(1800);

      const bundle = await svc1.bootstrap(defaultInvite.token, "windows");
      expect(bundle).toBeDefined();

      // Simulate process restart with a fresh EnrollmentService reading data/redeemed-invites.json
      const svc2 = makeService();
      const replayed = await svc2.bootstrap(defaultInvite.token, "windows");
      expect(replayed).toBeUndefined();
    } finally {
      if (prevCluster === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
      else process.env.NOMSOD_CLUSTER_KEY = prevCluster;
      if (prevPairing === undefined) delete process.env.NOMSOD_PAIRING_TOKEN;
      else process.env.NOMSOD_PAIRING_TOKEN = prevPairing;
    }
  });

  it("Slice 2: OAuthStore enforces dynamic client LRU cap (256) and revokes rotated nmr2 refresh tokens persistently", async () => {
    const dir = await makeTempDir("nomsod-r5-oauth-");

    // 1) Dynamic client registration LRU cap at 256 (local stateful store)
    const localPath = path.join(dir, "oauth-local.json");
    const localStore = new OAuthStore(localPath, "");
    for (let i = 0; i < 260; i++) {
      await localStore.registerClient({
        clientName: `client-${i}`,
        redirectUris: [`https://example.com/cb/${i}`],
        clientSecret: `secret-${i}`
      });
    }
    const raw = JSON.parse(await fs.readFile(localPath, "utf8")) as {
      clients: Record<string, unknown>;
    };
    expect(Object.keys(raw.clients).length).toBeLessThanOrEqual(256);

    // 2) Rotating an nmr2 refresh token persists revocation across restart
    const clusterPath = path.join(dir, "oauth-cluster.json");
    const store1 = new OAuthStore(clusterPath, "cluster-key-round5-oauth-test");
    const client = await store1.registerClient({
      clientName: "refresh-test",
      redirectUris: ["https://example.com/cb/refresh"]
    });
    const tokens = await store1.issueTokens(
      client.clientId,
      "mcp:tools",
      "https://mcp.nomsod.net/mcp"
    );
    expect(tokens.refreshToken.startsWith("nmr2.")).toBe(true);

    const rotated = await store1.rotateRefreshToken(
      tokens.refreshToken,
      client.clientId,
      "https://mcp.nomsod.net/mcp"
    );
    expect(rotated?.refreshToken).toBeTruthy();
    expect(rotated?.refreshToken).not.toBe(tokens.refreshToken);

    // Reload fresh store from disk and attempt to replay the rotated old nmr2 refresh token
    const store2 = new OAuthStore(clusterPath, "cluster-key-round5-oauth-test");
    const replayed = await store2.rotateRefreshToken(
      tokens.refreshToken,
      client.clientId,
      "https://mcp.nomsod.net/mcp"
    );
    expect(replayed).toBeUndefined();
  }, 20_000);

  it("Slice 4: BrowserManager.close() rejects pending CDP requests immediately instead of hanging", async () => {
    const manager = new BrowserManager();
    const pending = (manager as unknown as {
      pendingRequests: Map<
        number,
        {
          resolve: (value: unknown) => void;
          reject: (error: Error) => void;
          timer: NodeJS.Timeout;
        }
      >;
    }).pendingRequests;

    let rejectedMsg = "";
    const p = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 60_000);
      pending.set(999, { resolve, reject, timer });
    }).catch(err => {
      rejectedMsg = err instanceof Error ? err.message : String(err);
    });

    await manager.close();
    await p;
    expect(rejectedMsg).toMatch(/closed/i);
    expect(pending.size).toBe(0);
  });

  it("Slices 3–6: static safety invariants for runtime, tray/menubar, deploy, and install/uninstall scripts", async () => {
    const read = (rel: string) => fs.readFile(path.resolve(rel), "utf8");

    const [
      upstreamClient,
      distribution,
      memoryStore,
      runtimeManager,
      winControl,
      macControl,
      deployLocal,
      winUninstall,
      macUninstall,
      macInstall
    ] = await Promise.all([
      read("src/agent/upstream-mcp-client.ts"),
      read("src/supervisor/distribution.ts"),
      Promise.all([
        read("src/supervisor/memory-store.ts"),
        read("src/supervisor/memory-store-disk.ts"),
        read("src/supervisor/memory-store-peer-sync.ts")
      ]).then(parts => parts.join("\n")),
      read("src/supervisor/runtime-manager.ts"),
      read("scripts/windows/NomsodMcpControl.cs"),
      read("scripts/macos/NomsodMcpMenuBar.swift"),
      read("scripts/deploy-local.ps1"),
      read("scripts/windows/uninstall.ps1"),
      read("scripts/macos/uninstall.sh"),
      read("scripts/macos/install.sh")
    ]);

    expect(upstreamClient).toMatch(/windowsVerbatimArguments:\s*true/);
    expect(upstreamClient).toMatch(/buildWinBatchCommandLine/);
    expect(distribution).toMatch(/lstat\(file\)/);
    expect(distribution).toMatch(/realpath\(file\)/);
    expect(memoryStore).toMatch(/x-nomsod-res-sig/);
    expect(memoryStore).toMatch(/err\?\.code === "ENOENT"/);
    expect(runtimeManager).toMatch(/if \(this\.reloadPromise\)/);
    expect(winControl).toMatch(/gatewayPort \+ 2/);
    expect(winControl).toMatch(/UnescapeJsonString/);
    expect(macControl).toMatch(/gatewayPort \+ 2/);
    expect(deployLocal).toMatch(/NOMSOD_CONTROL_PORT/);
    expect(deployLocal).toMatch(/'-ExecutionPolicy',\s*'Bypass'/);
    expect(winUninstall).toMatch(/NomsodMCP-Watchdog/);
    expect(winUninstall).toMatch(/NomsodMCP-Cloudflared/);
    expect(macUninstall).toMatch(/com\.nomsod\.mcp\.cloudflared/);
    expect(macInstall).toMatch(/dry-run\.plist/);
  });
});

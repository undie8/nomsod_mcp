import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { WebSocket } from "ws";
import { AgentHub } from "../src/gateway/agent-hub.js";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { EnrollmentService } from "../src/supervisor/enrollment.js";
import { ClusterSshMeshStore } from "../src/supervisor/ssh-mesh-store.js";
import {
  assertSafeHttpUpstreamUrl,
  resolveUpstreamFileBase64Fields
} from "../src/supervisor/upstream-mcp-store.js";
import { buildWinBatchCommandLine } from "../src/agent/upstream-mcp-client.js";

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | string[]> = {};
  body = "";

  writeHead(statusCode: number, headers: Record<string, string | string[]> = {}) {
    this.statusCode = statusCode;
    Object.assign(this.headers, headers);
    return this;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit("finish");
    return this;
  }
}

function createMockReq(options: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = Readable.from(options.body ? [Buffer.from(options.body)] : []);
  const req = stream as any;
  req.method = options.method || "GET";
  req.url = options.url;
  req.headers = { ...(options.headers || {}) };
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

function extractCsrfCookie(headers: Record<string, string | string[]>): string {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const item of list) {
    const pair = String(item).split(";")[0]?.trim();
    if (pair && pair.startsWith("nomsod_csrf=")) return pair;
  }
  return "";
}

describe("Round 6 hardening regressions", () => {
  it("Slice 1: enforces browser-bound CSRF cookie, parameter binding, same-origin POST, and /oauth/register rate limit", async () => {
    const publicBase = "https://mcp.nomsod.net";
    const ownerKey = "r6-owner-secret";
    const service = new OAuthService(publicBase, ownerKey, new OAuthStore(undefined, "r6-cluster-key"));
    await service.initialize();
    const creds = service.getOAuthClientCredentials();
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/r6-app";

    const challenge = "a".repeat(43);
    const tamperedChallenge = "b".repeat(43);

    const getReq = createMockReq({
      method: "GET",
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=st-r6&scope=mcp&code_challenge=${challenge}&code_challenge_method=S256`
    });
    const getRes = new MockResponse();
    await service.handle(getReq, getRes as any, new URL(getReq.url!, publicBase));
    expect(getRes.statusCode).toBe(200);
    const csrfToken = getRes.body.match(/name="csrf_token" value="([^"]+)"/)![1];
    const cookie = extractCsrfCookie(getRes.headers);
    expect(cookie).toContain("nomsod_csrf=");

    // 1. Cross-origin POST rejected with 403
    const crossOriginReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example.com",
        cookie
      },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-r6",
        scope: "mcp",
        code_challenge: challenge,
        code_challenge_method: "S256"
      }).toString()
    });
    const crossOriginRes = new MockResponse();
    await service.handle(crossOriginReq, crossOriginRes as any, new URL(crossOriginReq.url!, publicBase));
    expect(crossOriginRes.statusCode).toBe(403);

    // 2. Tampered code_challenge rejected with 403 (binding_mismatch)
    const tamperedReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie
      },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-r6",
        scope: "mcp",
        code_challenge: tamperedChallenge,
        code_challenge_method: "S256"
      }).toString()
    });
    const tamperedRes = new MockResponse();
    await service.handle(tamperedReq, tamperedRes as any, new URL(tamperedReq.url!, publicBase));
    expect(tamperedRes.statusCode).toBe(403);

    // 2b. Cross-site Sec-Fetch-Site header rejected with 403
    const crossSiteReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": "cross-site",
        cookie
      },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-r6",
        scope: "mcp",
        code_challenge: challenge,
        code_challenge_method: "S256"
      }).toString()
    });
    const crossSiteRes = new MockResponse();
    await service.handle(crossSiteReq, crossSiteRes as any, new URL(crossSiteReq.url!, publicBase));
    expect(crossSiteRes.statusCode).toBe(403);

    // 2c. Mismatched browser CSRF cookie rejected with 403 (cookie_mismatch)
    const getReq2 = createMockReq({
      method: "GET",
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=st-r6&scope=mcp&code_challenge=${challenge}&code_challenge_method=S256`
    });
    const getRes2 = new MockResponse();
    await service.handle(getReq2, getRes2 as any, new URL(getReq2.url!, publicBase));
    const csrfToken2 = getRes2.body.match(/name="csrf_token" value="([^"]+)"/)![1];
    const wrongCookieReq = createMockReq({
      method: "POST",
      url: "/oauth/authorize",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: "nomsod_csrf=wrong-browser-bind"
      },
      body: new URLSearchParams({
        csrf_token: csrfToken2,
        owner_key: ownerKey,
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        state: "st-r6",
        scope: "mcp",
        code_challenge: challenge,
        code_challenge_method: "S256"
      }).toString()
    });
    const wrongCookieRes = new MockResponse();
    await service.handle(wrongCookieReq, wrongCookieRes as any, new URL(wrongCookieReq.url!, publicBase));
    expect(wrongCookieRes.statusCode).toBe(403);

    // 3. POST /oauth/register rate-limits after 20 requests from the same IP
    let got429 = false;
    for (let i = 0; i < 22; i++) {
      const regReq = createMockReq({
        method: "POST",
        url: "/oauth/register",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.200"
        },
        body: JSON.stringify({
          client_name: `r6-client-${i}`,
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"]
        })
      });
      const regRes = new MockResponse();
      await service.handle(regReq, regRes as any, new URL(regReq.url!, publicBase));
      if (regRes.statusCode === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);
  });

  it("Slice 1: AgentHub rejects oversized pre-auth WebSocket frames with close code 1009", async () => {
    const registry = {
      verify: async () => false,
      pair: async () => "good",
      seen: async () => undefined
    } as any;
    const hub = new AgentHub(registry, "r6-pairing-token", "r6-cluster");
    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => {
      hub.handleUpgrade(req, socket, head);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const closeCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`);
        ws.on("open", () => {
          ws.send("x".repeat(70 * 1024));
        });
        ws.on("close", code => resolve(code));
        ws.on("error", reject);
      });
      expect(closeCode).toBe(1009);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("Slice 2: blocks SSH mesh self-unrevoke, IPv4-mapped IPv6/ULA SSRF, and Nomsod data/ file reads", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r6-s2-"));
    try {
      const meshStore = new ClusterSshMeshStore({
        rootDir: tmpDir,
        nodeName: "node-a",
        clusterId: "nomsod-r6-test",
        clusterKey: "r6-mesh-cluster-key",
        resolvePeers: async () => []
      });
      await meshStore.initialize();
      const record = {
        deviceId: "dev-revoked-1",
        displayName: "Revoked Box",
        platform: "win32" as const,
        sshUser: "tester",
        sshPort: 22,
        addresses: ["10.0.0.5"],
        clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx0testkey12345678901234567890123456789012 dev@box",
        hostPublicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx0hostkey12345678901234567890123456789012"],
        updatedAtMs: Date.now()
      };
      await meshStore.upsertNode(record);
      await meshStore.revokeNode("dev-revoked-1");

      await expect(meshStore.upsertNode(record)).rejects.toThrow(/revoked/i);
      const allowed = await meshStore.upsertNode(record, { allowUnrevoke: true });
      expect(allowed.node.revoked).toBeFalsy();

      // SSRF checks
      expect(() => assertSafeHttpUpstreamUrl("http://[::ffff:127.0.0.1]:3221/mcp")).toThrow(/loopback/i);
      expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.2:34106/metrics")).toThrow(/loopback/i);
      expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.1:3220/mcp")).toThrow(/loopback/i);
      expect(() => assertSafeHttpUpstreamUrl("http://[fd00::1]:8080/mcp")).toThrow(/blocked/i);
      expect(() => assertSafeHttpUpstreamUrl("http://0.1.2.3/mcp")).toThrow(/blocked/i);
      expect(() => assertSafeHttpUpstreamUrl("http://127.0.0.1:54321/mcp")).not.toThrow();

      // Local upstream file isolation: block data/ files
      await expect(
        resolveUpstreamFileBase64Fields({
          baseArgs: {},
          fields: [{ field: "payload", path: path.join(process.cwd(), "data", "redeemed-invites.json") }]
        })
      ).rejects.toThrow(/sensitive|not allowed|blocked/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Slice 3: EnrollmentService serializes concurrent bootstrap() calls so an invite can only be redeemed once", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r6-s3-"));
    const prevKey = process.env.NOMSOD_CLUSTER_KEY;
    process.env.NOMSOD_CLUSTER_KEY = "r6-enrollment-cluster-key";
    try {
      const svc = new EnrollmentService(
        tmpDir,
        "https://mcp.nomsod.net",
        "r6-pairing",
        "r6-owner",
        "nomsod-r6",
        34100,
        34104
      );
      const invite = svc.createInvite("windows", 300);
      const results = await Promise.all([
        svc.bootstrap(invite.token, "windows"),
        svc.bootstrap(invite.token, "windows"),
        svc.bootstrap(invite.token, "windows")
      ]);
      const accepted = results.filter(Boolean);
      expect(accepted).toHaveLength(1);
    } finally {
      if (prevKey === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
      else process.env.NOMSOD_CLUSTER_KEY = prevKey;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Slice 4: buildWinBatchCommandLine rejects %, !, and trailing backslash for .cmd/.bat shims", () => {
    expect(() => buildWinBatchCommandLine("npx.cmd", ["%TEMP%"])).toThrow(/%/);
    expect(() => buildWinBatchCommandLine("npx.cmd", ["!VAR!"])).toThrow(/!/);
    expect(() => buildWinBatchCommandLine("npx.cmd", ["C:\\dir\\"])).toThrow(/trailing backslash/i);
    expect(buildWinBatchCommandLine("npx.cmd", ["-y", "@scope/pkg name"])).toBe('"npx.cmd -y "@scope/pkg name""');
  });

  it("Slices 5 & 6: Windows and macOS scripts include Round 6 hardening fixes", async () => {
    const root = process.cwd();
    const updatePs1 = await fs.readFile(path.join(root, "scripts", "windows", "update.ps1"), "utf8");
    expect(updatePs1).toContain("robocopy.exe");
    expect(updatePs1).toContain("$LASTEXITCODE -ge 8");
    expect(updatePs1).toContain("$global:LASTEXITCODE = 0");

    const winBootstrap = await fs.readFile(path.join(root, "scripts", "bootstrap", "windows.ps1"), "utf8");
    expect(winBootstrap).toContain("BootstrapPayloadFile");
    expect(winBootstrap).toContain("icacls.exe");
    expect(winBootstrap).toContain("robocopy.exe");
    expect(winBootstrap).toContain("$global:LASTEXITCODE = 0");

    const browserMgrSrc = await fs.readFile(path.join(root, "src", "agent", "browser-manager.ts"), "utf8");
    expect(browserMgrSrc).toContain("private async ensureBrowser(): Promise<void> {\n    if (!this.closePromise && this.hasReadyPageSession()) {");

    const uninstallPs1 = await fs.readFile(path.join(root, "scripts", "windows", "uninstall.ps1"), "utf8");
    expect(uninstallPs1).toContain("NomsodMCP-BootCloudflared");

    const winControl = await fs.readFile(path.join(root, "scripts", "windows", "NomsodMcpControl.cs"), "utf8");
    expect(winControl).toContain("gatewayPort + 2");

    const deployLocal = await fs.readFile(path.join(root, "scripts", "deploy-local.ps1"), "utf8");
    expect(deployLocal).toContain(".Replace(\"'\", \"''\")");

    const macBootstrap = await fs.readFile(path.join(root, "scripts", "bootstrap", "macos.sh"), "utf8");
    expect(macBootstrap).toContain("GOOGLE_AUTH_CLIENT_ID=");
    expect(macBootstrap).toContain("umask 077");
    expect(macBootstrap).toContain("mktemp");

    const macInstall = await fs.readFile(path.join(root, "scripts", "macos", "install.sh"), "utf8");
    expect(macInstall).toContain("umask 077");
    expect(macInstall).toContain("mktemp");

    const macMenuBar = await fs.readFile(path.join(root, "scripts", "macos", "NomsodMcpMenuBar.swift"), "utf8");
    expect(macMenuBar).toContain("p.standardOutput = FileHandle.nullDevice");
    expect(macMenuBar).toContain("String(gatewayPort + 2)");

    const macCf = await fs.readFile(path.join(root, "scripts", "macos", "install-cloudflared-background.sh"), "utf8");
    expect(macCf).toContain("launchctl print");
    expect(macCf).toContain("ATTEMPT=1");

    const macWatchdog = await fs.readFile(path.join(root, "scripts", "macos", "watchdog.sh"), "utf8");
    expect(macWatchdog).toContain('launchctl print "$DOMAIN/com.nomsod.mcp.agent"');
  });
});

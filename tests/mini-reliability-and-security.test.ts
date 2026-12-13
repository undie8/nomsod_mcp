import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { TenantHub, MiniHubError } from "../src/mini/tenant-hub.js";
import { TenantRegistry } from "../src/mini/tenant-registry.js";
import { isAllowedMiniAgentMethod } from "../src/mini/mini-policy.js";
import { redactMiniSecrets } from "../src/mini/audit-log.js";
import { MiniServer } from "../src/mini/server.js";
import { JwksCache } from "../src/mini/jwt-jwks.js";
import { type MiniActorId } from "../src/shared/mini-types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeWs extends EventEmitter {
  readyState = 1; // OPEN
  bufferedAmount = 0;
  sent: string[] = [];
  closedWith: Array<{ code?: number; reason?: string }> = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith.push({ code, reason });
  }

  terminate(): void {
    this.readyState = 3;
  }
}

function rawHttp(opts: {
  port: number;
  hostHeader: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: {
          host: opts.hostHeader,
          ...(opts.body ? { "content-length": String(Buffer.byteLength(opts.body)) } : {}),
          ...(opts.headers ?? {})
        }
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Nomsod Mini reliability & security hardening", () => {
  it("aborts in-flight device RPCs on disconnect, socket replacement, timeout, and closeAll", async () => {
    const clusterId = "mini_000000000001";
    const innerDeviceId = "dev-1";
    const wireId = `${clusterId}:${innerDeviceId}`;
    const hub = new TenantHub();
    const ws1 = new FakeWs();
    const reg1 = hub.registerDeviceSocket({
      clusterId,
      innerDeviceId,
      socket: ws1,
      agentVersion: "0.4.148",
      protocolVersion: 1
    });
    expect(reg1.ok).toBe(true);

    // 1. Round-trip succeeds
    const pOk = hub.invokeDevice({
      clusterId,
      innerDeviceId,
      method: "ping",
      params: {},
      timeoutMs: 2000
    });
    expect(ws1.sent.length).toBe(1);
    const frame1 = JSON.parse(ws1.sent[0]!) as { requestId: string; method: string };
    expect(frame1.method).toBe("ping");
    hub.handleDeviceMessage(
      clusterId,
      innerDeviceId,
      JSON.stringify({ type: "response", requestId: frame1.requestId, result: { pong: true } })
    );
    await expect(pOk).resolves.toEqual({ pong: true });

    // 2. Disconnect aborts in-flight RPC
    const pDisc = hub.invokeDevice({
      clusterId,
      innerDeviceId,
      method: "shell.exec",
      params: {},
      timeoutMs: 5000
    });
    hub.unregisterDeviceSocket(wireId, ws1);
    await expect(pDisc).rejects.toBeInstanceOf(MiniHubError);

    // 3. Socket replacement aborts in-flight RPCs on previous socket
    const ws2 = new FakeWs();
    hub.registerDeviceSocket({
      clusterId,
      innerDeviceId,
      socket: ws2,
      agentVersion: "0.4.148",
      protocolVersion: 1
    });
    const pRepl = hub.invokeDevice({
      clusterId,
      innerDeviceId,
      method: "shell.exec",
      params: {},
      timeoutMs: 5000
    });
    const ws3 = new FakeWs();
    hub.registerDeviceSocket({
      clusterId,
      innerDeviceId,
      socket: ws3,
      agentVersion: "0.4.148",
      protocolVersion: 1
    });
    await expect(pRepl).rejects.toBeInstanceOf(MiniHubError);

    // 4. Timeout returns MiniHubError with code rpc_timeout
    const pTimeout = hub.invokeDevice({
      clusterId,
      innerDeviceId,
      method: "shell.exec",
      params: {},
      timeoutMs: 1000
    });
    await expect(pTimeout).rejects.toMatchObject({ code: "rpc_timeout" });

    // 5. closeAll aborts in-flight RPCs
    const pClose = hub.invokeDevice({
      clusterId,
      innerDeviceId,
      method: "shell.exec",
      params: {},
      timeoutMs: 5000
    });
    hub.closeAll("shutdown");
    await expect(pClose).rejects.toBeInstanceOf(MiniHubError);
  });

  it("recovers stale PID-1 and 0-byte registry.lock files on open", async () => {
    const dir = await makeTempDir("mini-lock-test-");
    const lockPath = path.join(dir, "registry.lock");

    // Case A: stale PID-1 lock from a previous container boot
    await fsp.writeFile(
      lockPath,
      JSON.stringify({ pid: 1, host: "old-container", bootId: "dead-boot-id", startedAtMs: Date.now() - 10_000 }),
      "utf8"
    );
    const reg1 = await TenantRegistry.open({ dataDir: dir });
    await reg1.close();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Case B: 0-byte abandoned lock older than 5 seconds
    await fsp.writeFile(lockPath, "", "utf8");
    const past = new Date(Date.now() - 15_000);
    await fsp.utimes(lockPath, past, past);
    const reg2 = await TenantRegistry.open({ dataDir: dir });
    await reg2.close();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("enforces explicit mini op allowlist and expanded denylist", () => {
    expect(isAllowedMiniAgentMethod("ping")).toBe(true);
    expect(isAllowedMiniAgentMethod("fs.read_file")).toBe(true);
    expect(isAllowedMiniAgentMethod("shell.exec")).toBe(true);
    expect(isAllowedMiniAgentMethod("desktop.screenshot")).toBe(true);
    expect(isAllowedMiniAgentMethod("browser.navigate")).toBe(true);

    // Explicitly denied / unknown namespaces
    expect(isAllowedMiniAgentMethod("ssh_target.exec_rpc")).toBe(false);
    expect(isAllowedMiniAgentMethod("upstream_mcp.call_tool")).toBe(false);
    expect(isAllowedMiniAgentMethod("admin.delete_cluster")).toBe(false);
    expect(isAllowedMiniAgentMethod("cluster.sync_keys")).toBe(false);
    expect(isAllowedMiniAgentMethod("relay.send")).toBe(false);
    expect(isAllowedMiniAgentMethod("")).toBe(false);
  });

  it("redacts nmdc/nmcs tokens and JWTs in audit logs", () => {
    const sample =
      "code=nmdc_abcdef1234567890 cookie=nmcs_9876543210fedcba jwt=eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_part_here";
    const redacted = redactMiniSecrets(sample);
    expect(redacted).not.toContain("nmdc_abcdef1234567890");
    expect(redacted).not.toContain("nmcs_9876543210fedcba");
    expect(redacted).not.toContain("eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9");
  });

  it("supports POST /agent/self-revoke, serves favicon.png, and rate-limits POST /oauth/register", async () => {
    const dataDir = await makeTempDir("mini-srv-hardening-");
    const server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: "https://mini.example.test",
      adminMiniPublicUrl: "https://admin.example.test",
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: JwksCache.fromStaticKeys([]),
      cfTeamDomain: "team.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: JwksCache.fromStaticKeys([]),
      adminEmails: ["admin@example.com"],
      adminSessionSecret: "a".repeat(64),
      minAgentVersion: "0.4.147",
      pingIntervalMs: 0,
      env: { NODE_ENV: "test" }
    });

    const { user, cluster } = await server.context.registry.inviteUser({
      email: "bob@example.com",
      displayName: "Bob",
      initialSlug: "lab",
      actorId: "admin:test@example.com"
    });
    await server.context.registry.completeVerifiedGoogleLogin({
      email: "bob@example.com",
      googleSub: "sub-bob-1",
      emailVerified: true
    });
    const issued = await server.context.registry.createEnrollToken({
      userId: user.userId,
      clusterId: cluster.clusterId,
      actorId: user.userId as MiniActorId
    });
    const redeemed = await server.context.registry.redeemEnrollToken({
      plaintextToken: issued.plaintextToken,
      innerDeviceId: "bob-pc-1",
      displayName: "Bob PC",
      platform: "win32"
    });

    const { port } = await server.start();
    try {
      // 1. Invalid token -> 401
      const rUnauth = await rawHttp({
        port,
        hostHeader: "mini.example.test",
        method: "POST",
        path: "/agent/self-revoke",
        headers: { authorization: "Bearer nmd_invalid_token_xyz" }
      });
      expect(rUnauth.status).toBe(401);

      // 2. Valid device token -> 200 revoked
      const rRevoke = await rawHttp({
        port,
        hostHeader: "mini.example.test",
        method: "POST",
        path: "/agent/self-revoke",
        headers: { authorization: `Bearer ${redeemed.deviceToken}` }
      });
      expect(rRevoke.status).toBe(200);
      expect(JSON.parse(rRevoke.body)).toMatchObject({ ok: true, revoked: true, innerDeviceId: "bob-pc-1" });

      // 3. Reusing revoked token -> idempotent 200 alreadyRevoked
      const rRevokeAgain = await rawHttp({
        port,
        hostHeader: "mini.example.test",
        method: "POST",
        path: "/agent/self-revoke",
        headers: { authorization: `Bearer ${redeemed.deviceToken}` }
      });
      expect(rRevokeAgain.status).toBe(200);
      expect(JSON.parse(rRevokeAgain.body)).toMatchObject({ ok: true, alreadyRevoked: true, innerDeviceId: "bob-pc-1" });

      // 4. Favicon returns 200 image/png
      const rFav = await rawHttp({
        port,
        hostHeader: "mini.example.test",
        method: "GET",
        path: "/favicon.png"
      });
      expect(rFav.status).toBe(200);
      expect(String(rFav.headers["content-type"] ?? "")).toContain("image/png");

      // 5. DCR rate limiter caps at 15/min
      let saw429 = false;
      for (let i = 0; i < 18; i++) {
        const rReg = await rawHttp({
          port,
          hostHeader: "mini.example.test",
          method: "POST",
          path: "/oauth/register",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: `Client ${i}`,
            redirect_uris: ["https://claude.ai/api/mcp/auth_callback"]
          })
        });
        if (rReg.status === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
    } finally {
      await server.close();
    }
  });
});

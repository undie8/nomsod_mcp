import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureFileBackup,
  listFileBackups,
  restoreFileBackup
} from "../src/agent/file-backup.js";
import { isEphemeralSupportMode, resolveAgentTempDir } from "../src/agent/temp-dir.js";
import { dispatchSecureDesktopBridge } from "../src/agent/windows-secure-desktop.js";
import { AgentHub } from "../src/gateway/agent-hub.js";
import {
  getToolAnnotations,
  makeSecuredToolConfig,
  type ToolRegistrationContext
} from "../src/gateway/tool-security.js";
import { registerSupportTools } from "../src/gateway/tools/support.js";
import type { SshMeshNodeRecord } from "../src/shared/ssh-mesh-types.js";
import { serveDistribution } from "../src/supervisor/distribution.js";
import {
  SupportRateLimiter,
  SupportSessionStore,
  extractClientIp
} from "../src/supervisor/support-sessions.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function until(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("condition timed out");
}

function connectWs(url: string) {
  const ws = new WebSocket(url);
  const messages: any[] = [];
  ws.on("message", raw => {
    try {
      messages.push(JSON.parse(raw.toString()));
    } catch {
      messages.push(raw.toString());
    }
  });
  cleanups.push(() => {
    try {
      ws.terminate();
    } catch {}
  });
  return { ws, messages };
}

async function listenHttp(server: http.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  cleanups.push(
    () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  return `http://127.0.0.1:${addr.port}`;
}

async function startSupportHub(store: SupportSessionStore) {
  const registry = {
    verify: vi.fn(async (_id: string, token: string) => token === "cluster-device-token"),
    pair: vi.fn(async () => "cluster-device-token"),
    seen: vi.fn(async () => undefined)
  };
  const hub = new AgentHub(registry as any, "", "cluster-support-test", 10_000, {
    supportSessions: store
  });
  const server = http.createServer();
  server.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    hub.close();
    await new Promise<void>(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return {
    hub,
    registry,
    url: `ws://127.0.0.1:${port}/agent`
  };
}

describe("1. SupportSessionStore persistence, indefinite TTL, & revocation", () => {
  it("persists only SHA-256 hashes, defaults to persistent indefinite TTL, and authenticates after reload", async () => {
    const rootDir = await makeTempDir("nomsod-support-store-");
    const store1 = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store1.initialize();

    const { session, redeemToken } = await store1.createSession({ label: "Customer PC" });
    expect(session.persistent).toBe(true);
    expect(session.expiresAtMs).toBeNull();
    expect(session.status).toBe("pending");
    expect(session.deviceId).toMatch(/^support_[a-f0-9]{8,32}$/);
    expect(session.redeemTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(session.supportTokenHash).toBeNull();

    const jsonPath = path.join(rootDir, "data", "support-sessions.json");
    const rawPending = await readFile(jsonPath, "utf8");
    expect(rawPending).not.toContain(redeemToken);
    expect(rawPending).toContain(session.redeemTokenHash!);

    const redeemed = await store1.redeemSession(redeemToken);
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) throw new Error("expected redeem to succeed");
    expect(redeemed.supportToken).toMatch(/^gst_[a-f0-9]{64}$/);
    expect(redeemed.session.status).toBe("active");
    expect(redeemed.session.redeemTokenHash).toBeNull();
    expect(redeemed.session.supportTokenHash).toMatch(/^[a-f0-9]{64}$/);

    const rawActive = await readFile(jsonPath, "utf8");
    expect(rawActive).not.toContain(redeemToken);
    expect(rawActive).not.toContain(redeemed.supportToken);
    expect(rawActive).toContain(redeemed.session.supportTokenHash!);

    // Simulate Supervisor restart with a fresh SupportSessionStore instance
    const store2 = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store2.initialize();

    const verified = store2.verifySupportToken(redeemed.supportToken);
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error("expected verifySupportToken to succeed after reload");
    expect(verified.session.sessionId).toBe(session.sessionId);
    expect(verified.session.deviceId).toBe(session.deviceId);
    expect(verified.session.persistent).toBe(true);
    expect(verified.session.expiresAtMs).toBeNull();
  });

  it("enforces single-use redeemSession while findPendingByRedeemToken does not burn the token", async () => {
    const rootDir = await makeTempDir("nomsod-support-redeem-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();

    const { session, redeemToken } = await store.createSession({ label: "Prefetch Test" });

    // Multiple GET/HEAD prefetch lookups must not burn the token
    const peek1 = store.findPendingByRedeemToken(redeemToken);
    const peek2 = store.findPendingByRedeemToken(redeemToken);
    expect(peek1?.sessionId).toBe(session.sessionId);
    expect(peek2?.sessionId).toBe(session.sessionId);

    // First redeem succeeds and returns gst_... supportToken
    const first = await store.redeemSession(redeemToken);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected first redeem to succeed");
    expect(first.supportToken.startsWith("gst_")).toBe(true);

    // Pending lookup now returns undefined
    expect(store.findPendingByRedeemToken(redeemToken)).toBeUndefined();

    // Second redeem of the same redeemToken fails
    const second = await store.redeemSession(redeemToken);
    expect(second.ok).toBe(false);
  });

  it("revokes sessions and enforces revoked-wins in mergePeerRecords even against concurrent/newer active records", async () => {
    const rootA = await makeTempDir("nomsod-support-merge-a-");
    const rootB = await makeTempDir("nomsod-support-merge-b-");
    let clock = 1_700_000_000_000;
    const storeA = new SupportSessionStore({ rootDir: rootA, nodeName: "node-a", now: () => clock });
    const storeB = new SupportSessionStore({ rootDir: rootB, nodeName: "node-b", now: () => clock });
    await storeA.initialize();
    await storeB.initialize();

    const { session, redeemToken } = await storeA.createSession({ label: "Merge Test" });
    const redeemed = await storeA.redeemSession(redeemToken);
    if (!redeemed.ok) throw new Error("expected redeem to succeed");

    // Sync active session to peer B
    await storeB.mergePeerRecords(storeA.exportRecords());
    expect(storeB.verifySupportToken(redeemed.supportToken).ok).toBe(true);

    // Revoke on node A
    clock += 1_000;
    const revoked = await storeA.revokeSession(session.sessionId);
    expect(revoked?.status).toBe("revoked");
    expect(storeA.verifySupportToken(redeemed.supportToken)).toEqual({
      ok: false,
      reason: "revoked"
    });

    // Case 1: Peer B sends a concurrent active record with a NEWER updatedAtMs to node A -> revoked still wins
    const newerActiveRecord = {
      ...storeB.getSession(session.sessionId)!,
      status: "active" as const,
      updatedAtMs: clock + 60_000
    };
    const mergeOnA = await storeA.mergePeerRecords([newerActiveRecord]);
    expect(mergeOnA.changed).toBe(false);
    expect(storeA.getSession(session.sessionId)?.status).toBe("revoked");
    expect(storeA.verifySupportToken(redeemed.supportToken)).toEqual({
      ok: false,
      reason: "revoked"
    });

    // Case 2: Node A sends an OLDER revoked record to node B (which has a newer active record) -> revoked still wins
    const olderRevokedRecord = {
      ...storeA.getSession(session.sessionId)!,
      updatedAtMs: session.createdAtMs,
      revokedAtMs: session.createdAtMs
    };
    const mergeOnB = await storeB.mergePeerRecords([olderRevokedRecord]);
    expect(mergeOnB.changed).toBe(true);
    expect(mergeOnB.newlyRevokedDeviceIds).toContain(session.deviceId);
    expect(storeB.getSession(session.sessionId)?.status).toBe("revoked");
    expect(storeB.verifySupportToken(redeemed.supportToken)).toEqual({
      ok: false,
      reason: "revoked"
    });
  });

  it("enforces per-IP rate limiting cleanly in SupportRateLimiter", () => {
    const limiter = new SupportRateLimiter(3, 10_000);
    const t0 = 1_700_000_000_000;

    expect(limiter.allow("203.0.113.10", t0)).toBe(true);
    expect(limiter.allow("203.0.113.10", t0 + 100)).toBe(true);
    expect(limiter.allow("203.0.113.10", t0 + 200)).toBe(true);
    expect(limiter.allow("203.0.113.10", t0 + 300)).toBe(false);

    // Separate IP has its own independent bucket
    expect(limiter.allow("203.0.113.11", t0 + 300)).toBe(true);

    // After window slides past t0, IP 10 is allowed again
    expect(limiter.allow("203.0.113.10", t0 + 10_001)).toBe(true);
  });
});

describe("2. AgentHub strict one-way isolation & WS protocol", () => {
  const guestHelloDescriptor = (deviceId = "spoofed-cluster-node") => ({
    deviceId,
    displayName: "Attacker Spoofed Name",
    hostname: "guest-host",
    platform: "win32",
    arch: "x64",
    version: "0.4.83",
    capabilities: ["support.guest"]
  });

  it("redeems supportRedeemToken, overwrites spoofed deviceId, sets isSupportGuest, and never touches DeviceRegistry", async () => {
    const rootDir = await makeTempDir("nomsod-support-hub-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { session, redeemToken } = await store.createSession({ label: "Remote Laptop" });

    const { hub, registry, url } = await startSupportHub(store);
    const guest = connectWs(url);
    await once(guest.ws, "open");

    guest.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor("spoofed-production-node"),
        supportRedeemToken: redeemToken
      })
    );

    await until(() => guest.messages.some(m => m.type === "ready"));

    const paired = guest.messages.find(m => m.type === "paired");
    expect(paired).toBeDefined();
    expect(paired.deviceId).toBe(session.deviceId);
    expect(paired.deviceId).not.toBe("spoofed-production-node");
    expect(paired.supportToken).toMatch(/^gst_[a-f0-9]{64}$/);
    expect(paired.supportSessionId).toBe(session.sessionId);

    const ready = guest.messages.find(m => m.type === "ready");
    expect(ready.deviceId).toBe(session.deviceId);

    const listed = hub.listDevices();
    expect(listed).toHaveLength(1);
    expect(listed[0].deviceId).toBe(session.deviceId);
    expect(listed[0].isSupportGuest).toBe(true);
    expect(hub.isSupportGuestDevice(session.deviceId)).toBe(true);

    // DeviceRegistry must NEVER be touched for support guests
    expect(registry.verify).not.toHaveBeenCalled();
    expect(registry.pair).not.toHaveBeenCalled();
    expect(registry.seen).not.toHaveBeenCalled();
  });

  it("skips isSupportGuest in broadcastSshMeshState()", async () => {
    const rootDir = await makeTempDir("nomsod-support-mesh-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { redeemToken } = await store.createSession({ label: "Guest Mesh Check" });

    const { hub, url } = await startSupportHub(store);

    // Connect a normal cluster device
    const normal = connectWs(url);
    await once(normal.ws, "open");
    normal.ws.send(
      JSON.stringify({
        type: "hello",
        device: {
          deviceId: "cluster-node-1",
          displayName: "Undie",
          hostname: "undie",
          platform: "win32",
          arch: "x64",
          version: "0.4.83",
          capabilities: []
        },
        deviceToken: "cluster-device-token"
      })
    );
    await until(() => normal.messages.some(m => m.type === "ready"));

    // Connect a support guest
    const guest = connectWs(url);
    await once(guest.ws, "open");
    guest.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor(),
        supportRedeemToken: redeemToken
      })
    );
    await until(() => guest.messages.some(m => m.type === "ready"));

    const meshNodes: SshMeshNodeRecord[] = [
      {
        deviceId: "cluster-node-1",
        displayName: "Undie",
        alias: "nomsod-undie",
        hostname: "undie",
        sshUser: "admin",
        sshPort: 22,
        platform: "win32",
        lanIps: ["192.168.1.10"],
        clientPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey",
        hostPublicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey"],
        sshdListening: true,
        updatedAtMs: Date.now()
      }
    ];
    hub.broadcastSshMeshState(meshNodes);

    await until(() => normal.messages.some(m => m.type === "ssh_mesh_state"));
    // Give any stray frame a brief window to arrive on guest
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(normal.messages.filter(m => m.type === "ssh_mesh_state")).toHaveLength(1);
    expect(guest.messages.filter(m => m.type === "ssh_mesh_state")).toHaveLength(0);
  });

  it("closes guest with 4003 on unsolicited ssh_mesh_publish or bogus frames", async () => {
    const rootDir = await makeTempDir("nomsod-support-4003-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { hub, url } = await startSupportHub(store);

    // 1. Unsolicited ssh_mesh_publish
    const s1 = await store.createSession({ label: "Guest Publish" });
    const g1 = connectWs(url);
    await once(g1.ws, "open");
    g1.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor(),
        supportRedeemToken: s1.redeemToken
      })
    );
    await until(() => g1.messages.some(m => m.type === "ready"));
    const close1 = once(g1.ws, "close");
    g1.ws.send(JSON.stringify({ type: "ssh_mesh_publish", node: { deviceId: s1.session.deviceId } }));
    const [code1] = await close1;
    expect(code1).toBe(4003);

    // 2. Bogus frame
    const s2 = await store.createSession({ label: "Guest Bogus" });
    const g2 = connectWs(url);
    await once(g2.ws, "open");
    g2.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor(),
        supportRedeemToken: s2.redeemToken
      })
    );
    await until(() => g2.messages.some(m => m.type === "ready"));
    const close2 = once(g2.ws, "close");
    g2.ws.send(JSON.stringify({ type: "totally_bogus_frame", payload: 123 }));
    const [code2] = await close2;
    expect(code2).toBe(4003);

    await until(() => hub.listDevices().length === 0);
  });

  it("rejects disallowed RPCs on isSupportGuest while allowing agent.ping", async () => {
    const rootDir = await makeTempDir("nomsod-support-rpc-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { session, redeemToken } = await store.createSession({ label: "Guest RPC" });

    const { hub, url } = await startSupportHub(store);
    const guest = connectWs(url);
    await once(guest.ws, "open");

    // Auto-respond to valid requests from hub
    guest.ws.on("message", raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request" && msg.method === "agent.ping") {
        guest.ws.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            result: { pong: true }
          })
        );
      }
    });

    guest.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor(),
        supportRedeemToken: redeemToken
      })
    );
    await until(() => guest.messages.some(m => m.type === "ready"));

    const blockedMethods = [
      "agent.reload_runtime",
      "agent.rollback_runtime",
      "agent.runtime_status",
      "windows.autologon",
      "upstream_mcp.call_tool"
    ];
    for (const method of blockedMethods) {
      await expect(hub.request(session.deviceId, method, {})).rejects.toThrow(
        /not permitted on support guest device/i
      );
    }

    const pingRes = await hub.request(session.deviceId, "agent.ping", {});
    expect(pingRes).toEqual({ pong: true });
  });

  it("closes immediately with 4010 when reconnecting with a revoked supportToken", async () => {
    const rootDir = await makeTempDir("nomsod-support-4010-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { session, redeemToken } = await store.createSession({ label: "Revoke Reconnect" });
    const redeemed = await store.redeemSession(redeemToken);
    if (!redeemed.ok) throw new Error("expected redeem to succeed");

    await store.revokeSession(session.sessionId);

    const { hub, url } = await startSupportHub(store);
    const guest = connectWs(url);
    await once(guest.ws, "open");

    const closed = once(guest.ws, "close");
    guest.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor(session.deviceId),
        supportToken: redeemed.supportToken
      })
    );

    const [code, reason] = await closed;
    expect(code).toBe(4010);
    expect(reason.toString()).toBe("support_session_revoked");
    expect(hub.listDevices()).toHaveLength(0);
  });

  it("endSupportDevice sends support.self_destruct RPC, closes WS with 4010, and removes guest from listDevices()", async () => {
    const rootDir = await makeTempDir("nomsod-support-end-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { session, redeemToken } = await store.createSession({ label: "End Support Test" });

    const { hub, url } = await startSupportHub(store);
    const guest = connectWs(url);
    await once(guest.ws, "open");

    let selfDestructReceived: any = null;
    guest.ws.on("message", raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request" && msg.method === "support.self_destruct") {
        selfDestructReceived = msg;
        guest.ws.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            result: { ok: true, scheduledCleanup: true }
          })
        );
      }
    });

    guest.ws.send(
      JSON.stringify({
        type: "hello",
        device: guestHelloDescriptor(),
        supportRedeemToken: redeemToken
      })
    );
    await until(() => guest.messages.some(m => m.type === "ready"));
    expect(hub.listDevices().map(d => d.deviceId)).toEqual([session.deviceId]);

    const closed = once(guest.ws, "close");
    const ended = await hub.endSupportDevice(session.deviceId, "operator_done");
    expect(ended).toBe(true);

    const [code, reason] = await closed;
    expect(selfDestructReceived).not.toBeNull();
    expect(selfDestructReceived.params).toEqual({ reason: "operator_done" });
    expect(code).toBe(4010);
    expect(reason.toString()).toBe("support_session_revoked");
    expect(hub.listDevices()).toHaveLength(0);
  });
});

describe("3. Temp-dir & Zero-Leak isolation", () => {
  it("resolveAgentTempDir() returns NOMSOD_EPHEMERAL_TMP_DIR when set", async () => {
    const base = await makeTempDir("nomsod-ephemeral-tmp-");
    const customTmp = path.join(base, "nested-tmp");
    const prevTmp = process.env.NOMSOD_EPHEMERAL_TMP_DIR;
    cleanups.push(() => {
      if (prevTmp === undefined) delete process.env.NOMSOD_EPHEMERAL_TMP_DIR;
      else process.env.NOMSOD_EPHEMERAL_TMP_DIR = prevTmp;
    });

    process.env.NOMSOD_EPHEMERAL_TMP_DIR = customTmp;
    const resolved = resolveAgentTempDir();
    expect(resolved).toBe(path.resolve(customTmp));
    expect(existsSync(resolved)).toBe(true);
  });

  it("disables file-backup capture, listing, and restore when NOMSOD_EPHEMERAL_SUPPORT=true", async () => {
    const dir = await makeTempDir("nomsod-ephemeral-backup-");
    const sampleFile = path.join(dir, "sample.txt");
    await writeFile(sampleFile, "hello support mode\n", "utf8");

    const prevMode = process.env.NOMSOD_EPHEMERAL_SUPPORT;
    cleanups.push(() => {
      if (prevMode === undefined) delete process.env.NOMSOD_EPHEMERAL_SUPPORT;
      else process.env.NOMSOD_EPHEMERAL_SUPPORT = prevMode;
    });

    process.env.NOMSOD_EPHEMERAL_SUPPORT = "true";
    expect(isEphemeralSupportMode()).toBe(true);

    const backupDir = path.join(dir, "backups");
    const captured = await captureFileBackup(sampleFile, "fs.write", { backupDir });
    expect(captured).toBeNull();
    expect(existsSync(backupDir)).toBe(false);

    const listed = await listFileBackups({ backupDir });
    expect(listed).toEqual({ backupDir: "", total: 0, backups: [] });

    await expect(restoreFileBackup("123-sample-abcd1234", { backupDir })).rejects.toThrow(
      /ephemeral support mode/i
    );
  });

  it("short-circuits dispatchSecureDesktopBridge() cleanly without creating data/boot-bridge.key", async () => {
    const rootDir = await makeTempDir("nomsod-ephemeral-bridge-");
    const prevMode = process.env.NOMSOD_EPHEMERAL_SUPPORT;
    cleanups.push(() => {
      if (prevMode === undefined) delete process.env.NOMSOD_EPHEMERAL_SUPPORT;
      else process.env.NOMSOD_EPHEMERAL_SUPPORT = prevMode;
    });

    process.env.NOMSOD_EPHEMERAL_SUPPORT = "true";

    await expect(dispatchSecureDesktopBridge(rootDir, "screenshot", [], 500)).rejects.toThrow(
      /ephemeral support mode/i
    );

    const bridgeKeyPath = path.join(rootDir, "data", "boot-bridge.key");
    expect(existsSync(bridgeKeyPath)).toBe(false);
  });
});

describe("4. Distribution, Scripts & Tool Registration", () => {
  it("resolves /releases/latest/support-windows.json across local and peer manifests via platformForLatest", async () => {
    const root = await makeTempDir("nomsod-dist-support-");
    const latestDir = path.join(root, "data", "distribution", "releases", "latest");
    await mkdir(latestDir, { recursive: true });
    await writeFile(
      path.join(latestDir, "support-windows.json"),
      JSON.stringify({
        version: "0.4.82",
        url: "https://mcp.nomsod.net/releases/0.4.82/nomsod-support-windows-0.4.82.zip",
        sha256: "a".repeat(64)
      })
    );

    const peer = http.createServer((req, res) => {
      if (req.url === "/releases/latest/support-windows.json") {
        const body = Buffer.from(
          JSON.stringify({
            version: "0.4.83",
            url: "https://mcp.nomsod.net/releases/0.4.83/nomsod-support-windows-0.4.83.zip",
            sha256: "b".repeat(64)
          })
        );
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.length)
        });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const peerBase = await listenHttp(peer);

    const distServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://localhost");
      if (await serveDistribution(req, res, url, root, async () => [peerBase])) return;
      res.writeHead(404);
      res.end();
    });
    const publicBase = await listenHttp(distServer);

    const resp = await fetch(`${publicBase}/releases/latest/support-windows.json`);
    expect(resp.status).toBe(200);
    const manifest = (await resp.json()) as { version: string; sha256: string };
    expect(manifest.version).toBe("0.4.83");
    expect(manifest.sha256).toBe("b".repeat(64));
  });

  it("passes Windows PowerShell 5.1 AST syntax check with 0 errors for support-bootstrap.ps1 and publish.ps1", () => {
    if (process.platform !== "win32") return;

    const scripts = [
      path.resolve("scripts/windows/support-bootstrap.ps1"),
      path.resolve("scripts/release/publish.ps1")
    ];

    for (const scriptPath of scripts) {
      expect(existsSync(scriptPath)).toBe(true);
      const psCmd =
        "$errors = $null; $tokens = $null; " +
        `[System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors) | Out-Null; ` +
        "if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.ToString() }; exit 1 }; " +
        "Write-Output 'AST_OK'";
      const output = execFileSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psCmd],
        { encoding: "utf8", timeout: 15_000, windowsHide: true }
      );
      expect(output.trim()).toContain("AST_OK");
    }
  });

  it("registers all 4 support tools via securedToolConfig in src/gateway/tools/support.ts", async () => {
    const registered: Array<{ name: string; config: any; handler: any }> = [];
    const fakeServer = {
      registerTool: vi.fn((name: string, config: any, handler: any) => {
        registered.push({ name, config, handler });
      })
    };
    const fakeHub = {
      createSupportSession: vi.fn(async (params: any) => ({
        sessionId: "sup_test_1",
        deviceId: "support_12345678",
        ...params
      })),
      listSupportSessions: vi.fn(async () => ({ sessions: [] })),
      renameSupportSession: vi.fn(async (params: any) => ({
        ok: true,
        sessionId: "sup_test_1",
        deviceId: "support_12345678",
        label: params.label,
        online: true
      })),
      endSupportSession: vi.fn(async (params: any) => ({
        ok: true,
        sessionId: params.sessionIdOrDeviceId
      }))
    };

    const { readOnlyAnnotations, writeAnnotations, destructiveAnnotations } =
      getToolAnnotations("strict");
    let securedCalls = 0;
    const securedToolConfig: ToolRegistrationContext["securedToolConfig"] = (config, annotations) => {
      securedCalls += 1;
      return makeSecuredToolConfig(config, annotations);
    };

    const ctx: ToolRegistrationContext = {
      server: fakeServer as any,
      hub: fakeHub as any,
      securedToolConfig,
      readOnlyAnnotations,
      writeAnnotations,
      destructiveAnnotations,
      tryCreatePreviewLink: vi.fn(async () => ({}))
    };

    registerSupportTools(ctx);

    expect(registered.map(r => r.name)).toEqual([
      "create_support_session",
      "list_support_sessions",
      "rename_support_session",
      "end_support_session"
    ]);
    expect(securedCalls).toBe(4);

    for (const tool of registered) {
      expect(tool.config.scopeChallenge).toBeDefined();
      expect(tool.config._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["mcp"] }]);
      expect(tool.config.annotations).toBeDefined();
    }

    // Verify each tool calls its hub method and returns JSON textResult
    const createTool = registered.find(r => r.name === "create_support_session")!;
    const createOut = await createTool.handler({ label: "Help", persistent: true, ttlMinutes: null });
    expect(fakeHub.createSupportSession).toHaveBeenCalledWith({
      label: "Help",
      persistent: true,
      ttlMinutes: null
    });
    expect(JSON.parse(createOut.content[0].text).sessionId).toBe("sup_test_1");

    const listTool = registered.find(r => r.name === "list_support_sessions")!;
    const listOut = await listTool.handler({});
    expect(fakeHub.listSupportSessions).toHaveBeenCalledTimes(1);
    expect(JSON.parse(listOut.content[0].text)).toEqual({ sessions: [] });

    const renameTool = registered.find(r => r.name === "rename_support_session")!;
    const renameOut = await renameTool.handler({ sessionIdOrDeviceId: "sup_test_1", label: "งานธุรการ" });
    expect(fakeHub.renameSupportSession).toHaveBeenCalledWith({
      sessionIdOrDeviceId: "sup_test_1",
      label: "งานธุรการ"
    });
    expect(JSON.parse(renameOut.content[0].text)).toMatchObject({ ok: true, label: "งานธุรการ" });

    const endTool = registered.find(r => r.name === "end_support_session")!;
    const endOut = await endTool.handler({ sessionIdOrDeviceId: "sup_test_1", reason: "done" });
    expect(fakeHub.endSupportSession).toHaveBeenCalledWith({
      sessionIdOrDeviceId: "sup_test_1",
      reason: "done"
    });
    expect(JSON.parse(endOut.content[0].text).ok).toBe(true);
  });

  it("filters !d.isSupportGuest in src/supervisor/main.ts for deviceIds, health, dashboard.listBackups, and stdio upstream MCP auto-select", () => {
    const mainSource = readFileSync(path.resolve("src/supervisor/main.ts"), "utf8");

    // deviceIds()
    expect(mainSource).toMatch(
      /const deviceIds = \(\) =>\s*excludeMiniDevices\(hub\.listDevices\(\)\)\s*\.filter\(d => !d\.isSupportGuest\)\s*\.map\(device => device\.deviceId\);/
    );

    // dashboard.listBackups()
    expect(mainSource).toMatch(
      /listBackups:\s*async \(\) => \{\s*const devices = hub\.listDevices\(\)\.filter\(d => d\.online && !d\.isSupportGuest\);/
    );

    // /cluster/health (control-http-server.ts)
    const controlServerSource = readFileSync(
      path.resolve("src/supervisor/control-http-server.ts"),
      "utf8"
    );
    expect(controlServerSource).toMatch(
      /url\.pathname === "\/cluster\/health"\) \{\s*const devices = hub\.listDevices\(\)\.filter\(d => !d\.isSupportGuest\);/
    );

    // Public /health (public-http-server.ts) and Peer /health (peer-http-server.ts) connectedDevices counts
    const publicServerSource = readFileSync(
      path.resolve("src/supervisor/public-http-server.ts"),
      "utf8"
    );
    const peerServerSource = readFileSync(
      path.resolve("src/supervisor/peer-http-server.ts"),
      "utf8"
    );
    const healthMatches = `${mainSource}\n${publicServerSource}\n${peerServerSource}`.match(
      /connectedDevices:\s*hub\.listDevices\(\)\.filter\(d => !d\.isSupportGuest\)\.length/g
    );
    expect(healthMatches?.length).toBeGreaterThanOrEqual(2);

    // stdio upstream MCP auto-select (both /upstream-mcps/stop and stdio execution in control-http-server.ts)
    const stdioMatches = `${mainSource}\n${controlServerSource}`.match(
      /hub\.listDevices\(\)\.find\(d => d\.online && !d\.isSupportGuest\)\?\.deviceId/g
    );
    expect(stdioMatches?.length).toBeGreaterThanOrEqual(2);
  });
});

describe("6. Security review regressions & hardening", () => {
  it("sanitizes labels on rename, rejects revoked renames, and preserves newer label across pending/active peer merges", async () => {
    let clock = 1_700_000_000_000;
    const rootA = await makeTempDir("nomsod-support-rename-a-");
    const rootB = await makeTempDir("nomsod-support-rename-b-");
    const storeA = new SupportSessionStore({ rootDir: rootA, nodeName: "undie", now: () => clock });
    const storeB = new SupportSessionStore({ rootDir: rootB, nodeName: "mac", now: () => clock });
    await storeA.initialize();
    await storeB.initialize();

    const { session, redeemToken } = await storeA.createSession({ label: "Initial" });
    await storeB.mergePeerRecords(storeA.exportRecords());

    // Node B redeems while Node A concurrently renames pending session with a newer timestamp
    clock += 1_000;
    const redeemed = await storeB.redeemSession(redeemToken);
    expect(redeemed.ok).toBe(true);

    clock += 2_000;
    const renamed = await storeA.renameSession(session.sessionId, "งานธุรการ\r\n\t\x00ใหม่");
    expect(renamed?.label).toBe("งานธุรการ ใหม่");

    // Merging active (B) into pending (A) keeps A's newer label
    await storeA.mergePeerRecords(storeB.exportRecords());
    expect(storeA.getSession(session.sessionId)?.status).toBe("active");
    expect(storeA.getSession(session.sessionId)?.label).toBe("งานธุรการ ใหม่");

    // Merging pending (renamed) into active (B) also propagates newer label
    await storeB.mergePeerRecords(storeA.exportRecords());
    expect(storeB.getSession(session.sessionId)?.label).toBe("งานธุรการ ใหม่");

    // Control-char-only label is rejected
    expect(await storeA.renameSession(session.sessionId, "\r\n\t")).toBeNull();

    // Revoked session cannot be renamed
    await storeA.revokeSession(session.sessionId);
    expect(await storeA.renameSession(session.sessionId, "Should Fail")).toBeNull();
  });

  it("extractClientIp trusts forwarded headers only from loopback proxies", () => {
    const fakeReq = (remoteAddress: string, headers: Record<string, string>) =>
      ({ socket: { remoteAddress }, headers } as unknown as http.IncomingMessage);

    // Direct non-loopback client cannot spoof cf-connecting-ip or x-forwarded-for
    expect(
      extractClientIp(
        fakeReq("198.51.100.25", {
          "cf-connecting-ip": "203.0.113.99",
          "x-forwarded-for": "203.0.113.88"
        })
      )
    ).toBe("198.51.100.25");

    // Loopback cloudflared proxy trusts cf-connecting-ip and x-forwarded-for
    expect(
      extractClientIp(
        fakeReq("::ffff:127.0.0.1", {
          "cf-connecting-ip": "203.0.113.99"
        })
      )
    ).toBe("203.0.113.99");
    expect(
      extractClientIp(
        fakeReq("::1", {
          "x-forwarded-for": "203.0.113.77, 10.0.0.1"
        })
      )
    ).toBe("10.0.0.1");
  });

  it("updates live support guest displayName with control-char sanitization", async () => {
    const rootDir = await makeTempDir("nomsod-support-hub-rename-");
    const store = new SupportSessionStore({ rootDir, nodeName: "undie" });
    await store.initialize();
    const { session, redeemToken } = await store.createSession({ label: "Guest PC" });

    const { hub, url } = await startSupportHub(store);
    const guest = connectWs(url);
    await once(guest.ws, "open");
    guest.ws.send(
      JSON.stringify({
        type: "hello",
        device: {
          deviceId: "ignored",
          displayName: "Ignored",
          hostname: "guest-pc",
          platform: "win32",
          arch: "x64",
          version: "0.4.95",
          capabilities: ["support.guest"]
        },
        supportRedeemToken: redeemToken
      })
    );
    await until(() => guest.messages.some(m => m.type === "ready"));

    expect(hub.updateSupportDeviceLabel(session.deviceId, "งานธุรการ\r\nห้อง 1")).toBe(true);
    expect(hub.listDevices()[0].displayName).toBe("งานธุรการ ห้อง 1");
    expect(hub.updateSupportDeviceLabel(session.deviceId, "\r\n\t")).toBe(false);
  });

  it("dashboard uses renameSupportSessionUi and passes button element to revokeSupportSession", async () => {
    const dashSource = readFileSync(path.resolve("src/dashboard-ui/html.ts"), "utf8");
    const scriptMatch = dashSource.match(/<script[^>]*>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const clientScript = scriptMatch![1].includes("DASHBOARD_CLIENT_SCRIPT")
      ? (await import("../src/supervisor/dashboard-client.js")).DASHBOARD_CLIENT_SCRIPT
      : scriptMatch![1];
    expect(clientScript).not.toMatch(/\brenameSupportSession\s*\(/);
    expect(clientScript).toMatch(/renameSupportSessionUi\(d\.supportSessionId \|\| d\.deviceId, d\.displayName, rbtn\)/);
    expect(clientScript).toMatch(/revokeSupportSession\(d\.supportSessionId \|\| d\.deviceId, ebtn\)/);
  });

  it("support-bootstrap.ps1 hardens UAC elevation, WorkingDirectory, and manifest origin", () => {
    const ps1 = readFileSync(path.resolve("scripts/windows/support-bootstrap.ps1"), "utf8");
    expect(ps1).toContain("Test-SafeTempSupportPath");
    expect(ps1).toContain("Bootstrap script integrity mismatch");
    expect(ps1).toContain("Support bundle URL origin mismatch");
    expect(ps1).toContain("Unsafe zip entry path");
    expect(ps1).toContain('WorkingDirectory = "' + "' + (Escape-CSharpString $WorkDir)");
  });
});

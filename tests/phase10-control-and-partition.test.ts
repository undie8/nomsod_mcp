import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createControlHttpServer,
  type ControlHttpServerDeps
} from "../src/supervisor/control-http-server.js";
import { ClusterProfileStore } from "../src/supervisor/profile-store.js";
import { ClusterRelayStore } from "../src/supervisor/relay-store.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeControlDeps(overrides: Partial<ControlHttpServerDeps> = {}): ControlHttpServerDeps {
  return {
    controlKey: "ctrl_phase10_secret_key",
    controlPort: 34101,
    nodeName: "Undie",
    publicBase: "https://mcp.example.test",
    clusterId: "cluster-phase10",
    version: "0.4.118",
    getLocalTunnelReady: () => true,
    hub: {
      listDevices: () => [
        { deviceId: "dev-local-1", hostname: "undie", online: true, isSupportGuest: false } as any,
        { deviceId: "support_local_1", hostname: "guest-a", online: true, isSupportGuest: true } as any
      ],
      hasDevice: (id: string) => id === "dev-local-1" || id === "support_local_1",
      request: vi.fn(async (deviceId: string, method: string) => ({
        via: "hub",
        deviceId,
        method
      }))
    } as any,
    enrollment: {
      createInvite: vi.fn((platform: string, ttlSeconds: number) => ({
        inviteId: "inv_1",
        platform,
        ttlSeconds
      }))
    } as any,
    tempMedia: { create: vi.fn() } as any,
    runtimeManager: {
      status: () => ({ activeGeneration: "gen-1", healthy: true }),
      reload: vi.fn(async () => ({ ok: true })),
      rollback: vi.fn(async () => ({ ok: true }))
    } as any,
    profileStore: { status: () => ({ totalSkills: 4 }) } as any,
    sessionStore: { status: () => ({ totalSessions: 3 }) } as any,
    memoryStore: { status: () => ({ totalMemories: 7 }) } as any,
    sshMeshStore: { status: () => ({ totalKeys: 3 }) } as any,
    sshTargetStore: { status: () => ({ totalTargets: 2 }) } as any,
    upstreamMcpStore: { status: () => ({ totalMcps: 1 }) } as any,
    relayStore: { status: () => ({ totalRelays: 1 }) } as any,
    clusterSecretsStore: { status: () => ({ totalSecrets: 2 }) } as any,
    supportSessions: { listSessions: () => [] } as any,
    clusterMonitor: {
      current: () => ({ expectedPeers: 2, onlinePeers: 1, peers: [] })
    } as any,
    getPeerListenerStatus: () => ({ listening: true, port: 34110 }) as any,
    clusterEventBus: { recentAlerts: () => [] } as any,
    fetchPeerSupportDevices: vi.fn(async () => [
      { deviceId: "support_local_1", hostname: "dup", online: true, isSupportGuest: true, hostNode: "mac" } as any,
      { deviceId: "support_remote_2", hostname: "guest-b", online: true, isSupportGuest: true, hostNode: "mac" } as any
    ]),
    buildVirtualSshDevices: vi.fn(() => [
      { deviceId: "ssh_nas1", hostname: "nas1", online: true, transport: "ssh" }
    ]),
    dispatchSshTargetRequest: vi.fn(async (deviceId, method) => ({
      via: "ssh",
      deviceId,
      method
    })),
    forwardSupportRequestToPeers: vi.fn(async (deviceId, method) => ({
      via: "peer-support",
      deviceId,
      method
    })),
    getSshTargetSetupCommands: vi.fn(() => ({ posix: "", windows: "" })),
    syncSshTargetKeys: vi.fn(async () => ({ ok: true })),
    syncSupportSessionsWithPeers: vi.fn(async () => ({ ok: true })),
    renameSupportSessionAcrossCluster: vi.fn(async () => ({ ok: true })),
    endSupportSessionAcrossCluster: vi.fn(async () => ({ ok: true })),
    ...overrides
  };
}

describe("Phase 10 decomposition: control-http-server", () => {
  it("enforces X-Nomsod-Control-Key, merges /devices, routes /request across local/SSH/peer-support, and serves /runtime", async () => {
    const deps = makeControlDeps();
    const server = createControlHttpServer(deps);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      "x-nomsod-control-key": deps.controlKey,
      "content-type": "application/json"
    };

    // 1. Unauthorized without valid control key
    const unauth = await fetch(`${baseUrl}/devices`);
    expect(unauth.status).toBe(401);

    // 2. GET /devices merges local + peer support (deduped) + virtual SSH
    const devRes = await fetch(`${baseUrl}/devices`, { headers: authHeaders });
    expect(devRes.status).toBe(200);
    const devJson = (await devRes.json()) as { devices: Array<{ deviceId: string; hostNode?: string }> };
    const ids = devJson.devices.map(d => d.deviceId);
    expect(ids).toEqual(["dev-local-1", "support_local_1", "support_remote_2", "ssh_nas1"]);
    expect(devJson.devices.find(d => d.deviceId === "support_local_1")?.hostNode).toBe("Undie");

    // 3. POST /request dispatches to ssh, peer-support, and local hub accurately
    const sshReq = await fetch(`${baseUrl}/request`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceId: "ssh_nas1", method: "system.info" })
    });
    expect((await sshReq.json()) as any).toEqual({
      result: { via: "ssh", deviceId: "ssh_nas1", method: "system.info" }
    });

    const supReq = await fetch(`${baseUrl}/request`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceId: "support_remote_2", method: "agent.ping" })
    });
    expect((await supReq.json()) as any).toEqual({
      result: { via: "peer-support", deviceId: "support_remote_2", method: "agent.ping" }
    });

    const localReq = await fetch(`${baseUrl}/request`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ deviceId: "dev-local-1", method: "system.info" })
    });
    expect((await localReq.json()) as any).toEqual({
      result: { via: "hub", deviceId: "dev-local-1", method: "system.info" }
    });

    // 4. GET /runtime aggregates mesh + store statuses
    const rtRes = await fetch(`${baseUrl}/runtime`, { headers: authHeaders });
    expect(rtRes.status).toBe(200);
    const rtJson = (await rtRes.json()) as any;
    expect(rtJson.meshExpectedNodes).toBe(3);
    expect(rtJson.meshOnlinePeers).toBe(1);
    expect(rtJson.tunnelReady).toBe(true);
    expect(rtJson.profile.totalSkills).toBe(4);
    expect(rtJson.memories.totalMemories).toBe(7);
  });
});

describe("Phase 10 partition recovery: ClusterProfileStore & ClusterRelayStore", () => {
  it("converges profile skills and relays cleanly after an offline partition including tombstones", async () => {
    const rootA = makeTempDir("nomsod-part10-a-");
    const rootB = makeTempDir("nomsod-part10-b-");
    const clusterId = "cluster-part10";
    const clusterKey = "ck_partition_test_key_1234567890abcdef";
    let partitioned = false;
    let urlA = "";
    let urlB = "";

    const profileA = new ClusterProfileStore({
      rootDir: rootA,
      clusterId,
      clusterKey,
      nodeName: "NodeA",
      resolvePeers: async () => (partitioned || !urlB ? [] : [urlB])
    });
    const profileB = new ClusterProfileStore({
      rootDir: rootB,
      clusterId,
      clusterKey,
      nodeName: "NodeB",
      resolvePeers: async () => (partitioned || !urlA ? [] : [urlA])
    });
    const relayA = new ClusterRelayStore({
      rootDir: rootA,
      clusterId,
      clusterKey,
      nodeName: "NodeA",
      resolvePeers: async () => (partitioned || !urlB ? [] : [urlB])
    });
    const relayB = new ClusterRelayStore({
      rootDir: rootB,
      clusterId,
      clusterKey,
      nodeName: "NodeB",
      resolvePeers: async () => (partitioned || !urlA ? [] : [urlA])
    });

    await Promise.all([
      profileA.initialize(),
      profileB.initialize(),
      relayA.initialize(),
      relayB.initialize()
    ]);

    const startNodeServer = async (
      pStore: ClusterProfileStore,
      rStore: ClusterRelayStore
    ): Promise<string> => {
      const srv = http.createServer(async (req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if (await pStore.servePeerHttp(req, res, url)) return;
        if (await rStore.servePeerHttp(req, res, url)) return;
        res.writeHead(404);
        res.end("not_found");
      });
      servers.push(srv);
      await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
      const port = (srv.address() as AddressInfo).port;
      return `http://127.0.0.1:${port}`;
    };

    urlA = await startNodeServer(profileA, relayA);
    urlB = await startNodeServer(profileB, relayB);

    // Initial baseline synced across A and B
    await profileA.saveGlobalSkill({
      name: "shared-skill",
      content: "---\nname: shared-skill\ndescription: v1\n---\nBody v1\n"
    });
    await relayA.save({
      id: "relay-shared",
      name: "Shared Telegram",
      provider: "telegram",
      events: ["session.close"],
      config: { botToken: "${TG_BOT_TOKEN}", chatId: "1001" }
    });
    await Promise.all([profileB.syncWithPeers(), relayB.syncWithPeers()]);

    // Partition the cluster
    partitioned = true;

    // NodeA creates a new skill & deletes relay-shared
    await profileA.saveGlobalSkill({
      name: "node-a-skill",
      content: "---\nname: node-a-skill\ndescription: A only\n---\nFrom A\n"
    });
    await relayA.delete("relay-shared");

    // NodeB deletes shared-skill & creates relay-b
    await profileB.deleteGlobalSkill({ name: "shared-skill" });
    await relayB.save({
      id: "relay-b",
      name: "NodeB Telegram",
      provider: "telegram",
      events: ["cluster.alert"],
      config: { botToken: "${TG_BOT_TOKEN}", chatId: "2002" }
    });

    // Heal partition and sync bidirectionally
    partitioned = false;
    await Promise.all([profileA.syncWithPeers(), profileB.syncWithPeers()]);
    await Promise.all([profileA.syncWithPeers(), profileB.syncWithPeers()]);
    await Promise.all([relayA.syncWithPeers(), relayB.syncWithPeers()]);
    await Promise.all([relayA.syncWithPeers(), relayB.syncWithPeers()]);

    // Verify Profile convergence (shared-skill deleted everywhere, node-a-skill present everywhere)
    const skillsA = (await profileA.getGlobalContext()).skills.map(s => s.name).sort();
    const skillsB = (await profileB.getGlobalContext()).skills.map(s => s.name).sort();
    expect(skillsA).toEqual(["node-a-skill"]);
    expect(skillsB).toEqual(["node-a-skill"]);

    // Verify Relay convergence (relay-shared deleted everywhere, relay-b present everywhere)
    const relaysA = (await relayA.list()).map(r => r.id).sort();
    const relaysB = (await relayB.list()).map(r => r.id).sort();
    expect(relaysA).toEqual(["relay-b"]);
    expect(relaysB).toEqual(["relay-b"]);
  });
});

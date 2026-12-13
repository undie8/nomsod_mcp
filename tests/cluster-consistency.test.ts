import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClusterMonitor,
  deviceSetHash,
  evaluateCluster,
  fetchPeerHubView,
  isLocalTunnelReady,
  type PeerHubView
} from "../src/supervisor/cluster-consistency.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return (server.address() as net.AddressInfo).port;
}

const peer = (deviceIds: string[], tunnelReady = true, reachable = true): PeerHubView =>
  ({ base: "http://peer", reachable, deviceIds, tunnelReady });

describe("evaluateCluster", () => {
  it("is consistent when every reachable peer sees the same devices", () => {
    expect(evaluateCluster(["pc", "mac"], [peer(["mac", "pc"])])).toEqual({
      consistent: true, missingDeviceIds: [], supersetPeerReady: false
    });
  });

  it("reports missing devices and a ready superset peer (the 2026-11-03 Mac case)", () => {
    expect(evaluateCluster(["mac"], [peer(["mac", "pc"])])).toEqual({
      consistent: false, missingDeviceIds: ["pc"], supersetPeerReady: true
    });
  });

  it("never recommends draining toward a peer without a ready tunnel or with disjoint devices", () => {
    expect(evaluateCluster(["mac"], [peer(["mac", "pc"], false)]).supersetPeerReady).toBe(false);
    expect(evaluateCluster(["mac"], [peer(["pc"])]).supersetPeerReady).toBe(false);
    expect(evaluateCluster(["pc", "mac"], [peer(["pc"])]).supersetPeerReady).toBe(false);
  });

  it("ignores unreachable peers", () => {
    expect(evaluateCluster(["mac"], [peer(["mac", "pc"], true, false)]).consistent).toBe(true);
  });

  it("hashes device sets independent of order and duplicates", () => {
    expect(deviceSetHash(["b", "a", "a"])).toBe(deviceSetHash(["a", "b"]));
    expect(deviceSetHash(["a"])).not.toBe(deviceSetHash(["a", "b"]));
  });
});

describe("ClusterMonitor", () => {
  it("warns after repeated inconsistency and recommends drain only after consecutive rounds", async () => {
    const logs: string[] = [];
    let remote = ["mac", "pc"];
    const monitor = new ClusterMonitor({
      resolvePeers: async () => ["http://peer"],
      localDeviceIds: () => ["mac"],
      fetchPeer: async () => peer(remote),
      warnAfterRounds: 2,
      drainAfterRounds: 3,
      log: message => logs.push(message)
    });
    await monitor.check();
    expect(monitor.current().drainRecommended).toBe(false);
    await monitor.check();
    expect(logs.some(line => line.includes("missing 1 device"))).toBe(true);
    await monitor.check();
    expect(monitor.current().drainRecommended).toBe(true);
    expect(monitor.current().missingDevices).toBe(1);

    remote = ["mac"];
    await monitor.check();
    expect(monitor.current()).toMatchObject({
      consistent: true,
      drainRecommended: false,
      inconsistentRounds: 0,
      expectedPeers: 1,
      onlinePeers: 1
    });
    expect(logs.some(line => line.includes("consistent again"))).toBe(true);
  });

  it("treats peer resolution failure as no peers", async () => {
    const monitor = new ClusterMonitor({
      resolvePeers: async () => { throw new Error("tailscale missing"); },
      localDeviceIds: () => ["pc"],
      log: () => undefined
    });
    await monitor.check();
    expect(monitor.current()).toMatchObject({ consistent: true, drainRecommended: false, peers: [] });
  });
});

describe("network probes", () => {
  it("reads a peer hub view from peer /health", async () => {
    const port = await serve((_req, res) => {
      res.end(JSON.stringify({ ok: true, service: "nomsod-peer", gatewayNode: "MAC", hubId: "hub_x", deviceIds: ["mac", 5], tunnelReady: true }));
    });
    expect(await fetchPeerHubView(`http://127.0.0.1:${port}`)).toEqual({
      base: `http://127.0.0.1:${port}`, reachable: true, gatewayNode: "MAC", hubId: "hub_x", deviceIds: ["mac"], tunnelReady: true
    });
  });

  it("propagates sanitized peer version from peer /health into ClusterMonitor status summary", async () => {
    const port = await serve((_req, res) => {
      res.end(JSON.stringify({ ok: true, service: "nomsod-peer", version: "0.4.150\r\n", gatewayNode: "mac", hubId: "hub_m", deviceIds: ["mac"], tunnelReady: true }));
    });
    const monitor = new ClusterMonitor({
      resolvePeers: async () => [`http://127.0.0.1:${port}`],
      localDeviceIds: () => ["mac"],
      log: () => undefined
    });
    await monitor.check();
    expect(monitor.current().peers).toEqual([
      { gatewayNode: "mac", hubId: "hub_m", version: "0.4.150", reachable: true, devices: 1, tunnelReady: true }
    ]);
  });

  it("treats old peers without deviceIds as unreachable for comparison", async () => {
    const port = await serve((_req, res) => res.end(JSON.stringify({ ok: true, connectedDevices: 2 })));
    expect((await fetchPeerHubView(`http://127.0.0.1:${port}`)).reachable).toBe(false);
  });

  it("reads cloudflared readiness", async () => {
    let ready = 4;
    const port = await serve((_req, res) => res.end(JSON.stringify({ status: 200, readyConnections: ready })));
    expect(await isLocalTunnelReady(port)).toBe(true);
    ready = 0;
    expect(await isLocalTunnelReady(port)).toBe(false);
    expect(await isLocalTunnelReady(0)).toBe(false);
  });
});

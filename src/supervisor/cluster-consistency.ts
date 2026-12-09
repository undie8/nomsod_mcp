import { createHash } from "node:crypto";
import http from "node:http";

export interface PeerHubView {
  base: string;
  reachable: boolean;
  gatewayNode?: string;
  hubId?: string;
  deviceIds: string[];
  tunnelReady: boolean;
}

export interface ClusterEvaluation {
  consistent: boolean;
  missingDeviceIds: string[];
  /** A reachable peer with a ready tunnel sees every local device plus at least one more. */
  supersetPeerReady: boolean;
}

export interface ClusterStatus {
  checkedAt: string;
  consistent: boolean;
  missingDevices: number;
  inconsistentRounds: number;
  drainRecommended: boolean;
  expectedPeers: number;
  onlinePeers: number;
  peers: Array<{ gatewayNode?: string; hubId?: string; reachable: boolean; devices: number; tunnelReady: boolean }>;
}

export function deviceSetHash(deviceIds: string[]): string {
  return createHash("sha256").update([...new Set(deviceIds)].sort().join("\n")).digest("hex").slice(0, 16);
}

export function evaluateCluster(localDeviceIds: string[], peers: PeerHubView[]): ClusterEvaluation {
  const local = new Set(localDeviceIds);
  const missing = new Set<string>();
  let supersetPeerReady = false;

  for (const peer of peers) {
    if (!peer.reachable) continue;
    const remote = new Set(peer.deviceIds);
    for (const id of remote) if (!local.has(id)) missing.add(id);

    const coversLocal = [...local].every(id => remote.has(id));
    const hasMore = [...remote].some(id => !local.has(id));
    if (peer.tunnelReady && coversLocal && hasMore) supersetPeerReady = true;
  }

  return {
    consistent: missing.size === 0,
    missingDeviceIds: [...missing].sort(),
    supersetPeerReady
  };
}

export function fetchJson(url: string, timeoutMs: number): Promise<any | undefined> {
  return new Promise(resolve => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size <= 64 * 1024) chunks.push(buffer);
      });
      res.on("end", () => {
        if (res.statusCode !== 200 || size > 64 * 1024) return resolve(undefined);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { resolve(undefined); }
      });
      res.on("error", () => resolve(undefined));
    });
    req.on("timeout", () => { req.destroy(); resolve(undefined); });
    req.on("error", () => resolve(undefined));
  });
}

export async function fetchPeerHubView(base: string, timeoutMs = 2_000): Promise<PeerHubView> {
  const body = await fetchJson(base + "/health", timeoutMs);
  if (!body?.ok || !Array.isArray(body.deviceIds)) {
    return { base, reachable: false, deviceIds: [], tunnelReady: false };
  }
  return {
    base,
    reachable: true,
    gatewayNode: typeof body.gatewayNode === "string" ? body.gatewayNode : undefined,
    hubId: typeof body.hubId === "string" ? body.hubId : undefined,
    deviceIds: body.deviceIds.filter((id: unknown): id is string => typeof id === "string"),
    tunnelReady: body.tunnelReady === true
  };
}

export interface ClusterMonitorOptions {
  resolvePeers: () => Promise<string[]>;
  localDeviceIds: () => string[];
  fetchPeer?: (base: string) => Promise<PeerHubView>;
  intervalMs?: number;
  /** Consecutive inconsistent rounds before warning. */
  warnAfterRounds?: number;
  /** Consecutive rounds with a ready superset peer before recommending a connector drain. */
  drainAfterRounds?: number;
  log?: (message: string) => void;
}

/**
 * Every hub must see every device, because the tunnel can deliver a request to any node.
 * This compares the local hub with Tailscale peers and recommends draining the local
 * tunnel connector only while a ready peer strictly covers more devices.
 */
export class ClusterMonitor {
  private status: ClusterStatus = {
    checkedAt: "",
    consistent: true,
    missingDevices: 0,
    inconsistentRounds: 0,
    drainRecommended: false,
    expectedPeers: 0,
    onlinePeers: 0,
    peers: []
  };
  private supersetRounds = 0;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private readonly fetchPeer: (base: string) => Promise<PeerHubView>;
  private readonly log: (message: string) => void;

  constructor(private readonly options: ClusterMonitorOptions) {
    this.fetchPeer = options.fetchPeer ?? (base => fetchPeerHubView(base));
    this.log = options.log ?? (message => console.warn(message));
  }

  start(): void {
    if (this.timer) return;
    const interval = this.options.intervalMs ?? 60_000;
    this.timer = setInterval(() => void this.check(), interval);
    this.timer.unref();
    const first = setTimeout(() => void this.check(), Math.min(interval, 20_000));
    first.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  current(): ClusterStatus {
    return this.status;
  }

  check(): Promise<void> {
    if (!this.running) {
      this.running = this.checkOnce().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async checkOnce(): Promise<void> {
    let peers: PeerHubView[] = [];
    try {
      const bases = await this.options.resolvePeers();
      peers = await Promise.all(bases.map(base => this.fetchPeer(base)));
    } catch {
      peers = [];
    }

    const evaluation = evaluateCluster(this.options.localDeviceIds(), peers);
    const previous = this.status;
    const inconsistentRounds = evaluation.consistent ? 0 : previous.inconsistentRounds + 1;
    this.supersetRounds = evaluation.supersetPeerReady ? this.supersetRounds + 1 : 0;
    const drainAfter = this.options.drainAfterRounds ?? 3;
    const drainRecommended = this.supersetRounds >= drainAfter;

    const warnAfter = this.options.warnAfterRounds ?? 2;
    if (inconsistentRounds === warnAfter) {
      this.log(`[supervisor] cluster inconsistent for ${inconsistentRounds} rounds: local hub is missing ${evaluation.missingDeviceIds.length} device(s) that a peer hub sees: ${evaluation.missingDeviceIds.join(", ")}`);
    }
    if (previous.inconsistentRounds >= warnAfter && evaluation.consistent) {
      this.log("[supervisor] cluster consistent again");
    }
    if (drainRecommended !== previous.drainRecommended) {
      this.log(drainRecommended
        ? "[supervisor] recommending local tunnel drain: a ready peer hub sees more devices"
        : "[supervisor] local tunnel drain no longer recommended");
    }

    this.status = {
      checkedAt: new Date().toISOString(),
      consistent: evaluation.consistent,
      missingDevices: evaluation.missingDeviceIds.length,
      inconsistentRounds,
      drainRecommended,
      expectedPeers: peers.length,
      onlinePeers: peers.filter(peer => peer.reachable).length,
      peers: peers.map(peer => ({
        gatewayNode: peer.gatewayNode,
        hubId: peer.hubId,
        reachable: peer.reachable,
        devices: peer.deviceIds.length,
        tunnelReady: peer.tunnelReady
      }))
    };
  }
}

/** True when the local cloudflared connector reports at least one ready edge connection. */
export async function isLocalTunnelReady(metricsPort: number, timeoutMs = 1_500): Promise<boolean> {
  if (!metricsPort) return false;
  const body = await fetchJson(`http://127.0.0.1:${metricsPort}/ready`, timeoutMs);
  return Number(body?.readyConnections || 0) >= 1;
}

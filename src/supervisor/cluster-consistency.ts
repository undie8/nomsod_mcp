import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { normalizeUrlHostPort, verifyPeerHealthProof } from "./cluster-sync-utils.js";

export interface PeerHubView {
  base: string;
  reachable: boolean;
  gatewayNode?: string;
  hubId?: string;
  version?: string;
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
  peers: Array<{ gatewayNode?: string; hubId?: string; version?: string; reachable: boolean; devices: number; tunnelReady: boolean }>;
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

function fetchJsonWithMeta(
  url: string,
  timeoutMs: number
): Promise<{ parsed: unknown; rawBody: Buffer; headers: http.IncomingHttpHeaders } | undefined> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: { parsed: unknown; rawBody: Buffer; headers: http.IncomingHttpHeaders } | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(value);
    };
    const req = http.get(url, { timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > 64 * 1024) {
          res.destroy();
          req.destroy();
          finish(undefined);
          return;
        }
        chunks.push(buffer);
      });
      res.on("end", () => {
        if (res.statusCode !== 200 || size > 64 * 1024) return finish(undefined);
        const rawBody = Buffer.concat(chunks);
        try { finish({ parsed: JSON.parse(rawBody.toString("utf8")), rawBody, headers: res.headers }); }
        catch { finish(undefined); }
      });
      res.on("error", () => finish(undefined));
    });
    const wallTimer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, Math.max(timeoutMs + 1_000, 1_500));
    wallTimer.unref();
    req.on("timeout", () => { req.destroy(); finish(undefined); });
    req.on("error", () => finish(undefined));
  });
}

export async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const result = await fetchJsonWithMeta(url, timeoutMs);
  return result?.parsed;
}

export async function fetchPeerHubView(
  base: string,
  timeoutMs = 2_000,
  auth?: { clusterId?: string; clusterKey?: string }
): Promise<PeerHubView> {
  const nonce = auth?.clusterKey ? randomBytes(16).toString("base64url") : undefined;
  const healthUrl = nonce
    ? `${base}/health?nonce=${encodeURIComponent(nonce)}`
    : `${base}/health`;
  const response = await fetchJsonWithMeta(healthUrl, timeoutMs);
  const body =
    response?.parsed && typeof response.parsed === "object" && !Array.isArray(response.parsed)
      ? (response.parsed as Record<string, unknown>)
      : undefined;
  if (!response || !body?.ok || !Array.isArray(body.deviceIds)) {
    return { base, reachable: false, deviceIds: [], tunnelReady: false };
  }
  if (auth?.clusterKey && nonce) {
    const proof = String(response.headers["x-nomsod-peer-proof"] || "").trim();
    const expectedClusterId = auth.clusterId || (typeof body.clusterId === "string" ? body.clusterId : "");
    const responderHostPort = normalizeUrlHostPort(base);
    if (
      !responderHostPort ||
      !expectedClusterId ||
      !verifyPeerHealthProof(expectedClusterId, auth.clusterKey, nonce, responderHostPort, response.rawBody, proof)
    ) {
      return { base, reachable: false, deviceIds: [], tunnelReady: false };
    }
  }
  const version =
    typeof body.version === "string"
      ? body.version.replace(/[\r\n\x00-\x1f\x7f]+/g, "").trim().slice(0, 64)
      : "";
  return {
    base,
    reachable: true,
    gatewayNode: typeof body.gatewayNode === "string" ? body.gatewayNode : undefined,
    hubId: typeof body.hubId === "string" ? body.hubId : undefined,
    ...(version ? { version } : {}),
    deviceIds: body.deviceIds.filter((id: unknown): id is string => typeof id === "string"),
    tunnelReady: body.tunnelReady === true
  };
}

export interface ClusterMonitorOptions {
  resolvePeers: () => Promise<string[]>;
  localDeviceIds: () => string[];
  fetchPeer?: (base: string) => Promise<PeerHubView>;
  clusterId?: string;
  clusterKey?: string;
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
  private initialTimer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private readonly fetchPeer: (base: string) => Promise<PeerHubView>;
  private readonly log: (message: string) => void;

  constructor(private readonly options: ClusterMonitorOptions) {
    const peerAuth = options.clusterKey
      ? { clusterId: options.clusterId, clusterKey: options.clusterKey }
      : undefined;
    this.fetchPeer = options.fetchPeer ?? (base => fetchPeerHubView(base, 2_000, peerAuth));
    this.log = options.log ?? (message => console.warn(message));
  }

  start(): void {
    if (this.timer) return;
    const interval = this.options.intervalMs ?? 60_000;
    this.timer = setInterval(() => void this.check(), interval);
    this.timer.unref();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.check();
    }, Math.min(interval, 20_000));
    this.initialTimer.unref();
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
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
        ...(peer.version ? { version: peer.version } : {}),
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
  const readyConnections =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).readyConnections
      : 0;
  return Number(readyConnections || 0) >= 1;
}

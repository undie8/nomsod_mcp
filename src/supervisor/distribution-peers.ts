import { randomBytes } from "node:crypto";
import { discoverTailscalePeerAddresses } from "../shared/tailscale-cli.js";
import {
  httpRequestBuffer,
  normalizeUrlHostPort,
  verifyPeerHealthProof
} from "./cluster-sync-utils.js";

export interface PeerResolverOptions {
  /** Require signed X-Nomsod-Peer-Proof bound to responder host:port and body (fail-closed). */
  requireProof?: boolean;
  /** Local hubId to reject self-reflection probes. */
  localHubId?: string;
  /** Optional clock override for deterministic caching/tests. */
  now?: () => number;
  /** Optional peer address discovery override for tests. */
  discoverAddresses?: () => Promise<string[]>;
  /** Optional peer authentication probe override for tests. */
  probePeer?: (base: string) => Promise<boolean>;
}

export async function isClusterPeer(
  base: string,
  clusterId: string,
  clusterKey?: string,
  options?: PeerResolverOptions
): Promise<boolean> {
  const requireProof = options?.requireProof === true;
  if (requireProof && (!clusterKey || !clusterId)) {
    return false;
  }

  const responderHostPort = normalizeUrlHostPort(base);
  if (!responderHostPort) {
    return false;
  }

  const nonce = clusterKey ? randomBytes(16).toString("base64url") : "";
  const url = nonce ? `${base}/health?nonce=${encodeURIComponent(nonce)}` : `${base}/health`;
  const res = await httpRequestBuffer(url, "GET", 16 * 1024, 900);
  if (!res || res.status !== 200) return false;

  try {
    const body = JSON.parse(res.body.toString("utf8"));
    const basicOk =
      body?.ok === true &&
      body?.service === "nomsod-peer" &&
      body?.clusterId === clusterId;
    if (!basicOk) return false;

    if (options?.localHubId && body?.hubId === options.localHubId) {
      return false;
    }

    const proof = String(res.headers["x-nomsod-peer-proof"] || "").trim();
    if (requireProof || proof) {
      if (!clusterKey || !proof) return false;
      return verifyPeerHealthProof(
        clusterId,
        clusterKey,
        nonce,
        responderHostPort,
        res.body,
        proof
      );
    }

    return true;
  } catch {
    return false;
  }
}

const MAX_RECENT_PEER_RETENTION_MS = 600_000;
const DEFAULT_RECENT_PEER_MAX_AGE_MS = 180_000;

export type DistributionPeerResolver = (() => Promise<string[]>) & {
  invalidate: () => void;
  /** Return peer URLs that passed verification within maxAgeMs (even if briefly restarting). */
  getRecentPeers: (maxAgeMs?: number) => string[];
};

export function createDistributionPeerResolver(
  peerPort: number,
  clusterId: string,
  cacheMs = 5_000,
  clusterKey?: string,
  options?: PeerResolverOptions
): DistributionPeerResolver {
  const now = options?.now ?? (() => Date.now());
  const discoverAddresses = options?.discoverAddresses ?? discoverTailscalePeerAddresses;
  const probePeer =
    options?.probePeer ?? ((base: string) => isClusterPeer(base, clusterId, clusterKey, options));
  let cached: string[] = [];
  let validUntil = 0;
  let refreshing: Promise<string[]> | undefined;
  const recentlySeen = new Map<string, number>();

  const resolver = (async () => {
    if (now() < validUntil) return cached;
    if (refreshing) return refreshing;

    refreshing = (async () => {
      if (options?.requireProof && (!clusterKey || !clusterId)) {
        cached = [];
        recentlySeen.clear();
        validUntil = now() + cacheMs;
        return cached;
      }

      const bases = (await discoverAddresses()).map(
        address => "http://" + address + ":" + peerPort
      );

      const checks = await Promise.all(
        bases.map(async base => ((await probePeer(base)) ? base : undefined))
      );

      const verified = checks.filter((value): value is string => !!value);
      const seenAt = now();
      for (const [base, ts] of recentlySeen) {
        if (seenAt - ts > MAX_RECENT_PEER_RETENTION_MS) {
          recentlySeen.delete(base);
        }
      }
      for (const base of verified) {
        recentlySeen.set(base, seenAt);
      }

      cached = verified;
      validUntil = seenAt + cacheMs;
      return cached;
    })().finally(() => {
      refreshing = undefined;
    });

    return refreshing;
  }) as DistributionPeerResolver;

  resolver.invalidate = () => {
    validUntil = 0;
  };

  resolver.getRecentPeers = (maxAgeMs = DEFAULT_RECENT_PEER_MAX_AGE_MS): string[] => {
    if (options?.requireProof && (!clusterKey || !clusterId)) {
      return [];
    }
    const clampedAge = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 0;
    const cutoff = now() - clampedAge;
    const result: string[] = [];
    for (const [base, ts] of recentlySeen) {
      if (ts >= cutoff) {
        result.push(base);
      }
    }
    return result.sort();
  };

  return resolver;
}

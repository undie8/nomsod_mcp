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

export type DistributionPeerResolver = (() => Promise<string[]>) & {
  invalidate: () => void;
};

export function createDistributionPeerResolver(
  peerPort: number,
  clusterId: string,
  cacheMs = 5_000,
  clusterKey?: string,
  options?: PeerResolverOptions
): DistributionPeerResolver {
  let cached: string[] = [];
  let validUntil = 0;
  let refreshing: Promise<string[]> | undefined;

  const resolver = (async () => {
    if (Date.now() < validUntil) return cached;
    if (refreshing) return refreshing;

    refreshing = (async () => {
      if (options?.requireProof && (!clusterKey || !clusterId)) {
        cached = [];
        validUntil = Date.now() + cacheMs;
        return cached;
      }

      const bases = (await discoverTailscalePeerAddresses()).map(
        address => "http://" + address + ":" + peerPort
      );

      const checks = await Promise.all(
        bases.map(async base =>
          (await isClusterPeer(base, clusterId, clusterKey, options)) ? base : undefined
        )
      );

      cached = checks.filter((value): value is string => !!value);
      validUntil = Date.now() + cacheMs;
      return cached;
    })().finally(() => {
      refreshing = undefined;
    });

    return refreshing;
  }) as DistributionPeerResolver;

  resolver.invalidate = () => {
    validUntil = 0;
  };

  return resolver;
}

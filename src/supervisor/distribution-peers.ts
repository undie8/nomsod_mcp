import http from "node:http";
import { discoverTailscalePeerAddresses } from "../shared/tailscale-cli.js";

async function isClusterPeer(base: string, clusterId: string): Promise<boolean> {
  return new Promise(resolve => {
    const req = http.get(base + "/health", { timeout: 900 }, res => {
      const chunks: Buffer[] = [];
      let size = 0;

      res.on("data", chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size <= 16 * 1024) chunks.push(buffer);
      });

      res.on("end", () => {
        if (res.statusCode !== 200 || size > 16 * 1024) {
          resolve(false);
          return;
        }

        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(
            body?.ok === true &&
            body?.service === "nomsod-peer" &&
            body?.clusterId === clusterId
          );
        } catch {
          resolve(false);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

export function createDistributionPeerResolver(
  peerPort: number,
  clusterId: string,
  cacheMs = 5_000
): () => Promise<string[]> {
  let cached: string[] = [];
  let validUntil = 0;
  let refreshing: Promise<string[]> | undefined;

  return async () => {
    if (Date.now() < validUntil) return cached;
    if (refreshing) return refreshing;

    refreshing = (async () => {
      const bases = (await discoverTailscalePeerAddresses()).map(
        address => "http://" + address + ":" + peerPort
      );

      const checks = await Promise.all(
        bases.map(async base => ((await isClusterPeer(base, clusterId)) ? base : undefined))
      );

      cached = checks.filter((value): value is string => !!value);
      validUntil = Date.now() + cacheMs;
      return cached;
    })().finally(() => {
      refreshing = undefined;
    });

    return refreshing;
  };
}

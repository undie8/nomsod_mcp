import { URL } from "node:url";

export function isFallbackGatewayUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "wss:";
  } catch {
    return false;
  }
}

export function isLoopbackGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname === "::1" ||
      url.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export function hasConnectedPrimaryGateway(urls: Iterable<string>): boolean {
  for (const url of urls) {
    if (!isFallbackGatewayUrl(url)) return true;
  }
  return false;
}

/** True when a connected local/peer route already reaches this hub. */
export function isHubCoveredByPrimary(
  hubId: string,
  connectedGateways: Iterable<string>,
  hubIdByUrl?: ReadonlyMap<string, string>
): boolean {
  if (!hubId) return false;
  for (const connectedUrl of connectedGateways) {
    if (isFallbackGatewayUrl(connectedUrl)) continue;
    if (hubIdByUrl?.get(connectedUrl) === hubId) return true;
  }
  return false;
}

/**
 * Park the public route only when it is known to reach a hub that a primary route
 * already covers. With several tunnel connectors the public hostname can land on a
 * different hub per socket, so an unknown hub must be probed, never assumed.
 */
export function shouldParkFallbackGateway(
  fallbackUrl: string,
  connectedGateways: Iterable<string>,
  hubIdByUrl?: ReadonlyMap<string, string>
): boolean {
  if (!isFallbackGatewayUrl(fallbackUrl)) return false;
  const fallbackHubId = hubIdByUrl?.get(fallbackUrl);
  if (!fallbackHubId) return false;
  return isHubCoveredByPrimary(fallbackHubId, connectedGateways, hubIdByUrl);
}

export type FallbackProbeDecision = "hello" | "covered" | "legacy-park";

/**
 * Decide what a freshly opened public socket does before sending hello.
 * Sending hello to a covered hub would supersede the primary socket on that hub.
 */
export function decideFallbackProbe(
  announcedHubId: string | undefined,
  connectedGateways: Iterable<string>,
  hubIdByUrl?: ReadonlyMap<string, string>
): FallbackProbeDecision {
  if (announcedHubId) {
    return isHubCoveredByPrimary(announcedHubId, connectedGateways, hubIdByUrl) ? "covered" : "hello";
  }
  // Hub predates the announce message: keep the previous conservative behaviour.
  return hasConnectedPrimaryGateway(connectedGateways) ? "legacy-park" : "hello";
}

/**
 * Resolve initial agent gateway targets. On dual-role nodes (Both/Supervisor or unset),
 * always include the local loopback hub alongside configured gateways. On explicit
 * Agent-only nodes with configured endpoints, skip injecting loopback to avoid endless
 * ECONNREFUSED reconnect logs against a disabled local gateway.
 */
export function resolveInitialGatewayUrls(
  localGatewayUrl: string,
  configuredGatewayUrls: readonly string[],
  installRole?: string
): string[] {
  const cleaned = configuredGatewayUrls.map(url => url.trim()).filter(Boolean);
  if (installRole?.trim().toLowerCase() === "agent" && cleaned.length > 0) {
    return Array.from(new Set(cleaned));
  }
  return Array.from(new Set([localGatewayUrl, ...cleaned]));
}

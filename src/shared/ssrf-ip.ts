import net from "node:net";

/**
 * Extracts an embedded IPv4 address from an IPv4-mapped IPv6 literal
 * (supports both dotted `::ffff:127.0.0.1` and hex-pair `::ffff:7f00:1` forms).
 */
export function extractMappedIpv4(rawHost: string): string | null {
  let ip = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (!ip.startsWith("::ffff:")) return null;
  const mapped = ip.slice(7);
  if (net.isIPv4(mapped)) return mapped;
  const hexPair = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

/**
 * Returns true if the normalized IPv6 address belongs to a transition or
 * tunneling range that can smuggle internal/metadata IPv4 targets:
 * - NAT64 well-known prefix (`64:ff9b::/96` and `64:ff9b:1::/48`)
 * - 6to4 (`2002::/16`)
 * - Teredo (`2001:0::/32` / `2001::/32`)
 * - Deprecated IPv4-compatible IPv6 (`::/96`, excluding `::` and `::1`)
 */
export function isBlockedTransitionIpv6(rawHost: string): boolean {
  let ip = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (net.isIPv6(ip) === false && !ip.includes(":")) return false;
  if (ip === "::" || ip === "::1") return false;
  if (ip.startsWith("64:ff9b:")) return true; // NAT64 (RFC 6052 / RFC 8215)
  if (ip.startsWith("2002:")) return true; // 6to4 (RFC 3056)
  if (ip.startsWith("2001:0:") || ip.startsWith("2001::") || ip.startsWith("2001:0000:")) {
    return true; // Teredo (RFC 4380)
  }
  if (/^::\d+\.\d+\.\d+\.\d+$/.test(ip)) return true; // IPv4-compatible dotted
  if (/^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(ip)) return true; // IPv4-compatible hex-pair
  if (/^(?:0{1,4}:){6}(?:\d+\.\d+\.\d+\.\d+|[0-9a-f]{1,4}:[0-9a-f]{1,4})$/i.test(ip)) return true;
  return false;
}

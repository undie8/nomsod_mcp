import net from "node:net";

function stripHostFormatting(rawHost: string): string {
  let ip = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  return ip;
}

/**
 * Parses a valid IPv6 literal (including mixed dotted-quad tails and non-canonical
 * leading-zero hextets) into 8 numeric 16-bit groups, or returns null if invalid.
 */
function parseIpv6Groups(rawIp: string): number[] | null {
  if (!rawIp.includes(":")) return null;
  let ip = rawIp;
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!net.isIPv4(tail)) return null;
    const octets = tail.split(".").map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 2) {
    const left = parsePart(doubleColonParts[0]!);
    const right = parsePart(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const groups = parsePart(ip);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Extracts an embedded IPv4 address from an IPv4-mapped IPv6 literal
 * (supports dotted `::ffff:127.0.0.1`, hex-pair `::ffff:7f00:1`, and expanded/leading-zero forms).
 */
export function extractMappedIpv4(rawHost: string): string | null {
  const ip = stripHostFormatting(rawHost);
  const groups = parseIpv6Groups(ip);
  if (!groups) return null;
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return groupsToIpv4(groups[6]!, groups[7]!);
  }
  return null;
}

/**
 * Returns true if the IPv6 literal (canonical or expanded/leading-zero) represents
 * the IPv6 loopback address `::1`.
 */
export function isIpv6Loopback(rawHost: string): boolean {
  const groups = parseIpv6Groups(stripHostFormatting(rawHost));
  if (!groups) return false;
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  );
}

/**
 * Returns true if the IPv6 literal (canonical or expanded/leading-zero) represents
 * the unspecified IPv6 address `::`.
 */
export function isIpv6Unspecified(rawHost: string): boolean {
  const groups = parseIpv6Groups(stripHostFormatting(rawHost));
  if (!groups) return false;
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0
  );
}

/**
 * Returns true if the IPv6 address (in canonical or non-canonical form) belongs to a
 * transition or tunneling range that can smuggle internal/metadata IPv4 targets:
 * - NAT64 well-known & local-use prefixes (`64:ff9b::/96` and `64:ff9b:1::/48`)
 * - 6to4 (`2002::/16`)
 * - Teredo (`2001:0::/32`)
 * - Deprecated IPv4-compatible IPv6 (`::/96`, excluding `::` and `::1`)
 */
export function isBlockedTransitionIpv6(rawHost: string): boolean {
  const ip = stripHostFormatting(rawHost);
  const groups = parseIpv6Groups(ip);
  if (!groups) return false;

  const isAllZeroPrefix6 =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;

  // Exclude unspecified (::) and loopback (::1) — handled by standard loopback/unspecified checks
  if (isAllZeroPrefix6 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
    return false;
  }

  // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true;
  // 6to4 (2002::/16)
  if (groups[0] === 0x2002) return true;
  // Teredo (2001:0000::/32)
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;
  // Deprecated IPv4-compatible IPv6 (::/96, excluding :: and ::1)
  if (isAllZeroPrefix6) return true;

  return false;
}

/**
 * Returns true if the IPv6 literal belongs to the link-local range `fe80::/10`.
 */
export function isIpv6LinkLocal(rawHost: string): boolean {
  const groups = parseIpv6Groups(stripHostFormatting(rawHost));
  if (!groups) return false;
  return (groups[0]! & 0xffc0) === 0xfe80;
}

/**
 * Returns true if the IPv6 literal belongs to the Unique Local Address range `fc00::/7`
 * (including AWS EC2 IMDSv2 `fd00:ec2::254`).
 */
export function isIpv6UniqueLocal(rawHost: string): boolean {
  const groups = parseIpv6Groups(stripHostFormatting(rawHost));
  if (!groups) return false;
  return (groups[0]! & 0xfe00) === 0xfc00;
}

/**
 * Returns true if the IPv6 literal belongs to the multicast range `ff00::/8`.
 */
export function isIpv6Multicast(rawHost: string): boolean {
  const groups = parseIpv6Groups(stripHostFormatting(rawHost));
  if (!groups) return false;
  return (groups[0]! & 0xff00) === 0xff00;
}

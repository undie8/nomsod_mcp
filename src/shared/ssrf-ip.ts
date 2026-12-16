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

function parseIpv4Octets(rawIp: string): number[] | null {
  if (!net.isIPv4(rawIp)) return null;
  const octets = rawIp.split(".").map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return octets;
}

/**
 * Returns true if an IPv4 literal is in the link-local range `169.254.0.0/16`
 * (AWS/GCP/Azure IMDS `169.254.169.254`, ECS `169.254.170.2`) or Alibaba Cloud
 * metadata IP `100.100.100.200`.
 */
export function isIpv4LinkLocalOrMetadata(rawHost: string): boolean {
  const octets = parseIpv4Octets(stripHostFormatting(rawHost));
  if (!octets) return false;
  if (octets[0] === 169 && octets[1] === 254) return true;
  if (octets[0] === 100 && octets[1] === 100 && octets[2] === 100 && octets[3] === 200) return true;
  return false;
}

/**
 * Returns true if an IPv4 literal belongs to a loopback, private (RFC 1918),
 * CGNAT (`100.64.0.0/10`), link-local, unspecified (`0.0.0.0/8`), multicast, or reserved range.
 */
export function isIpv4PrivateOrLoopback(rawHost: string): boolean {
  const octets = parseIpv4Octets(stripHostFormatting(rawHost));
  if (!octets) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isAwsIpv6Metadata(rawHost: string): boolean {
  const groups = parseIpv6Groups(stripHostFormatting(rawHost));
  if (!groups) return false;
  return (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  );
}

const CLOUD_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.aws.internal",
  "metadata.azure.internal",
  "instance-data"
]);

export type SsrfHostClassification = {
  kind: "metadata" | "private" | "public";
  reason?: string;
};

/**
 * Classifies a URL hostname/IP literal for SSRF protection:
 * - `"metadata"`: cloud instance metadata endpoints, link-local ranges (`169.254.0.0/16`, `fe80::/10`),
 *   or IPv6 transition/tunneling prefixes that can smuggle metadata targets (always blocked).
 * - `"private"`: loopback (`localhost`, `127.0.0.0/8`, `::1`), RFC 1918/CGNAT, ULA (`fc00::/7`),
 *   or local hostnames (`*.localhost`, `*.local`, `*.internal`) (blocked when private net is disallowed).
 * - `"public"`: public hostname or public IP literal.
 */
function parseNonCanonicalIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null;
  }
  return null;
}

/**
 * Normalizes canonical or non-canonical IPv4 literals (single 32-bit integer, hex `0x...`,
 * octal `0...`, or 2/3/4-part dotted forms per WHATWG URL / inet_aton) into dotted-quad `a.b.c.d`.
 */
export function normalizeNonCanonicalIpv4(rawHost: string): string | null {
  const host = stripHostFormatting(rawHost);
  if (!host || host.includes(":")) return null;
  if (net.isIPv4(host)) return host;
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    const parsed = parseNonCanonicalIpv4Part(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i]! > 255) return null;
  }
  const last = nums[nums.length - 1]!;
  const maxLast = 256 ** (5 - nums.length) - 1;
  if (last > maxLast) return null;

  let ipv4Int = last;
  for (let i = 0; i < nums.length - 1; i++) {
    ipv4Int += nums[i]! * 256 ** (3 - i);
  }
  const a = (ipv4Int >>> 24) & 0xff;
  const b = (ipv4Int >>> 16) & 0xff;
  const c = (ipv4Int >>> 8) & 0xff;
  const d = ipv4Int & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

export function classifySsrfHost(rawHost: string): SsrfHostClassification {
  const host = stripHostFormatting(rawHost);
  if (!host) return { kind: "private", reason: "empty hostname" };

  if (CLOUD_METADATA_HOSTS.has(host) || host.endsWith(".metadata.google.internal")) {
    return { kind: "metadata", reason: `cloud metadata host ${host}` };
  }

  const normalizedV4 = normalizeNonCanonicalIpv4(host);
  if (normalizedV4) {
    if (isIpv4LinkLocalOrMetadata(normalizedV4)) {
      return { kind: "metadata", reason: `link-local/metadata IPv4 ${normalizedV4}` };
    }
    if (isIpv4PrivateOrLoopback(normalizedV4)) {
      return { kind: "private", reason: `private/loopback IPv4 ${normalizedV4}` };
    }
    return { kind: "public" };
  }

  if (host.includes(":")) {
    const mappedV4 = extractMappedIpv4(host);
    if (mappedV4) {
      if (isIpv4LinkLocalOrMetadata(mappedV4)) {
        return { kind: "metadata", reason: `IPv4-mapped metadata IP ${mappedV4}` };
      }
      if (isIpv4PrivateOrLoopback(mappedV4)) {
        return { kind: "private", reason: `IPv4-mapped private/loopback IP ${mappedV4}` };
      }
      return { kind: "public" };
    }
    if (isAwsIpv6Metadata(host)) {
      return { kind: "metadata", reason: "AWS IPv6 IMDS endpoint" };
    }
    if (isIpv6LinkLocal(host)) {
      return { kind: "metadata", reason: "IPv6 link-local range fe80::/10" };
    }
    if (isBlockedTransitionIpv6(host)) {
      return { kind: "metadata", reason: "IPv6 transition/tunneling prefix" };
    }
    if (isIpv6Loopback(host) || isIpv6Unspecified(host) || isIpv6UniqueLocal(host) || isIpv6Multicast(host)) {
      return { kind: "private", reason: `private/loopback IPv6 ${host}` };
    }
    return { kind: "public" };
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { kind: "private", reason: `local hostname ${host}` };
  }

  return { kind: "public" };
}

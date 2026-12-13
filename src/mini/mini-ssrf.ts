import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { URL } from "node:url";
import { MiniRelayTestResultSchema, type MiniRelayTestResult } from "../shared/mini-contracts.js";
import {
  extractMappedIpv4,
  isBlockedTransitionIpv6,
  isIpv6LinkLocal,
  isIpv6Loopback,
  isIpv6Multicast,
  isIpv6UniqueLocal,
  isIpv6Unspecified
} from "../shared/ssrf-ip.js";
import { redactMiniSecrets } from "./audit-log.js";

export const MINI_HTTP_DEFAULT_TIMEOUT_MS = 10_000;
export const MINI_HTTP_MAX_TIMEOUT_MS = 30_000;
export const MINI_HTTP_MAX_RESPONSE_BYTES = 1_048_576;

export type MiniDnsLookup = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

export interface PinnedMiniTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export class MiniSsrfError extends Error {
  readonly code: string;
  readonly httpStatus: 400 | 403 | 502 | 504;

  constructor(code: string, message: string, httpStatus: 400 | 403 | 502 | 504) {
    super(message);
    this.name = "MiniSsrfError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  return host;
}

function parseIpv4Uint32(ip: string): number | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0]! << 24) >>> 0) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function inIpv4Cidr(ipNum: number, baseNum: number, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 unspecified
  [0x0a000000, 8], // 10.0.0.0/8 RFC 1918
  [0x64400000, 10], // 100.64.0.0/10 shared CGNAT / Tailscale
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local / IMDS
  [0xac100000, 12], // 172.16.0.0/12 RFC 1918 / Docker bridges
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc0a80000, 16], // 192.168.0.0/16 RFC 1918 / LAN / NAS
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4] // 240.0.0.0/4 reserved / broadcast
];

function isIpv6DocOrSiteLocal(ip: string): boolean {
  const lower = ip.toLowerCase();
  return lower.startsWith("2001:db8:") || lower.startsWith("2001:0db8:") || /^fe[c-f][0-9a-f]:/.test(lower);
}

/**
 * Unconditionally blocks non-public IPv4 and IPv6 ranges for tenant-influenced outbound
 * HTTPS calls inside `nomsod-mini` (RFC 1918, Tailscale CGNAT/ULA, loopback, link-local,
 * IPv6 ULA, unspecified, IPv4-mapped IPv6, NAT64/transition ranges, multicast, and extra host IPs).
 */
export function isBlockedMiniIp(
  rawIp: string,
  extraBlockedIps?: ReadonlySet<string>
): boolean {
  const ip = normalizeHost(rawIp);
  if (!ip) return true;
  if (extraBlockedIps && extraBlockedIps.has(ip)) return true;

  const mappedIpv4 = extractMappedIpv4(ip);
  if (mappedIpv4) {
    return isBlockedMiniIp(mappedIpv4, extraBlockedIps);
  }

  const ipv4Num = parseIpv4Uint32(ip);
  if (ipv4Num !== null) {
    return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(ipv4Num, base, prefix));
  }

  if (net.isIPv6(ip)) {
    return (
      isIpv6Unspecified(ip) ||
      isIpv6Loopback(ip) ||
      isIpv6LinkLocal(ip) ||
      isIpv6UniqueLocal(ip) ||
      isIpv6Multicast(ip) ||
      isBlockedTransitionIpv6(ip) ||
      isIpv6DocOrSiteLocal(ip)
    );
  }

  return true;
}

function isBlockedHostnameLabel(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata" ||
    host.startsWith("metadata.") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  );
}

export function assertSafeMiniHttpsUrl(
  rawUrl: string,
  label = "outbound URL",
  extraBlockedIps?: ReadonlySet<string>
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new MiniSsrfError("invalid_url", `Invalid ${label}`, 400);
  }
  if (parsed.protocol !== "https:") {
    throw new MiniSsrfError("protocol_forbidden", `${label} must use https://`, 403);
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new MiniSsrfError("port_forbidden", `${label} must use port 443`, 403);
  }
  if (parsed.username || parsed.password) {
    throw new MiniSsrfError("userinfo_forbidden", `${label} must not embed credentials`, 400);
  }
  const host = normalizeHost(parsed.hostname);
  if (!host || isBlockedHostnameLabel(host)) {
    throw new MiniSsrfError("host_forbidden", `Refusing to reach blocked host for ${label}`, 403);
  }
  if (net.isIP(host) !== 0 && isBlockedMiniIp(host, extraBlockedIps)) {
    throw new MiniSsrfError("ip_forbidden", `Refusing to reach blocked IP for ${label}`, 403);
  }
  return parsed;
}

export async function resolveAndPinMiniHttpsUrl(
  rawUrl: string,
  options?: {
    label?: string;
    lookupHost?: MiniDnsLookup;
    extraBlockedIps?: ReadonlySet<string>;
  }
): Promise<PinnedMiniTarget> {
  const label = options?.label ?? "outbound URL";
  const url = assertSafeMiniHttpsUrl(rawUrl, label, options?.extraBlockedIps);
  const host = normalizeHost(url.hostname);
  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url, address: host, family: literalFamily };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = options?.lookupHost
      ? await options.lookupHost(host)
      : await dns.lookup(host, { all: true });
  } catch {
    throw new MiniSsrfError("dns_failed", `DNS resolution failed for ${label}`, 502);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new MiniSsrfError("dns_empty", `DNS returned no addresses for ${label}`, 502);
  }
  for (const record of records) {
    if (isBlockedMiniIp(record.address, options?.extraBlockedIps)) {
      throw new MiniSsrfError("ip_forbidden", `Resolved IP for ${label} is blocked`, 403);
    }
  }
  const first = records[0]!;
  return {
    url,
    address: normalizeHost(first.address),
    family: first.family === 6 ? 6 : 4
  };
}

export async function sendMiniPinnedHttps(params: {
  rawUrl: string;
  method?: "GET" | "POST" | "PUT" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  label?: string;
  lookupHost?: MiniDnsLookup;
  extraBlockedIps?: ReadonlySet<string>;
}): Promise<{ status: number; ok: boolean; body: Buffer }> {
  const target = await resolveAndPinMiniHttpsUrl(params.rawUrl, {
    label: params.label,
    lookupHost: params.lookupHost,
    extraBlockedIps: params.extraBlockedIps
  });
  const method = params.method ?? "GET";
  const payload = params.body !== undefined ? Buffer.from(params.body, "utf8") : undefined;
  const reqHeaders: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    const lower = k.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "host") {
      continue;
    }
    reqHeaders[k] = v;
  }
  if (payload !== undefined) {
    reqHeaders["content-length"] = payload.byteLength;
  }

  const timeoutMs = Math.max(
    1_000,
    Math.min(MINI_HTTP_MAX_TIMEOUT_MS, Math.trunc(params.timeoutMs ?? MINI_HTTP_DEFAULT_TIMEOUT_MS))
  );
  const maxBytes = Math.max(
    1,
    Math.min(MINI_HTTP_MAX_RESPONSE_BYTES, Math.trunc(params.maxResponseBytes ?? MINI_HTTP_MAX_RESPONSE_BYTES))
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, value?: { status: number; ok: boolean; body: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };

    const req = https.request(
      {
        protocol: "https:",
        hostname: target.url.hostname,
        port: 443,
        path: `${target.url.pathname}${target.url.search}`,
        method,
        headers: reqHeaders,
        servername: target.url.hostname,
        rejectUnauthorized: true,
        lookup: ((_hostname: string, options: unknown, cb?: (...args: unknown[]) => void) => {
          const callback =
            typeof options === "function" ? (options as (...args: unknown[]) => void) : cb;
          if (typeof callback !== "function") return;
          if (options && typeof options === "object" && (options as { all?: boolean }).all) {
            callback(null, [{ address: target.address, family: target.family }]);
          } else {
            callback(null, target.address, target.family);
          }
        }) as https.RequestOptions["lookup"]
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(new MiniSsrfError("redirect_forbidden", "Outbound HTTP redirects are disabled", 403));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            finish(
              new MiniSsrfError(
                "response_too_large",
                `Outbound response exceeded ${maxBytes} bytes`,
                502
              )
            );
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish(null, {
            status,
            ok: status >= 200 && status < 300,
            body: Buffer.concat(chunks, total)
          });
        });
        res.on("aborted", () => {
          finish(new MiniSsrfError("response_aborted", "Outbound response aborted", 502));
        });
        res.on("error", err => {
          finish(new MiniSsrfError("network_error", redactMiniSecrets(err.message), 502));
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new MiniSsrfError("timeout", `Outbound request timed out after ${timeoutMs}ms`, 504));
    }, timeoutMs);
    timer.unref();

    req.on("error", err => {
      if (err instanceof MiniSsrfError) {
        finish(err);
      } else {
        finish(new MiniSsrfError("network_error", redactMiniSecrets(err.message), 502));
      }
    });
    if (payload !== undefined) {
      req.end(payload);
    } else {
      req.end();
    }
  });
}

/**
 * Safe relay connectivity probe returning strictly `{ ok, httpStatus?, errorClass?, latencyMs }`
 * with zero raw response headers or body content.
 */
export async function testMiniRelayEndpoint(
  rawUrl: string,
  options?: {
    method?: "POST" | "PUT" | "HEAD";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    lookupHost?: MiniDnsLookup;
    extraBlockedIps?: ReadonlySet<string>;
    now?: () => number;
  }
): Promise<MiniRelayTestResult> {
  const now = options?.now ?? (() => Date.now());
  const started = now();
  try {
    const resp = await sendMiniPinnedHttps({
      rawUrl,
      method: options?.method ?? "POST",
      headers: options?.headers,
      body: options?.body,
      timeoutMs: options?.timeoutMs ?? MINI_HTTP_DEFAULT_TIMEOUT_MS,
      maxResponseBytes: 64 * 1024,
      label: "relay",
      lookupHost: options?.lookupHost,
      extraBlockedIps: options?.extraBlockedIps
    });
    const latencyMs = Math.max(0, Math.trunc(now() - started));
    return MiniRelayTestResultSchema.parse({
      ok: resp.ok,
      ...(resp.status >= 100 && resp.status <= 599 ? { httpStatus: resp.status } : {}),
      ...(!resp.ok ? { errorClass: "http_error" } : {}),
      latencyMs
    });
  } catch (err) {
    const latencyMs = Math.max(0, Math.trunc(now() - started));
    const errorClass = err instanceof MiniSsrfError ? err.code : "network_error";
    return MiniRelayTestResultSchema.parse({
      ok: false,
      errorClass: errorClass.slice(0, 64),
      latencyMs
    });
  }
}

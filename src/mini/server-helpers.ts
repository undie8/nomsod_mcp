import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { RawData } from "ws";
import { z } from "zod";
import { createToolAuditLogger } from "../gateway/audit-log.js";
import { CoordinationStore } from "../supervisor/coordination-store.js";
import { ClusterMemoryStore } from "../supervisor/memory-store.js";
import { ClusterProfileStore } from "../supervisor/profile-store.js";
import { ClusterSessionStore } from "../supervisor/session-store.js";
import { ClusterUpstreamMcpStore } from "../supervisor/upstream-mcp-store.js";
import { applyMiniSecurityHeaders } from "./mini-oauth-helpers.js";
import type { StorageQuotaLedger } from "./storage-quota.js";

const RATE_WINDOW_MS = 60_000;
export const MAX_RATE_LIMIT_BUCKETS = 16_384;
const RATE_LIMIT_SWEEP_INTERVAL_MS = 5_000;

const MINI_ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "assets");
const miniIconCache = new Map<string, Buffer | null>();

export function readMiniIconAsset(filename: string): Buffer | null {
  if (miniIconCache.has(filename)) {
    return miniIconCache.get(filename) ?? null;
  }
  const candidates = [
    path.join(MINI_ASSETS_DIR, filename),
    path.resolve(process.cwd(), "assets", filename)
  ];
  for (const candidate of candidates) {
    try {
      const buf = fs.readFileSync(candidate);
      miniIconCache.set(filename, buf);
      return buf;
    } catch {
      // Try next candidate.
    }
  }
  miniIconCache.set(filename, null);
  return null;
}

const DISABLED_MINI_ROUTE_RES: readonly RegExp[] = [
  /^\/workers(?:\/|$)/i,
  /(?:^|\/)(?:ssh-mesh|ssh-targets)(?:\/|$)/i,
  /(?:^|\/)support(?:\/|$)/i,
  /(?:^|\/)cluster\/sync-repos(?:\/|$)/i,
  /(?:^|\/)incidents\/archive(?:\/|$)/i
];

export const AgentHelloSchema = z
  .object({
    type: z.literal("hello"),
    token: z.string().min(8).max(256).optional(),
    agentVersion: z.string().min(1).max(64),
    protocolVersion: z.number().int().min(1).max(100)
  })
  .strict();

export class FixedWindowRateLimiter {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();
  private lastSweepAtMs = 0;

  constructor(
    maxPerWindow: number,
    windowMs = RATE_WINDOW_MS,
    maxBuckets = MAX_RATE_LIMIT_BUCKETS
  ) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.maxBuckets = Math.max(1, Math.trunc(maxBuckets));
  }

  get size(): number {
    return this.buckets.size;
  }

  allow(key: string, nowMs: number): boolean {
    if (
      this.buckets.size > 4_096 &&
      nowMs - this.lastSweepAtMs >= RATE_LIMIT_SWEEP_INTERVAL_MS
    ) {
      this.sweepExpired(nowMs);
    }
    const existing = this.buckets.get(key);
    if (!existing || nowMs >= existing.resetAtMs) {
      if (existing) {
        this.buckets.delete(key);
      } else if (this.buckets.size >= this.maxBuckets) {
        if (nowMs - this.lastSweepAtMs >= RATE_LIMIT_SWEEP_INTERVAL_MS) {
          this.sweepExpired(nowMs);
        }
        while (this.buckets.size >= this.maxBuckets) {
          const oldest = this.buckets.keys().next().value;
          if (oldest === undefined) break;
          this.buckets.delete(oldest);
        }
      }
      this.buckets.set(key, { count: 1, resetAtMs: nowMs + this.windowMs });
      return true;
    }
    if (existing.count >= this.maxPerWindow) return false;
    existing.count += 1;
    return true;
  }

  private sweepExpired(nowMs: number): void {
    this.lastSweepAtMs = nowMs;
    for (const [k, v] of this.buckets.entries()) {
      if (nowMs >= v.resetAtMs) this.buckets.delete(k);
    }
  }
}

export function sendMiniJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  applyMiniSecurityHeaders(res);
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

export function writeRawUpgradeReject(
  socket: Duplex,
  status: number,
  reasonPhrase: string,
  extraHeaders?: Record<string, string>
): void {
  const lines = [
    `HTTP/1.1 ${status} ${reasonPhrase}`,
    "Connection: close",
    "Cache-Control: private, no-store",
    "X-Content-Type-Options: nosniff"
  ];
  for (const [k, v] of Object.entries(extraHeaders ?? {})) {
    lines.push(`${k}: ${v}`);
  }
  lines.push("", "");
  try {
    socket.write(lines.join("\r\n"));
  } finally {
    socket.destroy();
  }
}

export function parseRequestHostname(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(0, end + 1) : "";
  }
  const colon = trimmed.indexOf(":");
  return colon > 0 ? trimmed.slice(0, colon) : trimmed;
}

export function isDisabledMiniRoute(pathname: string): boolean {
  return DISABLED_MINI_ROUTE_RES.some(re => re.test(pathname));
}

export async function readJsonLimited(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
}

export function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.byteLength, 0);
  return data.byteLength;
}

export function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function isTrustedProxyIp(raw: string | undefined): boolean {
  if (!raw) return false;
  const ip = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (ip === "::1" || ip === "127.0.0.1" || ip.startsWith("127.")) return true;
  // Docker bridge subnet (e.g. br-nomsod-mini for cloudflared sidecar).
  if (ip.startsWith("172.")) {
    const second = Number.parseInt(ip.split(".")[1] ?? "", 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function getClientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (isTrustedProxyIp(remote)) {
    const cfHeader = req.headers["cf-connecting-ip"];
    const candidate = Array.isArray(cfHeader) ? cfHeader[0] : cfHeader;
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (isIP(trimmed) !== 0) {
        return trimmed;
      }
    }
  }
  return remote;
}

export async function openMiniTenantBundle(
  clusterId: string,
  rootDir: string,
  quotaLedger: StorageQuotaLedger,
  now: () => number
) {
  await quotaLedger.hydrateCluster(clusterId, { cleanupOrphanTmp: true });
  const silentLog = (): void => undefined;
  const profileStore = new ClusterProfileStore({
    rootDir,
    nodeName: clusterId,
    clusterId,
    profileDir: path.join(rootDir, "profile"),
    now,
    log: silentLog
  });
  const sessionStore = new ClusterSessionStore({
    rootDir,
    nodeName: clusterId,
    clusterId,
    sessionsDir: path.join(rootDir, "sessions"),
    now,
    log: silentLog
  });
  const memoryStore = new ClusterMemoryStore({
    rootDir,
    nodeName: clusterId,
    clusterId,
    memoriesDir: path.join(rootDir, "memories"),
    now,
    log: silentLog
  });
  const upstreamMcpStore = new ClusterUpstreamMcpStore({
    rootDir,
    nodeName: clusterId,
    clusterId,
    storeDir: path.join(rootDir, "upstreams"),
    allowLiteralHeaders: true,
    now,
    log: silentLog
  });
  const coordinationStore = new CoordinationStore({
    stateDir: path.join(rootDir, "coordination"),
    now
  });
  const auditLogger = createToolAuditLogger({
    filePath: path.join(rootDir, "audit", "activity.jsonl")
  });
  return {
    clusterId,
    rootDir,
    profileStore,
    sessionStore,
    memoryStore,
    upstreamMcpStore,
    coordinationStore,
    auditLogger
  };
}

export async function closeMiniTenantBundle(bundle: {
  profileStore: { stop(): Promise<void> };
  sessionStore: { stop(): Promise<void> };
  memoryStore: { stop(): Promise<void> };
  upstreamMcpStore: { stop(): Promise<void> };
  auditLogger: { flush(): Promise<void> };
}): Promise<void> {
  await Promise.allSettled([
    bundle.profileStore.stop(),
    bundle.sessionStore.stop(),
    bundle.memoryStore.stop(),
    bundle.upstreamMcpStore.stop(),
    bundle.auditLogger.flush()
  ]);
}

import dns from "node:dns/promises";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { URL } from "node:url";
import { readDotEnvFile } from "../bootstrap/env.js";
import {
  assertNoLiteralSecretsInMap,
  isUpstreamToolAllowed,
  resolveEnvPlaceholders,
  sanitizeToolFilterList,
  validateUpstreamMcpId,
  type UpstreamFileBase64Field,
  type UpstreamMcpManifest,
  type UpstreamMcpManifestEntry,
  type UpstreamMcpRecord,
  type UpstreamMcpSaveParams,
  type UpstreamMcpSyncStatus,
  type UpstreamMcpToolDetail,
  type UpstreamMcpToolSummary
} from "../shared/upstream-mcp-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  clipTextSafe,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  getBlockedNomsodInternalPorts,
  httpRequestBuffer,
  isConfirmedMissing,
  isRemoteManifestEntryNewer,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";

export type UpstreamMcpPeerProvider = () => Promise<string[]>;

export interface ClusterUpstreamMcpStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId?: string;
  clusterKey?: string;
  storeDir?: string;
  resolvePeers?: UpstreamMcpPeerProvider;
  syncIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

const MANIFEST_FILENAME = ".upstream-mcps-manifest.json";
const MAX_FILE_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_MCPS = 100;
const MAX_REMOTE_MANIFEST_ENTRIES = 1_000;
const MAX_TOMBSTONES = 500;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isValidRecord(v: unknown, expectedId: string): v is UpstreamMcpRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Partial<UpstreamMcpRecord>;
  return (
    r.version === 1 &&
    r.id === expectedId &&
    typeof r.name === "string" &&
    typeof r.description === "string" &&
    (r.transport === "stdio" || r.transport === "http") &&
    typeof r.enabled === "boolean" &&
    Array.isArray(r.tags) &&
    typeof r.originNode === "string" &&
    typeof r.createdAtMs === "number" &&
    typeof r.updatedAtMs === "number"
  );
}

function isRemoteNewer(
  local: UpstreamMcpManifestEntry | undefined,
  remote: UpstreamMcpManifestEntry
): boolean {
  return isRemoteManifestEntryNewer(local, remote);
}

function sanitizeStringMap(raw: Record<string, string> | undefined, maxEntries = 30): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    if (!key) continue;
    if (++count > maxEntries) break;
    out[key] = clipTextSafe(String(v ?? ""), 512);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const MAX_UPSTREAM_HTTP_RESPONSE_BYTES = 8 * 1024 * 1024;

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(res.headers.get("content-length") || "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {}
    throw new Error(`Upstream MCP HTTP response exceeded ${maxBytes} byte limit.`);
  }
  if (!res.body) {
    const raw = await res.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      throw new Error(`Upstream MCP HTTP response exceeded ${maxBytes} byte limit.`);
    }
    return raw;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Upstream MCP HTTP response exceeded ${maxBytes} byte limit.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseStreamableHttpRpcText(status: number, contentType: string, raw: string): any {
  const ct = contentType.toLowerCase();
  if (status < 200 || status >= 300) {
    throw new Error(`HTTP ${status}: ${raw.slice(0, 300)}`);
  }
  if (ct.includes("application/json")) {
    return JSON.parse(raw);
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("data:")) {
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;
      try {
        return JSON.parse(jsonStr);
      } catch {}
    }
  }
  throw new Error(`Unexpected upstream MCP HTTP response: ${raw.slice(0, 200)}`);
}

export async function postPinnedUpstreamHttp(
  rawUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  pinnedAddress?: { address: string; family: number }
): Promise<{ status: number; contentType: string; sessionId?: string; raw: string }> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  const mod = isHttps ? https : http;
  const payload = Buffer.from(body, "utf8");
  const reqHeaders: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "host") {
      continue;
    }
    reqHeaders[k] = v;
  }
  reqHeaders["content-length"] = payload.byteLength;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, value?: { status: number; contentType: string; sessionId?: string; raw: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };

    const reqOptions: http.RequestOptions = {
      method: "POST",
      headers: reqHeaders,
      ...(pinnedAddress
        ? {
            lookup: ((_hostname: string, options: any, cb: any) => {
              const callback = typeof options === "function" ? options : cb;
              if (options && typeof options === "object" && options.all) {
                callback(null, [{ address: pinnedAddress.address, family: pinnedAddress.family }]);
              } else {
                callback(null, pinnedAddress.address, pinnedAddress.family);
              }
            }) as any
          }
        : {})
    };

    const req = mod.request(parsed, reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        finish(new Error(`Upstream MCP HTTP request redirected (HTTP ${status}), redirects are not allowed.`));
        return;
      }
      const contentLength = Number(res.headers["content-length"] || "");
      if (Number.isFinite(contentLength) && contentLength > MAX_UPSTREAM_HTTP_RESPONSE_BYTES) {
        finish(new Error(`Upstream MCP HTTP response exceeded ${MAX_UPSTREAM_HTTP_RESPONSE_BYTES} byte limit.`));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > MAX_UPSTREAM_HTTP_RESPONSE_BYTES) {
          finish(new Error(`Upstream MCP HTTP response exceeded ${MAX_UPSTREAM_HTTP_RESPONSE_BYTES} byte limit.`));
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      res.on("end", () => {
        const ctHeader = res.headers["content-type"];
        const sidHeader = res.headers["mcp-session-id"];
        finish(null, {
          status,
          contentType: Array.isArray(ctHeader) ? ctHeader.join(", ") : String(ctHeader || ""),
          sessionId: Array.isArray(sidHeader) ? sidHeader[0] : sidHeader,
          raw: Buffer.concat(chunks, total).toString("utf8")
        });
      });
      res.on("aborted", () => {
        finish(new Error("Upstream MCP HTTP response aborted mid-stream."));
      });
      res.on("close", () => {
        if (!res.complete) {
          finish(new Error("Upstream MCP HTTP response closed prematurely before completion."));
        }
      });
      res.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Upstream MCP HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    req.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    req.end(payload);
  });
}

function isSafeUpstreamRecordForIngest(record: UpstreamMcpRecord): boolean {
  try {
    assertNoLiteralSecretsInMap(record.headers, "headers");
    assertNoLiteralSecretsInMap(record.env, "env");
    if (record.transport === "http" && record.url) {
      assertSafeHttpUpstreamUrl(record.url);
    }
    return true;
  } catch {
    return false;
  }
}

function isTailscaleCgnatIp(host: string): boolean {
  const m = host.match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

function isRfc1918Ip(host: string): boolean {
  if (host.startsWith("10.") || host.startsWith("192.168.")) return true;
  const m = host.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 16 && second <= 31;
}

export function getBlockedLoopbackPorts(): Set<number> {
  return getBlockedNomsodInternalPorts();
}

function extractMappedIpv4(host: string): string | null {
  const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted) return dotted[1];
  const hexPair = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function assertSafeHostOrIp(rawHost: string, port: number): void {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const mappedIpv4 = extractMappedIpv4(host);
  if (mappedIpv4) {
    assertSafeHostOrIp(mappedIpv4, port);
    return;
  }
  if (
    host === "0.0.0.0" ||
    host.startsWith("0.") ||
    host === "::" ||
    host === "metadata" ||
    host.startsWith("metadata.") ||
    host === "metadata.google.internal" ||
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    isTailscaleCgnatIp(host)
  ) {
    throw new Error(`Refusing to call blocked internal/metadata host for upstream MCP: ${host}`);
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host.startsWith("127.")
  ) {
    if (getBlockedNomsodInternalPorts().has(port)) {
      throw new Error(`Refusing to call internal Nomsod loopback port (${port}) via HTTP upstream MCP`);
    }
    return;
  }
  if (isRfc1918Ip(host) && getBlockedNomsodInternalPorts().has(port)) {
    throw new Error(`Refusing to call internal Nomsod port (${port}) on private host via HTTP upstream MCP`);
  }
}

export function assertSafeHttpUpstreamUrl(rawUrl: string): void {
  if (process.env.NOMSOD_UPSTREAM_ALLOW_PRIVATE_HOSTS === "true") return;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid HTTP upstream MCP URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported HTTP upstream MCP URL protocol: ${parsed.protocol}`);
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  assertSafeHostOrIp(parsed.hostname, port);
}

export async function assertSafeHttpUpstreamUrlResolved(
  rawUrl: string
): Promise<{ address: string; family: number } | undefined> {
  assertSafeHttpUpstreamUrl(rawUrl);
  if (process.env.NOMSOD_UPSTREAM_ALLOW_PRIVATE_HOSTS === "true") return undefined;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || net.isIP(host) !== 0) {
    return undefined;
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Refusing to call HTTP upstream MCP host "${host}": DNS resolution failed (${msg})`);
  }
  for (const entry of records) {
    assertSafeHostOrIp(entry.address, port);
  }
  return records[0] ? { address: records[0].address, family: records[0].family } : undefined;
}

export async function callHttpUpstreamMcp(
  record: UpstreamMcpRecord,
  action: "list_tools" | "describe_tool" | "call_tool",
  params?: {
    toolName?: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    fallbackEnv?: Record<string, string>;
  }
): Promise<unknown> {
  if (record.transport !== "http" || !record.url) {
    throw new Error(`Upstream MCP "${record.id}" is not configured for HTTP transport.`);
  }
  const pinnedAddress = await assertSafeHttpUpstreamUrlResolved(record.url);
  let { resolved, missingVars, blockedVars } = resolveEnvPlaceholders(record.headers);
  if (blockedVars.length > 0) {
    throw new Error(
      `Upstream MCP "${record.id}" is not allowed to reference sensitive environment variable(s): ${blockedVars.join(", ")}`
    );
  }
  if (missingVars.length > 0) {
    let dotEnv: { file: string; values: Record<string, string> } | undefined;
    try {
      dotEnv = await readDotEnvFile();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read .env fallback for upstream MCP "${record.id}": ${msg}`);
    }
    const mergedEnv: NodeJS.ProcessEnv = {
      ...(params?.fallbackEnv || {}),
      ...(dotEnv?.values || {})
    };
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && v !== "") mergedEnv[k] = v;
    }
    ({ resolved, missingVars, blockedVars } = resolveEnvPlaceholders(record.headers, mergedEnv));
    if (blockedVars.length > 0) {
      throw new Error(
        `Upstream MCP "${record.id}" is not allowed to reference sensitive environment variable(s): ${blockedVars.join(", ")}`
      );
    }
  }
  if (missingVars.length > 0) {
    throw new Error(
      `Upstream MCP "${record.id}" requires environment variable(s) not set on supervisor: ${missingVars.join(", ")}`
    );
  }
  const timeoutMs = Math.max(1_000, Math.min(180_000, Math.trunc(params?.timeoutMs ?? 60_000)));
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    ...resolved
  };

  const rpc = async (method: string, rpcParams: unknown, sessionId?: string): Promise<{ result: any; sessionId?: string }> => {
    const res = await postPinnedUpstreamHttp(
      record.url!,
      sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: rpcParams }),
      timeoutMs,
      pinnedAddress
    );
    const nextSession = res.sessionId || sessionId;
    const body = parseStreamableHttpRpcText(res.status, res.contentType, res.raw);
    if (body?.error) {
      throw new Error(body.error.message || `Upstream MCP error (${body.error.code ?? "unknown"})`);
    }
    return { result: body?.result, sessionId: nextSession };
  };

  // Initialize session (best-effort for stateless servers)
  let sessionId: string | undefined;
  try {
    const initRes = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "nomsod-mcp-hub", version: "1.0.0" }
    });
    sessionId = initRes.sessionId;
  } catch {
    // Some stateless HTTP MCP servers accept tools/list and tools/call directly without initialize
  }

  if (action === "list_tools") {
    const { result } = await rpc("tools/list", {}, sessionId);
    const tools: UpstreamMcpToolSummary[] = (result?.tools || [])
      .filter((t: any) => typeof t?.name === "string" && isUpstreamToolAllowed(record, t.name))
      .map((t: any) => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 200) } : {})
      }));
    return tools;
  }

  if (action === "describe_tool") {
    const requestedTool = String(params?.toolName || "");
    if (!isUpstreamToolAllowed(record, requestedTool)) return null;
    const { result } = await rpc("tools/list", {}, sessionId);
    const match = (result?.tools || []).find((t: any) => t?.name === requestedTool);
    if (!match) return null;
    const detail: UpstreamMcpToolDetail = {
      name: match.name,
      ...(typeof match.description === "string" ? { description: match.description } : {}),
      ...(match.inputSchema && typeof match.inputSchema === "object" ? { inputSchema: match.inputSchema } : {})
    };
    return detail;
  }

  const requestedCallTool = String(params?.toolName || "");
  if (!isUpstreamToolAllowed(record, requestedCallTool)) {
    throw new Error(
      `Tool "${requestedCallTool}" is blocked by upstream MCP "${record.id}" tool filter policy.`
    );
  }
  const { result } = await rpc(
    "tools/call",
    { name: requestedCallTool, arguments: params?.arguments || {} },
    sessionId
  );
  return result;
}

export class ClusterUpstreamMcpStore {
  readonly storeDir: string;
  readonly nodeName: string;
  private readonly clusterId?: string;
  private readonly clusterKey?: string;
  private readonly resolvePeers?: UpstreamMcpPeerProvider;
  private readonly syncIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;

  private readonly mutex = new AsyncMutex();
  private manifest: UpstreamMcpManifest;
  private cache = new Map<string, UpstreamMcpRecord>();
  private initialized = false;
  private stopped = false;
  private syncTimer: NodeJS.Timeout | undefined;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | null = null;
  private syncPending = false;
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(options: ClusterUpstreamMcpStoreOptions) {
    this.nodeName = options.nodeName;
    this.clusterId = options.clusterId;
    this.clusterKey = options.clusterKey;
    this.storeDir = path.resolve(
      options.storeDir || path.join(options.rootDir, "data", "upstream-mcps")
    );
    this.resolvePeers = options.resolvePeers;
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
    this.log =
      options.log ??
      ((level, msg) => {
        if (level === "warn") console.warn(msg);
        else console.log(msg);
      });
    this.manifest = {
      version: 1,
      nodeName: this.nodeName,
      updatedAtMs: 0,
      entries: nullProtoRecord<UpstreamMcpManifestEntry>()
    };
  }

  private manifestPath(): string {
    return path.join(this.storeDir, MANIFEST_FILENAME);
  }

  private recordPath(id: string): string {
    const valid = validateUpstreamMcpId(id);
    return path.join(this.storeDir, `${valid}.json`);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await fs.mkdir(this.storeDir, { recursive: true, mode: 0o700 });
      try {
        const raw = await readBoundedUtf8File(this.manifestPath(), this.storeDir, MAX_MANIFEST_BYTES);
        const parsed = JSON.parse(raw) as Partial<UpstreamMcpManifest>;
        if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === "object") {
          const clean = nullProtoRecord<UpstreamMcpManifestEntry>();
          for (const [k, e] of Object.entries(parsed.entries)) {
            if (!ID_RE.test(k) || isWindowsReservedSegment(k) || !e || typeof e !== "object") continue;
            clean[k] = {
              id: k,
              sha256: typeof e.sha256 === "string" ? e.sha256 : "",
              bytes: typeof e.bytes === "number" ? e.bytes : 0,
              updatedAtMs: typeof e.updatedAtMs === "number" ? e.updatedAtMs : 0,
              originNode: typeof e.originNode === "string" ? e.originNode : this.nodeName,
              ...(e.deleted ? { deleted: true } : {})
            };
          }
          this.manifest = {
            version: 1,
            nodeName: this.nodeName,
            updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
            entries: clean
          };
        }
      } catch {}
      await this.reconcileLocalDiskLocked();
      this.initialized = true;
    });
  }

  start(): void {
    this.stopped = false;
    void this.initialize()
      .then(() => this.syncWithPeers())
      .catch(err => {
        this.lastSyncError = err instanceof Error ? err.message : String(err);
      });
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      if (this.stopped) return;
      void this.syncWithPeers().catch(err => {
        this.lastSyncError = err instanceof Error ? err.message : String(err);
      });
    }, this.syncIntervalMs);
    this.syncTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => undefined);
    }
  }

  private pruneTombstonesLocked(nowMs = this.now()): boolean {
    let pruned = false;
    const cutoff = nowMs - TOMBSTONE_RETENTION_MS;
    const tombstones: UpstreamMcpManifestEntry[] = [];
    for (const [id, entry] of Object.entries(this.manifest.entries)) {
      if (!entry.deleted) continue;
      if (entry.updatedAtMs < cutoff) {
        delete this.manifest.entries[id];
        pruned = true;
      } else {
        tombstones.push(entry);
      }
    }
    if (tombstones.length > MAX_TOMBSTONES) {
      tombstones.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      const removeCount = tombstones.length - MAX_TOMBSTONES;
      for (let i = 0; i < removeCount; i++) {
        delete this.manifest.entries[tombstones[i].id];
        pruned = true;
      }
    }
    return pruned;
  }

  private async saveManifestLocked(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
    this.pruneTombstonesLocked();
    await assertNoSymlinkInside(this.manifestPath(), this.storeDir);
    await atomicWriteUtf8(this.manifestPath(), JSON.stringify(this.manifest, null, 2) + "\n");
  }

  private async reconcileLocalDiskLocked(): Promise<boolean> {
    let entries;
    try {
      entries = await fs.readdir(this.storeDir, { withFileTypes: true });
    } catch {
      return false;
    }
    const present = new Set<string>();
    let changed = false;
    const nowMs = this.now();

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.name.endsWith(".json") || !entry.isFile()) continue;
      const id = entry.name.slice(0, -5);
      if (!ID_RE.test(id) || isWindowsReservedSegment(id)) continue;
      try {
        const abs = path.join(this.storeDir, entry.name);
        const raw = await readBoundedUtf8File(abs, this.storeDir, MAX_FILE_BYTES);
        const parsed = JSON.parse(raw);
        if (!isValidRecord(parsed, id)) continue;
        if (!isSafeUpstreamRecordForIngest(parsed)) continue;
        const existing = Object.hasOwn(this.manifest.entries, id)
          ? this.manifest.entries[id]
          : undefined;
        if (existing?.deleted) {
          let recordUpdatedAtMs =
            typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
              ? parsed.updatedAtMs
              : undefined;
          if (recordUpdatedAtMs === undefined) {
            const st = await fs.lstat(abs).catch(() => null);
            recordUpdatedAtMs = st ? Math.round(st.mtimeMs) : 0;
          }
          if (recordUpdatedAtMs <= existing.updatedAtMs) {
            await safeUnlink(abs).catch(() => undefined);
            this.cache.delete(id);
            continue;
          }
        }
        present.add(id);
        this.cache.set(id, parsed);
        const sha = sha256Utf8(raw);
        if (!existing) {
          const seededUpdatedAtMs =
            typeof parsed.updatedAtMs === "number" &&
            Number.isFinite(parsed.updatedAtMs) &&
            parsed.updatedAtMs > 0
              ? Math.min(Math.trunc(parsed.updatedAtMs), nowMs)
              : nowMs;
          const seededOriginNode =
            typeof parsed.originNode === "string" && parsed.originNode.trim().length > 0
              ? clipTextSafe(parsed.originNode.trim(), 64)
              : this.nodeName;
          this.manifest.entries[id] = {
            id,
            sha256: sha,
            bytes: Buffer.byteLength(raw, "utf8"),
            updatedAtMs: seededUpdatedAtMs,
            originNode: seededOriginNode
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, seededUpdatedAtMs);
          changed = true;
        } else if (existing.deleted || existing.sha256 !== sha) {
          const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
          this.manifest.entries[id] = {
            id,
            sha256: sha,
            bytes: Buffer.byteLength(raw, "utf8"),
            updatedAtMs,
            originNode: this.nodeName
          };
          this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
          changed = true;
        }
      } catch {}
    }

    for (const [id, existing] of Object.entries(this.manifest.entries)) {
      if (!existing.deleted && !present.has(id)) {
        if (!(await isConfirmedMissing(this.recordPath(id)))) continue;
        this.cache.delete(id);
        const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
        this.manifest.entries[id] = {
          id,
          sha256: "",
          bytes: 0,
          updatedAtMs,
          originNode: this.nodeName,
          deleted: true
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        changed = true;
      }
    }

    if (this.pruneTombstonesLocked(nowMs)) {
      changed = true;
    }

    if (changed) await this.saveManifestLocked();
    return changed;
  }

  status(): UpstreamMcpSyncStatus {
    const items = Array.from(this.cache.values());
    return {
      nodeName: this.nodeName,
      storeDir: this.storeDir,
      totalMcps: items.length,
      enabledMcps: items.filter(m => m.enabled).length,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  async list(): Promise<UpstreamMcpRecord[]> {
    if (!this.initialized) await this.initialize();
    return Array.from(this.cache.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  async get(id: string): Promise<UpstreamMcpRecord | null> {
    if (!this.initialized) await this.initialize();
    const valid = validateUpstreamMcpId(id);
    return this.cache.get(valid) ?? null;
  }

  async save(params: UpstreamMcpSaveParams): Promise<{ ok: true; record: UpstreamMcpRecord; syncedPeers: number }> {
    if (!this.initialized) await this.initialize();
    const id = validateUpstreamMcpId(params.id);
    if (params.transport !== "stdio" && params.transport !== "http") {
      throw new Error(`Invalid transport "${String(params.transport)}". Expected "stdio" or "http".`);
    }
    if (params.transport === "stdio") {
      if (!params.command || !params.command.trim()) {
        throw new Error(`stdio upstream MCP "${id}" requires a non-empty command.`);
      }
      assertNoLiteralSecretsInMap(params.env, "env");
    } else {
      if (!params.url || !/^https?:\/\//i.test(params.url.trim())) {
        throw new Error(`http upstream MCP "${id}" requires a valid http:// or https:// url.`);
      }
      assertSafeHttpUpstreamUrl(params.url.trim());
      assertNoLiteralSecretsInMap(params.headers, "headers");
    }

    const record = await this.mutex.runExclusive(async () => {
      const existing = this.cache.get(id);
      if (!existing && this.cache.size >= MAX_MCPS) {
        throw new Error(`Maximum upstream MCP limit (${MAX_MCPS}) reached.`);
      }
      const nowMs = this.now();
      const prevEntry = this.manifest.entries[id];
      const updatedAtMs = Math.max(nowMs, (prevEntry?.updatedAtMs ?? 0) + 1);
      const allowedTools =
        params.allowedTools !== undefined
          ? sanitizeToolFilterList(params.allowedTools)
          : existing?.allowedTools;
      const disabledTools =
        params.disabledTools !== undefined
          ? sanitizeToolFilterList(params.disabledTools)
          : existing?.disabledTools;
      const next: UpstreamMcpRecord = {
        version: 1,
        id,
        name: clipTextSafe((params.name || existing?.name || id).trim(), 120),
        description: clipTextSafe((params.description ?? existing?.description ?? "").trim(), 400),
        transport: params.transport,
        enabled: params.enabled ?? existing?.enabled ?? true,
        ...(params.transport === "stdio"
          ? {
              command: clipTextSafe(params.command!.trim(), 260),
              args: (params.args || []).slice(0, 40).map(a => clipTextSafe(String(a), 400)),
              ...(sanitizeStringMap(params.env) ? { env: sanitizeStringMap(params.env) } : {}),
              idleTimeoutMs:
                typeof params.idleTimeoutMs === "number" && Number.isFinite(params.idleTimeoutMs)
                  ? Math.max(30_000, Math.min(2 * 60 * 60 * 1000, Math.trunc(params.idleTimeoutMs)))
                  : existing?.idleTimeoutMs ?? 15 * 60 * 1000
            }
          : {
              url: clipTextSafe(params.url!.trim(), 512),
              ...(sanitizeStringMap(params.headers) ? { headers: sanitizeStringMap(params.headers) } : {})
            }),
        ...(allowedTools ? { allowedTools } : {}),
        ...(disabledTools ? { disabledTools } : {}),
        tags: (params.tags ?? existing?.tags ?? []).slice(0, 12).map(t => clipTextSafe(String(t).trim(), 40)).filter(Boolean),
        originNode: this.nodeName,
        createdAtMs: existing?.createdAtMs ?? updatedAtMs,
        updatedAtMs
      };
      const raw = JSON.stringify(next, null, 2) + "\n";
      const abs = this.recordPath(id);
      await assertNoSymlinkInside(abs, this.storeDir);
      await atomicWriteUtf8(abs, raw);
      this.cache.set(id, next);
      this.manifest.entries[id] = {
        id,
        sha256: sha256Utf8(raw),
        bytes: Buffer.byteLength(raw, "utf8"),
        updatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return next;
    });

    const syncedPeers = await this.notifyPeers();
    return { ok: true, record, syncedPeers };
  }

  async setEnabled(id: string, enabled: boolean): Promise<{ ok: true; record: UpstreamMcpRecord; syncedPeers: number }> {
    if (!this.initialized) await this.initialize();
    const valid = validateUpstreamMcpId(id);
    const record = await this.mutex.runExclusive(async () => {
      const existing = this.cache.get(valid);
      const prevEntry = Object.hasOwn(this.manifest.entries, valid)
        ? this.manifest.entries[valid]
        : undefined;
      if (!existing || prevEntry?.deleted) {
        throw new Error(`Upstream MCP not found: ${valid}`);
      }
      const nowMs = this.now();
      const updatedAtMs = Math.max(nowMs, (prevEntry?.updatedAtMs ?? existing.updatedAtMs) + 1);
      const next: UpstreamMcpRecord = {
        ...existing,
        enabled: Boolean(enabled),
        originNode: this.nodeName,
        updatedAtMs
      };
      const raw = JSON.stringify(next, null, 2) + "\n";
      const abs = this.recordPath(valid);
      await assertNoSymlinkInside(abs, this.storeDir);
      await atomicWriteUtf8(abs, raw);
      this.cache.set(valid, next);
      this.manifest.entries[valid] = {
        id: valid,
        sha256: sha256Utf8(raw),
        bytes: Buffer.byteLength(raw, "utf8"),
        updatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return next;
    });

    const syncedPeers = await this.notifyPeers();
    return { ok: true, record, syncedPeers };
  }

  async delete(id: string): Promise<{ ok: true; deleted: boolean; id: string; syncedPeers: number }> {
    if (!this.initialized) await this.initialize();
    const valid = validateUpstreamMcpId(id);
    const deleted = await this.mutex.runExclusive(async () => {
      const existing = this.manifest.entries[valid];
      if (!existing || existing.deleted) return false;
      const abs = this.recordPath(valid);
      await assertNoSymlinkInside(abs, this.storeDir);
      await safeUnlink(abs);
      this.cache.delete(valid);
      const updatedAtMs = Math.max(this.now(), existing.updatedAtMs + 1);
      this.manifest.entries[valid] = {
        id: valid,
        sha256: "",
        bytes: 0,
        updatedAtMs,
        originNode: this.nodeName,
        deleted: true
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return true;
    });
    const syncedPeers = deleted ? await this.notifyPeers() : 0;
    return { ok: true, deleted, id: valid, syncedPeers };
  }

  async notifyPeers(): Promise<number> {
    if (this.stopped || !this.resolvePeers || !this.clusterId || !this.clusterKey) return 0;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return 0;
    }
    const results = await Promise.all(
      peers.map(async base => {
        try {
          const clean = base.replace(/\/$/, "");
          const target = "/internal/upstream-mcps/notify";
          const { headers, reqNonce } = createPeerRequestAuth(this.clusterId!, this.clusterKey!, "POST", clean, target);
          const res = await httpRequestBuffer(clean + target, "POST", 16 * 1024, 2_500, headers);
          if (!res || res.status < 200 || res.status >= 300) return false;
          const sig = String(res.headers["x-nomsod-peer-sig"] || "");
          return verifyPeerResponseSig(this.clusterId!, this.clusterKey!, reqNonce, res.status, res.body, sig);
        } catch {
          return false;
        }
      })
    );
    return results.filter(Boolean).length;
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }
    const run = (async () => {
      let last = { peersReached: 0, applied: 0 };
      do {
        this.syncPending = false;
        last = await this.syncWithPeersInternal();
      } while (this.syncPending && !this.stopped);
      return last;
    })().finally(() => {
      if (this.syncInFlight === run) this.syncInFlight = null;
    });
    this.syncInFlight = run;
    return run;
  }

  private async syncWithPeersInternal(): Promise<{ peersReached: number; applied: number }> {
    if (this.stopped) return { peersReached: 0, applied: 0 };
    if (!this.initialized) await this.initialize();
    if (!this.resolvePeers || !this.clusterId || !this.clusterKey) {
      return { peersReached: 0, applied: 0 };
    }
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch (err) {
      this.lastSyncError = err instanceof Error ? err.message : String(err);
      return { peersReached: 0, applied: 0 };
    }

    let peersReached = 0;
    let applied = 0;
    let lastErr: string | null = null;
    const nowMs = this.now();
    const tombstoneCutoff = nowMs - TOMBSTONE_RETENTION_MS;

    await this.mutex.runExclusive(async () => {
      if (this.pruneTombstonesLocked(nowMs)) {
        await this.saveManifestLocked();
      }
    });

    for (const base of peers) {
      if (this.stopped) break;
      const clean = base.replace(/\/$/, "");
      try {
        const target = "/internal/upstream-mcps/manifest";
        const auth = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", clean, target);
        const res = await httpRequestBuffer(clean + target, "GET", MAX_MANIFEST_BYTES, 3_000, auth.headers);
        if (!res || res.status !== 200) continue;
        const sig = String(res.headers["x-nomsod-peer-sig"] || "");
        if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, auth.reqNonce, res.status, res.body, sig)) continue;
        const remote = JSON.parse(decodeStrictUtf8Buffer(res.body)) as UpstreamMcpManifest;
        if (!remote || remote.version !== 1 || !remote.entries || typeof remote.entries !== "object" || Array.isArray(remote.entries)) continue;
        peersReached += 1;

        const remoteEntries = Object.entries(remote.entries).slice(0, MAX_REMOTE_MANIFEST_ENTRIES);
        for (const [id, remoteEntry] of remoteEntries) {
          if (this.stopped) break;
          if (!ID_RE.test(id) || isWindowsReservedSegment(id) || !remoteEntry || typeof remoteEntry !== "object") continue;
          if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) continue;

          const normalizedRemote: UpstreamMcpManifestEntry = {
            id,
            sha256: typeof remoteEntry.sha256 === "string" ? remoteEntry.sha256 : "",
            bytes:
              typeof remoteEntry.bytes === "number" && Number.isFinite(remoteEntry.bytes) && remoteEntry.bytes >= 0
                ? Math.trunc(remoteEntry.bytes)
                : 0,
            updatedAtMs: Math.trunc(remoteEntry.updatedAtMs),
            originNode:
              typeof remoteEntry.originNode === "string" && remoteEntry.originNode.trim().length > 0
                ? clipTextSafe(remoteEntry.originNode.trim(), 64)
                : typeof remote.nodeName === "string" && remote.nodeName.trim().length > 0
                  ? clipTextSafe(remote.nodeName.trim(), 64)
                  : "peer",
            ...(remoteEntry.deleted ? { deleted: true } : {})
          };

          const local = Object.hasOwn(this.manifest.entries, id)
            ? this.manifest.entries[id]
            : undefined;
          if (!isRemoteNewer(local, normalizedRemote)) continue;

          if (normalizedRemote.deleted) {
            const hasActiveLocal = Boolean(local && !local.deleted);
            if (!hasActiveLocal && normalizedRemote.updatedAtMs < tombstoneCutoff) {
              continue;
            }
            const didApply = await this.mutex.runExclusive(async () => {
              const cur = Object.hasOwn(this.manifest.entries, id)
                ? this.manifest.entries[id]
                : undefined;
              if (!isRemoteNewer(cur, normalizedRemote)) return false;
              const curActive = Boolean(cur && !cur.deleted);
              if (!curActive && normalizedRemote.updatedAtMs < tombstoneCutoff) {
                return false;
              }
              await assertNoSymlinkInside(this.recordPath(id), this.storeDir);
              await safeUnlink(this.recordPath(id));
              this.cache.delete(id);
              this.manifest.entries[id] = {
                id,
                sha256: "",
                bytes: 0,
                updatedAtMs: normalizedRemote.updatedAtMs,
                originNode: normalizedRemote.originNode,
                deleted: true
              };
              this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
              await this.saveManifestLocked();
              return true;
            });
            if (didApply) applied += 1;
            continue;
          }

          if (!SHA256_HEX_RE.test(normalizedRemote.sha256)) continue;
          if (normalizedRemote.bytes > MAX_FILE_BYTES) continue;
          try {
            const fTarget = `/internal/upstream-mcps/file?id=${encodeURIComponent(id)}`;
            const fAuth = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", clean, fTarget);
            const fRes = await httpRequestBuffer(clean + fTarget, "GET", MAX_FILE_BYTES, 3_000, fAuth.headers);
            if (!fRes || fRes.status !== 200) continue;
            const fSig = String(fRes.headers["x-nomsod-peer-sig"] || "");
            if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, fAuth.reqNonce, fRes.status, fRes.body, fSig)) continue;
            const content = decodeStrictUtf8Buffer(fRes.body);
            const actualSha = sha256Utf8(content);
            if (actualSha !== normalizedRemote.sha256) continue;
            const contentBytes = Buffer.byteLength(content, "utf8");
            if (contentBytes > MAX_FILE_BYTES) continue;
            const parsed = JSON.parse(content);
            if (!isValidRecord(parsed, id)) continue;
            if (!isSafeUpstreamRecordForIngest(parsed)) continue;

            const didApply = await this.mutex.runExclusive(async () => {
              const localExisting = Object.hasOwn(this.manifest.entries, id)
                ? this.manifest.entries[id]
                : undefined;
              if (!isRemoteNewer(localExisting, normalizedRemote)) return false;
              const isNewActive = !localExisting || Boolean(localExisting.deleted);
              if (isNewActive && this.cache.size >= MAX_MCPS) return false;
              await assertNoSymlinkInside(this.recordPath(id), this.storeDir);
              await atomicWriteUtf8(this.recordPath(id), content);
              this.cache.set(id, parsed);
              this.manifest.entries[id] = {
                id,
                sha256: actualSha,
                bytes: contentBytes,
                updatedAtMs: normalizedRemote.updatedAtMs,
                originNode: normalizedRemote.originNode
              };
              this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, normalizedRemote.updatedAtMs);
              await this.saveManifestLocked();
              return true;
            });
            if (didApply) applied += 1;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = lastErr;
    return { peersReached, applied };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/internal/upstream-mcps/")) return false;
    const auth = verifyPeerAuthRequest(req, url.pathname + url.search, this.clusterId, this.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized_peer" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/upstream-mcps/manifest") {
      if (!this.initialized) await this.initialize();
      const body = JSON.stringify(this.manifest);
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-nomsod-peer-sig": sig });
      res.end(body);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/upstream-mcps/file") {
      const id = (url.searchParams.get("id") || "").trim();
      if (!ID_RE.test(id) || isWindowsReservedSegment(id)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_id" }));
        return true;
      }
      try {
        const content = await readBoundedUtf8File(this.recordPath(id), this.storeDir, MAX_FILE_BYTES);
        const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, content);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-nomsod-peer-sig": sig });
        res.end(content);
      } catch {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/upstream-mcps/notify") {
      void this.syncWithPeers().catch(() => undefined);
      const body = JSON.stringify({ ok: true, synced: true });
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-nomsod-peer-sig": sig });
      res.end(body);
      return true;
    }

    return false;
  }
}

export const MAX_UPSTREAM_FILE_BASE64_BYTES = 50 * 1024 * 1024;
const UNSAFE_ARG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm"
};

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXTENSION_MIME_MAP[ext] || "application/octet-stream";
}

function extractBaseFilename(filePath: string): string {
  return filePath.includes("\\") ? path.win32.basename(filePath) : path.posix.basename(filePath);
}

const MAX_NESTED_ARRAY_INDEX = 1000;
type ArgPathSegment = string | number;

function parseArgPath(rawPath: string, label: string): ArgPathSegment[] {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const segments: ArgPathSegment[] = [];
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    if (trimmed[i] === ".") {
      throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
    }
    if (trimmed[i] === "[") {
      const closeIdx = trimmed.indexOf("]", i + 1);
      if (closeIdx === -1) {
        throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
      }
      const inside = trimmed.slice(i + 1, closeIdx);
      if (!/^\d+$/.test(inside)) {
        throw new Error(`Invalid ${label}: array index must be a non-negative integer in "${trimmed}"`);
      }
      const idx = Number(inside);
      if (!Number.isSafeInteger(idx) || idx > MAX_NESTED_ARRAY_INDEX) {
        throw new Error(`Invalid ${label}: array index out of range (${idx}) in "${trimmed}"`);
      }
      segments.push(idx);
      i = closeIdx + 1;
      if (i < len) {
        if (trimmed[i] === ".") {
          i += 1;
          if (i >= len || trimmed[i] === "[" || trimmed[i] === ".") {
            throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
          }
        } else if (trimmed[i] !== "[") {
          throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
        }
      }
      continue;
    }

    let end = i;
    while (end < len && trimmed[end] !== "." && trimmed[end] !== "[" && trimmed[end] !== "]") {
      end += 1;
    }
    if (trimmed[end] === "]") {
      throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
    }
    const token = trimmed.slice(i, end);
    if (!token) {
      throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
    }
    if (UNSAFE_ARG_KEYS.has(token)) {
      throw new Error(`Invalid ${label}: "${token}" is not allowed`);
    }
    if (/^\d+$/.test(token)) {
      const idx = Number(token);
      if (!Number.isSafeInteger(idx) || idx > MAX_NESTED_ARRAY_INDEX) {
        throw new Error(`Invalid ${label}: array index out of range (${idx}) in "${trimmed}"`);
      }
      segments.push(idx);
    } else {
      segments.push(token);
    }

    i = end;
    if (i < len && trimmed[i] === ".") {
      i += 1;
      if (i >= len || trimmed[i] === "[" || trimmed[i] === ".") {
        throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
      }
    }
  }

  if (segments.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (typeof segments[0] === "number") {
    throw new Error(`Invalid ${label}: top-level segment cannot be an array index ("${trimmed}")`);
  }
  return segments;
}

function getNestedArgValue(root: Record<string, unknown>, segments: ArgPathSegment[]): unknown {
  let current: unknown = root;
  for (const seg of segments) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    if (typeof seg === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[seg];
    } else {
      if (Array.isArray(current)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(current, seg)) return undefined;
      current = (current as Record<string, unknown>)[seg];
    }
  }
  return current;
}

function setNestedArgValue(
  root: Record<string, unknown>,
  segments: ArgPathSegment[],
  value: unknown,
  label: string
): void {
  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const nextSeg = segments[i + 1]!;
    const expectArray = typeof nextSeg === "number";

    if (typeof seg === "number") {
      if (!Array.isArray(current)) {
        throw new Error(`Invalid ${label}: expected array before index [${seg}]`);
      }
      let next = current[seg];
      if (next === undefined || next === null) {
        next = expectArray ? [] : {};
        current[seg] = next;
      } else if (
        typeof next !== "object" ||
        (expectArray && !Array.isArray(next)) ||
        (!expectArray && Array.isArray(next))
      ) {
        throw new Error(`Invalid ${label}: conflicting container type at index [${seg}]`);
      }
      current = next;
    } else {
      if (current === null || typeof current !== "object" || Array.isArray(current)) {
        throw new Error(`Invalid ${label}: expected object before property "${seg}"`);
      }
      const obj = current as Record<string, unknown>;
      let next = Object.prototype.hasOwnProperty.call(obj, seg) ? obj[seg] : undefined;
      if (next === undefined || next === null) {
        next = expectArray ? [] : {};
        obj[seg] = next;
      } else if (
        typeof next !== "object" ||
        (expectArray && !Array.isArray(next)) ||
        (!expectArray && Array.isArray(next))
      ) {
        throw new Error(`Invalid ${label}: conflicting container type at property "${seg}"`);
      }
      current = next;
    }
  }

  const last = segments[segments.length - 1]!;
  if (typeof last === "number") {
    if (!Array.isArray(current)) {
      throw new Error(`Invalid ${label}: expected array for final index [${last}]`);
    }
    current[last] = value;
  } else {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      throw new Error(`Invalid ${label}: expected object for final property "${last}"`);
    }
    (current as Record<string, unknown>)[last] = value;
  }
}

function cloneBaseArgs(baseArgs?: Record<string, unknown>): Record<string, unknown> {
  if (!baseArgs || typeof baseArgs !== "object" || Array.isArray(baseArgs)) {
    return {};
  }
  return structuredClone(baseArgs);
}

export interface RemoteFileChunkResponse {
  bytesRead: number;
  nextOffset: number;
  totalBytes: number;
  eof: boolean;
  dataBase64: string;
}

export interface ResolveUpstreamFileBase64Options {
  baseArgs?: Record<string, unknown>;
  fields?: UpstreamFileBase64Field[];
  defaultDeviceId?: string;
  readRemoteChunk?: (
    deviceId: string,
    filePath: string,
    offset: number,
    length: number
  ) => Promise<RemoteFileChunkResponse>;
  maxBytes?: number;
}

const BLOCKED_LOCAL_UPSTREAM_BASENAMES = new Set([
  ".env",
  "control.key",
  "oauth.json",
  "ssh-mesh.json",
  "gemini-client.secret",
  "devices.json",
  "device.json",
  "runtime-state.json",
  "redeemed-invites.json",
  "tool-audit.jsonl",
  "credentials",
  "credentials.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".npmrc",
  ".netrc"
]);

function hasUnsafeNtfsPathSyntax(filePath: string): boolean {
  const slashNormalized = filePath.replace(/\\/g, "/");
  // Strip optional leading Windows drive letter (including extended-length //?/C: prefix)
  const withoutDrive = slashNormalized.replace(/^(?:\/\/[?.]\/)?[A-Za-z]:/, "");
  if (withoutDrive.includes(":")) {
    return true;
  }
  const segments = withoutDrive.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") continue;
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      return true;
    }
  }
  return false;
}

function normalizePathForBlockCheck(filePath: string): string {
  const slashNormalized = path.resolve(filePath).replace(/\\/g, "/");
  const driveMatch = slashNormalized.match(/^((?:\/\/[?.]\/)?[A-Za-z]:)(.*)$/);
  const prefix = driveMatch ? driveMatch[1]! : "";
  const rest = driveMatch ? driveMatch[2]! : slashNormalized;
  const cleanedRest = rest
    .split("/")
    .map(seg => {
      if (!seg || seg === "." || seg === "..") return seg;
      return seg.replace(/:.*$/, "").replace(/[. ]+$/, "");
    })
    .join("/");
  return `${prefix}${cleanedRest}`.toLowerCase();
}

export function isBlockedLocalUpstreamPath(filePath: string): boolean {
  const normalized = path.resolve(filePath).replace(/\\/g, "/");
  if (hasUnsafeNtfsPathSyntax(filePath) || hasUnsafeNtfsPathSyntax(normalized)) {
    return true;
  }
  const lower = normalizePathForBlockCheck(filePath);
  const base = path.posix.basename(lower);
  if (BLOCKED_LOCAL_UPSTREAM_BASENAMES.has(base) || base.startsWith(".env.")) {
    return true;
  }
  const nomsodDataDir = path.resolve(process.cwd(), "data").replace(/\\/g, "/").toLowerCase();
  if (lower === nomsodDataDir || lower.startsWith(`${nomsodDataDir}/`)) {
    return true;
  }
  for (const envKey of [
    "NOMSOD_TUNNEL_CREDENTIALS",
    "NOMSOD_CONTROL_KEY_PATH",
    "NOMSOD_OAUTH_STORE_PATH",
    "NOMSOD_OAUTH_CLIENT_SECRET_PATH",
    "NOMSOD_IDENTITY_PATH",
    "NOMSOD_SSH_MESH_PATH"
  ]) {
    const envPath = (process.env[envKey] || "").trim();
    if (envPath) {
      const normEnv = path.resolve(envPath).replace(/\\/g, "/").toLowerCase();
      if (lower === normEnv) return true;
    }
  }
  for (const dirEnvKey of [
    "NOMSOD_SECRETS_DIR",
    "NOMSOD_PROFILE_DIR",
    "NOMSOD_SESSIONS_DIR",
    "NOMSOD_MEMORIES_DIR",
    "NOMSOD_UPSTREAM_MCPS_DIR"
  ]) {
    const dirPath = (process.env[dirEnvKey] || "").trim();
    if (dirPath) {
      const normDir = path.resolve(dirPath).replace(/\\/g, "/").toLowerCase();
      if (lower === normDir || lower.startsWith(`${normDir}/`)) return true;
    }
  }
  if (
    lower.includes("/data/cluster-secrets/") ||
    lower.endsWith("/data/cluster-secrets") ||
    lower.includes("/.ssh/") ||
    lower.includes("/.aws/") ||
    lower.includes("/.cloudflared/") ||
    lower.includes("/.nomsod-mcp/") ||
    lower.includes("/.gnupg/") ||
    lower.includes("/.kube/")
  ) {
    return true;
  }
  return false;
}

export async function resolveUpstreamFileBase64Fields(
  options: ResolveUpstreamFileBase64Options
): Promise<Record<string, unknown>> {
  const resolvedArgs = cloneBaseArgs(options.baseArgs);
  const fields = options.fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    return resolvedArgs;
  }

  const MAX_UPSTREAM_FILE_BASE64_FIELDS = 10;
  if (fields.length > MAX_UPSTREAM_FILE_BASE64_FIELDS) {
    throw new Error(
      `fileBase64Fields exceeds maximum entry count of ${MAX_UPSTREAM_FILE_BASE64_FIELDS} (${fields.length} provided).`
    );
  }

  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(Math.trunc(options.maxBytes), MAX_UPSTREAM_FILE_BASE64_BYTES)
      : MAX_UPSTREAM_FILE_BASE64_BYTES;
  let cumulativeBytes = 0;

  for (const entry of fields) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Each fileBase64Fields entry must be an object");
    }
    const rawFieldName = String(entry.field || "").trim();
    const fieldSegments = parseArgPath(rawFieldName, "fileBase64Fields.field");
    const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!rawPath) {
      throw new Error(`fileBase64Fields.path is required for field "${rawFieldName}"`);
    }
    const filenameSegments =
      typeof entry.filenameField === "string" && entry.filenameField.trim().length > 0
        ? parseArgPath(entry.filenameField, "fileBase64Fields.filenameField")
        : undefined;
    const mimeTypeSegments =
      typeof entry.mimeTypeField === "string" && entry.mimeTypeField.trim().length > 0
        ? parseArgPath(entry.mimeTypeField, "fileBase64Fields.mimeTypeField")
        : undefined;

    const sourceDeviceId =
      (typeof entry.deviceId === "string" && entry.deviceId.trim()) ||
      (typeof options.defaultDeviceId === "string" && options.defaultDeviceId.trim()) ||
      undefined;

    let fileBuffer: Buffer;
    if (sourceDeviceId) {
      if (!options.readRemoteChunk) {
        throw new Error(
          `Cannot read "${rawPath}" from device "${sourceDeviceId}": remote chunk reader is unavailable`
        );
      }
      const chunks: Buffer[] = [];
      let offset = 0;
      let totalDecoded = 0;
      const CHUNK_SIZE = 512 * 1024;
      while (true) {
        const res = await options.readRemoteChunk(sourceDeviceId, rawPath, offset, CHUNK_SIZE);
        if (offset === 0 && typeof res.totalBytes === "number" && (res.totalBytes > maxBytes || cumulativeBytes + res.totalBytes > maxBytes)) {
          throw new Error(
            `File "${rawPath}" exceeds maximum base64 injection size of ${maxBytes} bytes (cumulative limit).`
          );
        }
        const part = res.dataBase64 ? Buffer.from(res.dataBase64, "base64") : Buffer.alloc(0);
        totalDecoded += part.length;
        if (totalDecoded > maxBytes || cumulativeBytes + totalDecoded > maxBytes) {
          throw new Error(
            `File "${rawPath}" exceeds maximum base64 injection size of ${maxBytes} bytes (cumulative limit).`
          );
        }
        if (part.length > 0) {
          chunks.push(part);
        }
        if (res.eof) {
          break;
        }
        if (typeof res.nextOffset !== "number" || res.nextOffset <= offset) {
          throw new Error(`Invalid chunk progress while reading "${rawPath}" from device "${sourceDeviceId}"`);
        }
        offset = res.nextOffset;
      }
      fileBuffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
    } else {
      if (hasUnsafeNtfsPathSyntax(entry.path as string) || hasUnsafeNtfsPathSyntax(rawPath)) {
        throw new Error(
          `Invalid local file path in fileBase64Fields (NTFS alternate data streams and trailing dots/spaces are not allowed): ${rawPath}`
        );
      }
      const resolvedPath = path.resolve(rawPath);
      if (hasUnsafeNtfsPathSyntax(resolvedPath)) {
        throw new Error(
          `Invalid local file path in fileBase64Fields (NTFS alternate data streams and trailing dots/spaces are not allowed): ${resolvedPath}`
        );
      }
      if (isBlockedLocalUpstreamPath(resolvedPath)) {
        throw new Error(`Reading sensitive Nomsod runtime file via local fileBase64Fields is not allowed: ${resolvedPath}`);
      }
      const st = await fs.lstat(resolvedPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Source must be a regular file (not a symlink or directory): ${resolvedPath}`);
      }
      const realPath = await fs.realpath(resolvedPath).catch(() => resolvedPath);
      if (isBlockedLocalUpstreamPath(realPath)) {
        throw new Error(`Reading sensitive Nomsod runtime file via local fileBase64Fields is not allowed: ${resolvedPath}`);
      }
      if (st.size > maxBytes || cumulativeBytes + st.size > maxBytes) {
        throw new Error(
          `File "${resolvedPath}" exceeds maximum base64 injection size of ${maxBytes} bytes (cumulative ${cumulativeBytes + st.size} bytes).`
        );
      }
      fileBuffer = await fs.readFile(resolvedPath);
    }

    cumulativeBytes += fileBuffer.length;
    if (cumulativeBytes > maxBytes) {
      throw new Error(
        `Cumulative fileBase64Fields size exceeds maximum of ${maxBytes} bytes.`
      );
    }

    const filename = extractBaseFilename(rawPath) || "file.bin";
    const mimeType = inferMimeTypeFromFilename(filename);
    const base64 = fileBuffer.toString("base64");
    setNestedArgValue(
      resolvedArgs,
      fieldSegments,
      entry.dataUri ? `data:${mimeType};base64,${base64}` : base64,
      "fileBase64Fields.field"
    );

    if (filenameSegments) {
      const existingFilename = getNestedArgValue(resolvedArgs, filenameSegments);
      if (existingFilename === undefined || existingFilename === null || existingFilename === "") {
        setNestedArgValue(resolvedArgs, filenameSegments, filename, "fileBase64Fields.filenameField");
      }
    }
    if (mimeTypeSegments) {
      const existingMime = getNestedArgValue(resolvedArgs, mimeTypeSegments);
      if (existingMime === undefined || existingMime === null || existingMime === "") {
        setNestedArgValue(resolvedArgs, mimeTypeSegments, mimeType, "fileBase64Fields.mimeTypeField");
      }
    }
  }

  return resolvedArgs;
}

import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import { readDotEnvFile } from "../bootstrap/env.js";
import {
  assertNoLiteralSecretsInMap,
  resolveEnvPlaceholders,
  validateUpstreamMcpId,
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
  httpRequestBuffer,
  isConfirmedMissing,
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
  if (!local) return true;
  if (local.sha256 === remote.sha256 && Boolean(local.deleted) === Boolean(remote.deleted)) {
    return false;
  }
  if (remote.updatedAtMs !== local.updatedAtMs) return remote.updatedAtMs > local.updatedAtMs;
  if (remote.originNode !== local.originNode) return remote.originNode > local.originNode;
  if (remote.sha256 !== local.sha256) return remote.sha256 > local.sha256;
  return Boolean(remote.deleted) && !local.deleted;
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

async function parseStreamableHttpRpcResponse(res: Response): Promise<any> {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);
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
  let { resolved, missingVars } = resolveEnvPlaceholders(record.headers);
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
    ({ resolved, missingVars } = resolveEnvPlaceholders(record.headers, mergedEnv));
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const res = await fetch(record.url!, {
        method: "POST",
        headers: sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: rpcParams }),
        signal: controller.signal
      });
      const nextSession = res.headers.get("mcp-session-id") || sessionId;
      const body = await parseStreamableHttpRpcResponse(res);
      if (body?.error) {
        throw new Error(body.error.message || `Upstream MCP error (${body.error.code ?? "unknown"})`);
      }
      return { result: body?.result, sessionId: nextSession };
    } finally {
      clearTimeout(timer);
    }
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
      .filter((t: any) => typeof t?.name === "string")
      .map((t: any) => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 200) } : {})
      }));
    return tools;
  }

  if (action === "describe_tool") {
    const { result } = await rpc("tools/list", {}, sessionId);
    const match = (result?.tools || []).find((t: any) => t?.name === params?.toolName);
    if (!match) return null;
    const detail: UpstreamMcpToolDetail = {
      name: match.name,
      ...(typeof match.description === "string" ? { description: match.description } : {}),
      ...(match.inputSchema && typeof match.inputSchema === "object" ? { inputSchema: match.inputSchema } : {})
    };
    return detail;
  }

  const { result } = await rpc(
    "tools/call",
    { name: params?.toolName, arguments: params?.arguments || {} },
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
  }

  private async saveManifestLocked(): Promise<void> {
    this.manifest.nodeName = this.nodeName;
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
      present.add(id);
      try {
        const abs = path.join(this.storeDir, entry.name);
        const raw = await readBoundedUtf8File(abs, this.storeDir, MAX_FILE_BYTES);
        const parsed = JSON.parse(raw);
        if (!isValidRecord(parsed, id)) continue;
        this.cache.set(id, parsed);
        const sha = sha256Utf8(raw);
        const existing = this.manifest.entries[id];
        if (!existing || existing.deleted || existing.sha256 !== sha) {
          const updatedAtMs = Math.max(nowMs, (existing?.updatedAtMs ?? 0) + 1);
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
    const existing = await this.get(id);
    if (!existing) throw new Error(`Upstream MCP not found: ${id}`);
    return this.save({
      id: existing.id,
      name: existing.name,
      description: existing.description,
      transport: existing.transport,
      enabled,
      command: existing.command,
      args: existing.args,
      url: existing.url,
      headers: existing.headers,
      env: existing.env,
      idleTimeoutMs: existing.idleTimeoutMs,
      tags: existing.tags
    });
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

    for (const base of peers) {
      const clean = base.replace(/\/$/, "");
      try {
        const target = "/internal/upstream-mcps/manifest";
        const auth = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", clean, target);
        const res = await httpRequestBuffer(clean + target, "GET", MAX_MANIFEST_BYTES, 3_000, auth.headers);
        if (!res || res.status !== 200) continue;
        const sig = String(res.headers["x-nomsod-peer-sig"] || "");
        if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, auth.reqNonce, res.status, res.body, sig)) continue;
        const remote = JSON.parse(decodeStrictUtf8Buffer(res.body)) as UpstreamMcpManifest;
        if (!remote || remote.version !== 1 || !remote.entries) continue;
        peersReached += 1;

        for (const [id, remoteEntry] of Object.entries(remote.entries)) {
          if (!ID_RE.test(id) || isWindowsReservedSegment(id) || !remoteEntry) continue;
          if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) continue;
          const local = this.manifest.entries[id];
          if (!isRemoteNewer(local, remoteEntry)) continue;

          if (remoteEntry.deleted) {
            await this.mutex.runExclusive(async () => {
              await safeUnlink(this.recordPath(id));
              this.cache.delete(id);
              this.manifest.entries[id] = { ...remoteEntry, id, deleted: true };
              this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, remoteEntry.updatedAtMs);
              await this.saveManifestLocked();
            });
            applied += 1;
            continue;
          }

          if (!SHA256_HEX_RE.test(remoteEntry.sha256)) continue;
          const fTarget = `/internal/upstream-mcps/file?id=${encodeURIComponent(id)}`;
          const fAuth = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", clean, fTarget);
          const fRes = await httpRequestBuffer(clean + fTarget, "GET", MAX_FILE_BYTES, 3_000, fAuth.headers);
          if (!fRes || fRes.status !== 200) continue;
          const fSig = String(fRes.headers["x-nomsod-peer-sig"] || "");
          if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, fAuth.reqNonce, fRes.status, fRes.body, fSig)) continue;
          const content = decodeStrictUtf8Buffer(fRes.body);
          if (sha256Utf8(content) !== remoteEntry.sha256) continue;
          const parsed = JSON.parse(content);
          if (!isValidRecord(parsed, id)) continue;

          await this.mutex.runExclusive(async () => {
            await atomicWriteUtf8(this.recordPath(id), content);
            this.cache.set(id, parsed);
            this.manifest.entries[id] = { ...remoteEntry, id };
            this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, remoteEntry.updatedAtMs);
            await this.saveManifestLocked();
          });
          applied += 1;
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

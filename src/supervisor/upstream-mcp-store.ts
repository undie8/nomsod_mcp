import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { URL } from "node:url";
import {
  assertNoLiteralSecretsInMap,
  sanitizeToolFilterList,
  validateUpstreamMcpId,
  type UpstreamMcpManifest,
  type UpstreamMcpManifestEntry,
  type UpstreamMcpRecord,
  type UpstreamMcpSaveParams,
  type UpstreamMcpSyncStatus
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
import {
  assertSafeHttpUpstreamUrl,
  assertSafeHttpUpstreamUrlResolved,
  callHttpUpstreamMcp,
  getBlockedLoopbackPorts,
  postPinnedUpstreamHttp
} from "./upstream-mcp-http.js";
import {
  MAX_UPSTREAM_FILE_BASE64_BYTES,
  inferMimeTypeFromFilename,
  isBlockedLocalUpstreamPath,
  resolveUpstreamFileBase64Fields,
  type RemoteFileChunkResponse,
  type ResolveUpstreamFileBase64Options
} from "./upstream-mcp-file-args.js";

export {
  MAX_UPSTREAM_FILE_BASE64_BYTES,
  assertSafeHttpUpstreamUrl,
  assertSafeHttpUpstreamUrlResolved,
  callHttpUpstreamMcp,
  getBlockedLoopbackPorts,
  inferMimeTypeFromFilename,
  isBlockedLocalUpstreamPath,
  postPinnedUpstreamHttp,
  resolveUpstreamFileBase64Fields,
  type RemoteFileChunkResponse,
  type ResolveUpstreamFileBase64Options
};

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
        let peerApplied = 0;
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
              return true;
            });
            if (didApply) {
              applied += 1;
              peerApplied += 1;
            }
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
              return true;
            });
            if (didApply) {
              applied += 1;
              peerApplied += 1;
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        if (peerApplied > 0) {
          await this.mutex.runExclusive(async () => {
            await this.saveManifestLocked();
          });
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

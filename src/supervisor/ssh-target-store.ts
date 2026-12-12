import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";

export const DEFAULT_SSH_ONLINE_STALE_MS = 15 * 60_000;

export function resolveSshOnlineStaleMs(): number {
  const raw = Number(process.env.NOMSOD_SSH_ONLINE_STALE_MS);
  if (Number.isFinite(raw) && raw >= 60_000) return Math.trunc(raw);
  return DEFAULT_SSH_ONLINE_STALE_MS;
}

/**
 * Returns true only if the SSH target's cached status is online AND it was verified
 * recently (within maxStaleMs), preventing hours-old dead SSH hosts from appearing online.
 */
export function isSshTargetEffectivelyOnline(
  target: Pick<SshTargetRecord, "online" | "lastSeenAtMs" | "lastCheckedAtMs">,
  nowMs = Date.now(),
  maxStaleMs = resolveSshOnlineStaleMs()
): boolean {
  if (!target.online) return false;
  const freshestMs = Math.max(target.lastSeenAtMs ?? 0, target.lastCheckedAtMs ?? 0);
  if (freshestMs <= 0) return false;
  return nowMs - freshestMs <= maxStaleMs;
}
import {
  isValidSshTargetId,
  normalizeSshPlatform,
  normalizeSshTargetId,
  normalizeSshTargetRecord,
  validateSshHost,
  validateSshPort,
  validateSshUsername,
  type SshTargetProbeResult,
  type SshTargetRecord,
  type SshTargetSaveParams,
  type SshTargetStateFile,
  type SshTargetSyncStatus
} from "../shared/ssh-target-types.js";
import {
  AsyncMutex,
  atomicWriteUtf8,
  createPeerRequestAuth,
  httpRequestBuffer,
  isValidRemoteTimestamp,
  nullProtoRecord,
  readBoundedUtf8File,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";

const MAX_TARGETS = 128;
const MAX_STATE_BYTES = 512 * 1024;
const PEER_STATE_PATH = "/internal/ssh-targets/state";
const PEER_NOTIFY_PATH = "/internal/ssh-targets/notify";

export interface ClusterSshTargetStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId: string;
  clusterKey: string;
  stateFilePath?: string;
  resolvePeers: () => Promise<string[]>;
  syncIntervalMs?: number;
  activityPersistDebounceMs?: number;
  enabled?: boolean;
}

export class ClusterSshTargetStore {
  private readonly statePath: string;
  private readonly mutex = new AsyncMutex();
  private readonly enabled: boolean;
  private readonly syncIntervalMs: number;
  private readonly activityPersistDebounceMs: number;
  private targets: Record<string, SshTargetRecord> = nullProtoRecord();
  private initialTimer?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private activityPersistTimer?: NodeJS.Timeout;
  private activityPersistDirty = false;
  private stopped = false;
  private syncPending = false;
  private syncInFlight?: Promise<{ peersReached: number; applied: number; error: string | null }>;
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(private readonly options: ClusterSshTargetStoreOptions) {
    this.enabled = options.enabled !== false;
    this.statePath = options.stateFilePath
      ? path.resolve(options.stateFilePath)
      : path.join(options.rootDir, "data", "ssh-targets.json");
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 60_000);
    this.activityPersistDebounceMs = Math.max(0, options.activityPersistDebounceMs ?? 15_000);
  }

  async initialize(): Promise<void> {
    if (!this.enabled) return;
    await this.mutex.runExclusive(async () => {
      try {
        const raw = await readBoundedUtf8File(this.statePath, path.dirname(this.statePath), MAX_STATE_BYTES);
        const parsed = JSON.parse(raw) as Partial<SshTargetStateFile>;
        const next: Record<string, SshTargetRecord> = nullProtoRecord();
        if (parsed && parsed.targets && typeof parsed.targets === "object") {
          for (const [, val] of Object.entries(parsed.targets)) {
            const norm = normalizeSshTargetRecord(val);
            if (norm) next[norm.id] = norm;
          }
        }
        this.targets = next;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          console.warn(`[ssh-targets] Failed to load state file: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.targets = nullProtoRecord();
      }
    });
  }

  private clearTimers(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleActivityPersist(): void {
    if (this.activityPersistTimer || this.stopped) return;
    this.activityPersistTimer = setTimeout(() => {
      this.activityPersistTimer = undefined;
      void this.flushActivityPersist().catch(err => {
        console.warn(
          `[ssh-targets] debounced activity persist failed: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }, this.activityPersistDebounceMs);
    this.activityPersistTimer.unref();
  }

  private async flushActivityPersist(): Promise<void> {
    if (this.activityPersistTimer) {
      clearTimeout(this.activityPersistTimer);
      this.activityPersistTimer = undefined;
    }
    if (!this.activityPersistDirty) return;
    await this.mutex.runExclusive(async () => {
      if (!this.activityPersistDirty) return;
      await this.persistUnlocked();
      this.activityPersistDirty = false;
    });
  }

  start(): void {
    if (!this.enabled) return;
    this.clearTimers();
    this.stopped = false;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.syncWithPeers();
    }, 4_000);
    this.initialTimer.unref();
    this.timer = setInterval(() => {
      void this.syncWithPeers();
    }, this.syncIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.syncPending = false;
    this.clearTimers();
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => {});
    }
    await this.flushActivityPersist().catch(() => {});
  }

  status(): SshTargetSyncStatus {
    const active = this.listTargets();
    const nowMs = Date.now();
    return {
      enabled: this.enabled,
      nodeName: this.options.nodeName,
      totalTargets: active.length,
      onlineTargets: active.filter(t => isSshTargetEffectivelyOnline(t, nowMs)).length,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  listTargets(includeDeleted = false): SshTargetRecord[] {
    return Object.values(this.targets)
      .filter(t => includeDeleted || !t.deleted)
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  listEffectiveTargets(
    includeDeleted = false,
    nowMs = Date.now()
  ): Array<SshTargetRecord & { statusStale?: boolean }> {
    return this.listTargets(includeDeleted).map(t => {
      const effectiveOnline = isSshTargetEffectivelyOnline(t, nowMs);
      const statusStale = Boolean(t.online && !effectiveOnline);
      return {
        ...t,
        online: effectiveOnline,
        ...(statusStale ? { statusStale: true } : {})
      };
    });
  }

  getTarget(idOrDeviceId: string): SshTargetRecord | undefined {
    const id = normalizeSshTargetId(idOrDeviceId);
    const rec = this.targets[id];
    if (!rec || rec.deleted) return undefined;
    return rec;
  }

  private async persistUnlocked(): Promise<void> {
    const payload: SshTargetStateFile = {
      version: 1,
      targets: this.targets
    };
    await atomicWriteUtf8(this.statePath, JSON.stringify(payload, null, 2) + "\n");
  }

  async saveTarget(params: SshTargetSaveParams): Promise<SshTargetRecord> {
    const label = String(params.label || "").trim().slice(0, 120);
    if (!label) throw new Error("SSH target label is required.");
    const host = validateSshHost(params.host);
    const username = validateSshUsername(params.username);
    const port = validateSshPort(params.port);
    const rawId = params.id?.trim() || label || host;
    const id = normalizeSshTargetId(rawId);
    if (!isValidSshTargetId(id)) {
      throw new Error(`Invalid SSH target id derived from "${rawId}".`);
    }

    const record = await this.mutex.runExclusive(async () => {
      const existing = this.targets[id];
      const activeCount = Object.values(this.targets).filter(t => !t.deleted).length;
      if ((!existing || existing.deleted) && activeCount >= MAX_TARGETS) {
        throw new Error(`Maximum SSH target limit (${MAX_TARGETS}) reached.`);
      }
      const now = Date.now();
      const next: SshTargetRecord = {
        id,
        deviceId: `ssh_${id}`,
        label,
        host,
        port,
        username,
        platform: params.platform ? normalizeSshPlatform(params.platform) : existing?.platform || "linux",
        ...(params.viaNode?.trim() ? { viaNode: params.viaNode.trim().slice(0, 128) } : {}),
        ...(params.identityFile?.trim() ? { identityFile: params.identityFile.trim().slice(0, 300) } : {}),
        tags: Array.isArray(params.tags)
          ? Array.from(new Set(params.tags.map(t => String(t).trim().slice(0, 40)).filter(Boolean))).slice(0, 12)
          : existing?.tags || [],
        ...(params.notes?.trim() ? { notes: params.notes.trim().slice(0, 500) } : {}),
        online: existing && !existing.deleted && existing.host === host && existing.port === port && existing.username === username
          ? existing.online
          : false,
        ...(existing?.lastCheckedAtMs ? { lastCheckedAtMs: existing.lastCheckedAtMs } : {}),
        ...(existing?.lastSeenAtMs ? { lastSeenAtMs: existing.lastSeenAtMs } : {}),
        ...(existing?.remoteHostname ? { remoteHostname: existing.remoteHostname } : {}),
        ...(existing?.remoteOs ? { remoteOs: existing.remoteOs } : {}),
        ...(existing && !existing.deleted && existing.host === host && existing.port === port && existing.username === username
          ? {
              ...(existing.syncedKeysHash ? { syncedKeysHash: existing.syncedKeysHash } : {}),
              ...(typeof existing.syncedKeyCount === "number" ? { syncedKeyCount: existing.syncedKeyCount } : {}),
              ...(existing.lastKeySyncAtMs ? { lastKeySyncAtMs: existing.lastKeySyncAtMs } : {}),
              ...(existing.lastKeySyncError !== undefined ? { lastKeySyncError: existing.lastKeySyncError } : {})
            }
          : {}),
        originNode: this.options.nodeName,
        createdAtMs: existing && !existing.deleted ? existing.createdAtMs : now,
        updatedAtMs: Math.max(now, (existing?.updatedAtMs || 0) + 1)
      };
      this.targets[id] = next;
      await this.persistUnlocked();
      return next;
    });

    void this.notifyPeers();
    return record;
  }

  async deleteTarget(idOrDeviceId: string): Promise<{ deleted: boolean; id: string }> {
    const id = normalizeSshTargetId(idOrDeviceId);
    const removed = await this.mutex.runExclusive(async () => {
      const existing = this.targets[id];
      if (!existing || existing.deleted) return false;
      const now = Date.now();
      this.targets[id] = {
        ...existing,
        online: false,
        deleted: true,
        originNode: this.options.nodeName,
        updatedAtMs: Math.max(now, existing.updatedAtMs + 1)
      };
      await this.persistUnlocked();
      return true;
    });
    if (removed) void this.notifyPeers();
    return { deleted: removed, id };
  }

  async recordProbeResult(idOrDeviceId: string, probe: SshTargetProbeResult): Promise<SshTargetRecord | undefined> {
    const id = normalizeSshTargetId(idOrDeviceId);
    const updated = await this.mutex.runExclusive(async () => {
      const existing = this.targets[id];
      if (!existing || existing.deleted) return undefined;
      const now = Date.now();
      const next: SshTargetRecord = {
        ...existing,
        online: probe.ok,
        lastCheckedAtMs: now,
        lastSeenAtMs: probe.ok ? now : existing.lastSeenAtMs,
        lastError: probe.ok ? null : (probe.error || "SSH probe failed").slice(0, 400),
        platform: probe.ok && probe.platform && probe.platform !== "unknown" ? probe.platform : existing.platform,
        remoteHostname: probe.ok && probe.remoteHostname ? probe.remoteHostname : existing.remoteHostname,
        remoteOs: probe.ok && probe.remoteOs ? probe.remoteOs : existing.remoteOs,
        updatedAtMs: Math.max(now, existing.updatedAtMs + 1)
      };
      this.targets[id] = next;
      await this.persistUnlocked();
      return next;
    });
    if (updated) void this.notifyPeers();
    return updated;
  }

  async recordKeySyncResult(
    idOrDeviceId: string,
    result: { ok: boolean; keysHash: string; keyCount: number; error?: string | null }
  ): Promise<SshTargetRecord | undefined> {
    const id = normalizeSshTargetId(idOrDeviceId);
    const updated = await this.mutex.runExclusive(async () => {
      const existing = this.targets[id];
      if (!existing || existing.deleted) return undefined;
      const now = Date.now();
      const next: SshTargetRecord = {
        ...existing,
        ...(result.ok
          ? {
              syncedKeysHash: result.keysHash,
              syncedKeyCount: result.keyCount,
              lastKeySyncAtMs: now,
              lastKeySyncError: null,
              online: true,
              lastCheckedAtMs: now,
              lastSeenAtMs: now,
              lastError: null
            }
          : {
              lastKeySyncAtMs: now,
              lastKeySyncError: (result.error || "Key sync failed").slice(0, 400)
            }),
        updatedAtMs: Math.max(now, existing.updatedAtMs + 1)
      };
      this.targets[id] = next;
      await this.persistUnlocked();
      return next;
    });
    if (updated) void this.notifyPeers();
    return updated;
  }

  async markActivity(idOrDeviceId: string, ok: boolean, error?: string): Promise<void> {
    const id = normalizeSshTargetId(idOrDeviceId);
    let shouldScheduleDebounce = false;
    let shouldNotifyPeers = false;
    await this.mutex.runExclusive(async () => {
      const existing = this.targets[id];
      if (!existing || existing.deleted) return;
      const now = Date.now();
      const onlineChanged = existing.online !== ok;
      const nextError = ok ? null : (error || existing.lastError || null);
      const errorChanged = existing.lastError !== nextError;
      this.targets[id] = {
        ...existing,
        online: ok,
        lastCheckedAtMs: now,
        lastSeenAtMs: ok ? now : existing.lastSeenAtMs,
        lastError: nextError,
        ...(onlineChanged || errorChanged
          ? { updatedAtMs: Math.max(now, existing.updatedAtMs + 1) }
          : {})
      };
      if (onlineChanged || errorChanged || this.activityPersistDebounceMs === 0) {
        if (this.activityPersistTimer) {
          clearTimeout(this.activityPersistTimer);
          this.activityPersistTimer = undefined;
        }
        this.activityPersistDirty = false;
        await this.persistUnlocked();
        if (onlineChanged || errorChanged) {
          shouldNotifyPeers = true;
        }
      } else {
        this.activityPersistDirty = true;
        shouldScheduleDebounce = true;
      }
    });
    if (shouldNotifyPeers) {
      void this.notifyPeers();
    }
    if (shouldScheduleDebounce) {
      this.scheduleActivityPersist();
    }
  }

  private async mergeRemoteTargets(remoteTargets: Record<string, unknown>): Promise<number> {
    return this.mutex.runExclusive(async () => {
      let applied = 0;
      for (const [, raw] of Object.entries(remoteTargets)) {
        const rec = normalizeSshTargetRecord(raw);
        if (!rec) continue;
        if (!isValidRemoteTimestamp(rec.updatedAtMs, Date.now())) continue;
        const local = this.targets[rec.id];
        const shouldAdopt =
          !local ||
          rec.updatedAtMs > local.updatedAtMs ||
          (rec.updatedAtMs === local.updatedAtMs && Boolean(rec.deleted) && !local.deleted) ||
          (rec.updatedAtMs === local.updatedAtMs &&
            Boolean(rec.deleted) === Boolean(local.deleted) &&
            rec.originNode > local.originNode);
        if (shouldAdopt) {
          this.targets[rec.id] = rec;
          applied++;
        }
      }
      if (applied > 0) {
        this.activityPersistDirty = false;
        await this.persistUnlocked();
      }
      return applied;
    });
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!this.enabled) return false;
    if (url.pathname !== PEER_STATE_PATH && url.pathname !== PEER_NOTIFY_PATH) {
      return false;
    }

    const requestTarget = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(
      req,
      requestTarget,
      this.options.clusterId,
      this.options.clusterKey
    );
    if (!auth.ok) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === PEER_STATE_PATH) {
      const body = JSON.stringify({
        version: 1,
        nodeName: this.options.nodeName,
        targets: this.targets
      });
      const sig = signPeerResponse(this.options.clusterId, this.options.clusterKey, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    if (req.method === "POST" && url.pathname === PEER_NOTIFY_PATH) {
      void this.syncWithPeers();
      const body = JSON.stringify({ ok: true });
      const sig = signPeerResponse(this.options.clusterId, this.options.clusterKey, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return true;
  }

  async notifyPeers(): Promise<void> {
    if (!this.enabled || !this.options.clusterKey) return;
    let peers: string[];
    try {
      peers = await this.options.resolvePeers();
    } catch {
      return;
    }
    await Promise.allSettled(
      peers.map(async peerBase => {
        const auth = createPeerRequestAuth(
          this.options.clusterId,
          this.options.clusterKey,
          "POST",
          peerBase,
          PEER_NOTIFY_PATH
        );
        await httpRequestBuffer(
          `${peerBase.replace(/\/+$/, "")}${PEER_NOTIFY_PATH}`,
          "POST",
          16 * 1024,
          3_000,
          auth.headers
        );
      })
    );
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number; error: string | null }> {
    if (!this.enabled || this.stopped || !this.options.clusterKey) {
      return { peersReached: 0, applied: 0, error: null };
    }
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }
    const run = (async () => {
      let lastResult = { peersReached: 0, applied: 0, error: null as string | null };
      do {
        this.syncPending = false;
        let peersReached = 0;
        let totalApplied = 0;
        let lastError: string | null = null;
        try {
          const peers = await this.options.resolvePeers();
          for (const peerBase of peers) {
            if (this.stopped) break;
            try {
              const auth = createPeerRequestAuth(
                this.options.clusterId,
                this.options.clusterKey,
                "GET",
                peerBase,
                PEER_STATE_PATH
              );
              const res = await httpRequestBuffer(
                `${peerBase.replace(/\/+$/, "")}${PEER_STATE_PATH}`,
                "GET",
                MAX_STATE_BYTES,
                5_000,
                auth.headers
              );
              if (!res || res.status !== 200) continue;
              const providedSig =
                typeof res.headers["x-nomsod-peer-sig"] === "string"
                  ? res.headers["x-nomsod-peer-sig"]
                  : undefined;
              if (
                !verifyPeerResponseSig(
                  this.options.clusterId,
                  this.options.clusterKey,
                  auth.reqNonce,
                  res.status,
                  res.body,
                  providedSig
                )
              ) {
                continue;
              }
              const rawText = res.body.toString("utf8");
              const parsed = JSON.parse(rawText) as { targets?: Record<string, unknown> };
              peersReached++;
              if (parsed && parsed.targets && typeof parsed.targets === "object") {
                totalApplied += await this.mergeRemoteTargets(parsed.targets);
              }
            } catch (err) {
              lastError = err instanceof Error ? err.message : String(err);
            }
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
        this.lastSyncAt = new Date().toISOString();
        this.lastSyncPeersReached = peersReached;
        this.lastSyncApplied = totalApplied;
        this.lastSyncError = peersReached > 0 ? null : lastError;
        lastResult = { peersReached, applied: totalApplied, error: this.lastSyncError };
      } while (this.syncPending && !this.stopped);
      return lastResult;
    })();
    this.syncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = undefined;
    }
  }
}

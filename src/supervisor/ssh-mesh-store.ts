import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import {
  normalizeSshMeshRecord,
  type SshMeshNodeRecord,
  type SshMeshStateFile,
  type SshMeshSyncStatus
} from "../shared/ssh-mesh-types.js";
import { createCoalescedSyncController, type CoalescedSyncController } from "./cluster-store-sync-core.js";
import {
  assertNoSymlinkInside,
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

const MAX_NODES = 128;
const MAX_REVOKED_NODES = 1_024;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const PEER_STATE_PATH = "/internal/ssh-mesh/state";
const PEER_NOTIFY_PATH = "/internal/ssh-mesh/notify";

export interface ClusterSshMeshStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId: string;
  clusterKey: string;
  stateFilePath?: string;
  resolvePeers: () => Promise<string[]>;
  syncIntervalMs?: number;
  onChange?: (nodes: SshMeshNodeRecord[]) => void;
  enabled?: boolean;
}

function recordSemanticEqual(a: SshMeshNodeRecord, b: SshMeshNodeRecord): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.displayName === b.displayName &&
    a.alias === b.alias &&
    a.hostname === b.hostname &&
    a.platform === b.platform &&
    a.sshUser === b.sshUser &&
    a.sshPort === b.sshPort &&
    (a.tailscaleIp || "") === (b.tailscaleIp || "") &&
    a.clientPublicKey === b.clientPublicKey &&
    a.sshdListening === b.sshdListening &&
    (a.windowsAdminKeysMode || "") === (b.windowsAdminKeysMode || "") &&
    Boolean(a.revoked) === Boolean(b.revoked) &&
    a.lanIps.length === b.lanIps.length &&
    a.lanIps.every((ip, idx) => ip === b.lanIps[idx]) &&
    a.hostPublicKeys.length === b.hostPublicKeys.length &&
    a.hostPublicKeys.every((k, idx) => k === b.hostPublicKeys[idx])
  );
}

export class ClusterSshMeshStore {
  private readonly statePath: string;
  private readonly mutex = new AsyncMutex();
  private readonly enabled: boolean;
  private readonly syncIntervalMs: number;
  private readonly syncController: CoalescedSyncController<{ peersReached: number; applied: number; error: string | null }>;
  private nodes: Record<string, SshMeshNodeRecord> = nullProtoRecord();
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(private readonly options: ClusterSshMeshStoreOptions) {
    this.enabled = options.enabled !== false;
    this.statePath = options.stateFilePath
      ? path.resolve(options.stateFilePath)
      : path.join(options.rootDir, "data", "ssh-mesh.json");
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 60_000);
    this.syncController = createCoalescedSyncController({
      runOnce: () => this.syncWithPeersOnce(),
      emptyResult: () => ({ peersReached: 0, applied: 0, error: null }),
      intervalMs: this.syncIntervalMs,
      initialDelayMs: 2_500,
      canRun: () => this.enabled && Boolean(this.options.clusterKey)
    });
  }

  async initialize(): Promise<void> {
    if (!this.enabled) return;
    await this.mutex.runExclusive(async () => {
      try {
        const raw = await readBoundedUtf8File(
          this.statePath,
          path.dirname(this.statePath),
          MAX_STATE_BYTES
        );
        const parsed = JSON.parse(raw) as Partial<SshMeshStateFile>;
        const next = nullProtoRecord<SshMeshNodeRecord>();
        if (parsed && parsed.nodes && typeof parsed.nodes === "object" && !Array.isArray(parsed.nodes)) {
          let activeCount = 0;
          let revokedCount = 0;
          for (const candidate of Object.values(parsed.nodes)) {
            const normalized = normalizeSshMeshRecord(candidate);
            if (!normalized) continue;
            if (normalized.revoked) {
              if (revokedCount >= MAX_REVOKED_NODES) continue;
              next[normalized.deviceId] = normalized;
              revokedCount += 1;
            } else {
              if (activeCount >= MAX_NODES) continue;
              next[normalized.deviceId] = normalized;
              activeCount += 1;
            }
          }
        }
        this.nodes = next;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(
            `[ssh-mesh] failed to load ${this.statePath}; starting fresh: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        this.nodes = nullProtoRecord();
      }
    });
  }

  private started = false;

  start(): void {
    if (!this.enabled || this.started) return;
    this.started = true;
    this.syncController.start();
  }

  async stop(): Promise<void> {
    this.started = false;
    await this.syncController.stop();
  }

  listNodes(includeRevoked = true): SshMeshNodeRecord[] {
    const values = Object.values(this.nodes);
    const filtered = includeRevoked ? values : values.filter(n => !n.revoked);
    return filtered
      .map(n => ({ ...n, lanIps: [...n.lanIps], hostPublicKeys: [...n.hostPublicKeys] }))
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }

  private static extractKeyBody(rawKey: string | undefined): string {
    const trimmed = String(rawKey || "").trim();
    if (!trimmed) return "";
    const parts = trimmed.split(/\s+/);
    return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : trimmed;
  }

  listDedupedNodes(includeRevoked = false): SshMeshNodeRecord[] {
    const all = Object.values(this.nodes);
    const activeByHostKey = new Map<string, SshMeshNodeRecord>();
    const revokedList: SshMeshNodeRecord[] = [];
    for (const n of all) {
      if (n.revoked) {
        if (includeRevoked) revokedList.push(n);
        continue;
      }
      const keyBody = ClusterSshMeshStore.extractKeyBody(n.clientPublicKey) || n.deviceId;
      const dedupeKey = `${(n.hostname || n.deviceId).trim().toLowerCase()}:${keyBody}`;
      const prev = activeByHostKey.get(dedupeKey);
      if (!prev || (n.updatedAtMs || 0) > (prev.updatedAtMs || 0)) {
        activeByHostKey.set(dedupeKey, n);
      }
    }
    return [...activeByHostKey.values(), ...revokedList].sort((a, b) =>
      a.deviceId.localeCompare(b.deviceId)
    );
  }

  status(): SshMeshSyncStatus {
    const all = Object.values(this.nodes);
    const revokedNodes = all.filter(n => n.revoked).length;
    const activeNodes = this.listDedupedNodes(false).length;
    return {
      enabled: this.enabled,
      nodeName: this.options.nodeName,
      activeNodes,
      revokedNodes,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  private countActiveNodes(): number {
    let count = 0;
    for (const node of Object.values(this.nodes)) {
      if (!node.revoked) count += 1;
    }
    return count;
  }

  private countRevokedNodes(): number {
    let count = 0;
    for (const node of Object.values(this.nodes)) {
      if (node.revoked) count += 1;
    }
    return count;
  }

  private async persistUnlocked(): Promise<void> {
    const payload: SshMeshStateFile = {
      version: 1,
      nodes: Object.fromEntries(
        Object.entries(this.nodes).sort(([a], [b]) => a.localeCompare(b))
      )
    };
    await assertNoSymlinkInside(this.statePath, path.dirname(this.statePath));
    await atomicWriteUtf8(this.statePath, JSON.stringify(payload, null, 2) + "\n");
  }

  /**
   * Records or updates an authenticated device's own SSH mesh entry.
   * Returns true if the stored state changed and peers/agents should be notified.
   */
  async upsertNode(
    raw: unknown,
    opts?: { allowUnrevoke?: boolean }
  ): Promise<{ changed: boolean; node: SshMeshNodeRecord }> {
    const normalized = normalizeSshMeshRecord(raw);
    if (!normalized) {
      throw new Error("Invalid SSH mesh node record.");
    }
    if (normalized.revoked) {
      throw new Error("Invalid SSH mesh publish: use revokeNode to revoke a device.");
    }

    const result = await this.mutex.runExclusive(async () => {
      const now = Date.now();
      const existing = this.nodes[normalized.deviceId];
      if (existing?.revoked && !opts?.allowUnrevoke) {
        throw new Error(
          `SSH mesh device "${normalized.deviceId}" is revoked and cannot self-unrevoke.`
        );
      }
      const becomesActive = !existing || Boolean(existing.revoked);
      if (becomesActive && this.countActiveNodes() >= MAX_NODES) {
        throw new Error(`SSH mesh exceeds maximum active entries (${MAX_NODES}).`);
      }

      if (existing && !existing.revoked && recordSemanticEqual(existing, normalized)) {
        return { changed: false, node: existing };
      }

      const nextTimestamp = existing
        ? Math.max(now, existing.updatedAtMs + 1)
        : Math.min(normalized.updatedAtMs || now, now);
      const stored: SshMeshNodeRecord = {
        ...normalized,
        updatedAtMs: nextTimestamp
      };
      this.nodes[stored.deviceId] = stored;
      await this.persistUnlocked();
      return { changed: true, node: stored };
    });

    if (result.changed) {
      this.notifyListeners();
      void this.notifyPeers();
    }
    return result;
  }

  async revokeNode(deviceId: string): Promise<{ changed: boolean; node: SshMeshNodeRecord }> {
    const id = String(deviceId || "").trim();
    if (!id) throw new Error("Missing deviceId to revoke.");

    const result = await this.mutex.runExclusive(async () => {
      const existing = this.nodes[id];
      if (!existing) {
        throw new Error(`SSH mesh node not found: ${id}`);
      }
      if (existing.revoked) {
        return { changed: false, node: existing };
      }
      const now = Date.now();
      const targetKeyBody = ClusterSshMeshStore.extractKeyBody(existing.clientPublicKey);
      const next: SshMeshNodeRecord = {
        ...existing,
        // Keep clientPublicKey so ssh.sync_keys can prune revoked keys from agentless SSH targets
        hostPublicKeys: [],
        revoked: true,
        updatedAtMs: Math.max(now, existing.updatedAtMs + 1)
      };
      this.nodes[id] = next;
      // Also revoke any duplicate active records sharing the exact same public key body
      if (targetKeyBody) {
        for (const [otherId, other] of Object.entries(this.nodes)) {
          if (otherId === id || other.revoked) continue;
          if (ClusterSshMeshStore.extractKeyBody(other.clientPublicKey) === targetKeyBody) {
            this.nodes[otherId] = {
              ...other,
              hostPublicKeys: [],
              revoked: true,
              updatedAtMs: Math.max(now, other.updatedAtMs + 1)
            };
          }
        }
      }
      await this.persistUnlocked();
      return { changed: true, node: next };
    });

    if (result.changed) {
      this.notifyListeners();
      void this.notifyPeers();
    }
    return result;
  }

  async mergeRemoteNodes(candidates: unknown[]): Promise<number> {
    if (!Array.isArray(candidates) || candidates.length === 0) return 0;
    const nowMs = Date.now();
    const applied = await this.mutex.runExclusive(async () => {
      let count = 0;
      for (const candidate of candidates) {
        const remote = normalizeSshMeshRecord(candidate);
        if (!remote) continue;
        if (!isValidRemoteTimestamp(remote.updatedAtMs, nowMs)) continue;

        const existing = this.nodes[remote.deviceId];
        if (!existing) {
          if (remote.revoked) {
            if (this.countRevokedNodes() >= MAX_REVOKED_NODES) continue;
          } else {
            if (this.countActiveNodes() >= MAX_NODES) continue;
          }
          this.nodes[remote.deviceId] = remote;
          count += 1;
          continue;
        }
        if (existing.revoked && !remote.revoked) {
          // Never allow peer sync (or clock skew) to silently resurrect a locally revoked device.
          continue;
        }
        if (remote.revoked && !existing.revoked) {
          // Revocation is irreversible and wins unconditionally even under minor peer clock skew.
          this.nodes[remote.deviceId] = {
            ...remote,
            clientPublicKey: remote.clientPublicKey || existing.clientPublicKey,
            updatedAtMs: Math.max(remote.updatedAtMs, existing.updatedAtMs + 1)
          };
          count += 1;
          continue;
        }
        const remoteTieKey = `${remote.clientPublicKey}\0${remote.alias}\0${remote.hostname}\0${remote.tailscaleIp || ""}`;
        const existingTieKey = `${existing.clientPublicKey}\0${existing.alias}\0${existing.hostname}\0${existing.tailscaleIp || ""}`;
        if (
          remote.updatedAtMs > existing.updatedAtMs ||
          (remote.updatedAtMs === existing.updatedAtMs && remoteTieKey > existingTieKey)
        ) {
          this.nodes[remote.deviceId] = remote;
          count += 1;
        }
      }
      if (count > 0) {
        await this.persistUnlocked();
      }
      return count;
    });

    if (applied > 0) {
      this.notifyListeners();
    }
    return applied;
  }

  private notifyListeners(): void {
    if (!this.options.onChange) return;
    try {
      this.options.onChange(this.listNodes(true));
    } catch (error) {
      console.warn(
        `[ssh-mesh] onChange listener failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  async syncWithPeers(): Promise<{ peersReached: number; applied: number; error: string | null }> {
    return this.syncController.runNow();
  }

  private async syncWithPeersOnce(): Promise<{ peersReached: number; applied: number; error: string | null }> {
    let peersReached = 0;
    let totalApplied = 0;
    let lastError: string | null = null;
    try {
      const peers = await this.options.resolvePeers();
      for (const baseUrl of peers) {
        if (this.syncController.isStopped()) break;
        try {
          const auth = createPeerRequestAuth(
            this.options.clusterId,
            this.options.clusterKey,
            "GET",
            baseUrl,
            PEER_STATE_PATH
          );
          const res = await httpRequestBuffer(
            baseUrl.replace(/\/+$/, "") + PEER_STATE_PATH,
            "GET",
            MAX_STATE_BYTES,
            4_000,
            auth.headers
          );
          if (!res || res.status !== 200) continue;
          const sig = typeof res.headers["x-nomsod-peer-sig"] === "string"
            ? res.headers["x-nomsod-peer-sig"]
            : undefined;
          if (!verifyPeerResponseSig(this.options.clusterId, this.options.clusterKey, auth.reqNonce, res.status, res.body, sig)) {
            continue;
          }
          peersReached += 1;
          const payload = JSON.parse(res.body.toString("utf8")) as { nodes?: unknown[] };
          if (Array.isArray(payload.nodes)) {
            totalApplied += await this.mergeRemoteNodes(payload.nodes);
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    this.lastSyncAt = new Date().toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = totalApplied;
    this.lastSyncError = lastError;
    if (totalApplied > 0) {
      console.log(`[ssh-mesh] applied ${totalApplied} node update(s) from ${peersReached} peer(s)`);
    }
    return { peersReached, applied: totalApplied, error: lastError };
  }

  async notifyPeers(): Promise<void> {
    if (!this.enabled || !this.options.clusterKey) return;
    try {
      const peers = await this.options.resolvePeers();
      await Promise.all(
        peers.map(async baseUrl => {
          try {
            const auth = createPeerRequestAuth(
              this.options.clusterId,
              this.options.clusterKey,
              "POST",
              baseUrl,
              PEER_NOTIFY_PATH
            );
            const res = await httpRequestBuffer(
              baseUrl.replace(/\/+$/, "") + PEER_NOTIFY_PATH,
              "POST",
              4_096,
              2_500,
              auth.headers
            );
            if (res && res.status === 200) {
              const sig = typeof res.headers["x-nomsod-peer-sig"] === "string"
                ? res.headers["x-nomsod-peer-sig"]
                : undefined;
              const valid = verifyPeerResponseSig(this.options.clusterId, this.options.clusterKey, auth.reqNonce, res.status, res.body, sig);
              if (!valid) {
                console.warn(`[ssh-mesh] invalid peer notify response signature from ${baseUrl}`);
              }
            }
          } catch {
            // Best-effort push notification; periodic sync reconciles.
          }
        })
      );
    } catch {
      // Ignore resolver errors on fire-and-forget notify.
    }
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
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
      res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === PEER_STATE_PATH) {
      const body = JSON.stringify({ ok: true, version: 1, nodes: this.listNodes(true) });
      const sig = signPeerResponse(this.options.clusterId, this.options.clusterKey, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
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
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    res.writeHead(405, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return true;
  }
}

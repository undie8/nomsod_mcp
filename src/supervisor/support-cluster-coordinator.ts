import { readFileSync } from "node:fs";
import path from "node:path";
import type { AgentHub } from "../gateway/agent-hub.js";
import type { DeviceRegistry } from "../gateway/registry.js";
import type { DashboardDeviceInventoryItem } from "./dashboard.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import { isSshTargetEffectivelyOnline, type ClusterSshTargetStore } from "./ssh-target-store.js";
import type { SupportSessionStore } from "./support-sessions.js";
import type {
  SupportRedeemResult,
  SupportSessionEndResult,
  SupportSessionRecord,
  SupportVerifyResult
} from "../shared/support-types.js";

export type SupportLiveDevice = ReturnType<AgentHub["listDevices"]>[number] & { hostNode?: string };

export interface PeerDeviceInventoryPayload {
  ok?: boolean;
  nodeName?: string;
  localDeviceId?: string;
  version?: string;
  liveDevices?: SupportLiveDevice[];
  knownDevices?: Array<{
    deviceId: string;
    firstPairedAt?: string;
    lastSeenAt?: string;
    nodeRole?: "cluster" | "agent";
    lastDescriptor?: {
      deviceId?: string;
      displayName?: string;
      hostname?: string;
      platform?: string;
      arch?: string;
      version?: string;
      capabilities?: string[];
    };
  }>;
}

export type PeerJsonRequestFn = (
  baseUrl: string,
  method: "GET" | "POST",
  requestTarget: string,
  bodyObj?: unknown,
  timeoutMs?: number,
  maxResponseBytes?: number
) => Promise<{ status: number; json: Record<string, unknown> } | null>;

export interface SupportClusterCoordinatorDeps {
  root: string;
  nodeName: string;
  clusterKey: string;
  registry: Pick<DeviceRegistry, "listRecords" | "markClusterRole">;
  supportSessions: Pick<
    SupportSessionStore,
    | "exportRecords"
    | "mergePeerRecords"
    | "listSessions"
    | "findPendingByRedeemToken"
    | "redeemSession"
    | "renameSession"
    | "revokeSession"
    | "verifySupportToken"
  >;
  peerJsonRequest: PeerJsonRequestFn;
  getHub: () => Pick<AgentHub, "endSupportDevice" | "updateSupportDeviceLabel" | "listDevices">;
  getSshMeshStore: () => Pick<ClusterSshMeshStore, "listNodes">;
  getSshTargetStore: () => Pick<ClusterSshTargetStore, "listTargets">;
  getResolveAuthenticatedPeers: () => () => Promise<string[]>;
}

const VALID_SUPPORT_REDEEM_REASONS = new Set<"invalid" | "expired" | "revoked" | "already_redeemed">([
  "invalid",
  "expired",
  "revoked",
  "already_redeemed"
]);

function parseSupportRedeemReason(raw: unknown): "invalid" | "expired" | "revoked" | "already_redeemed" {
  if (typeof raw === "string" && VALID_SUPPORT_REDEEM_REASONS.has(raw as "invalid" | "expired" | "revoked" | "already_redeemed")) {
    return raw as "invalid" | "expired" | "revoked" | "already_redeemed";
  }
  return "invalid";
}

const MAX_PEER_INVENTORY_ITEMS = 1_000;

function hasStringDeviceId(item: unknown): item is { deviceId: string } {
  return (
    Boolean(item) &&
    typeof item === "object" &&
    typeof (item as { deviceId?: unknown }).deviceId === "string" &&
    ((item as { deviceId: string }).deviceId.trim().length > 0)
  );
}

function parsePeerDeviceInventoryPayload(raw: Record<string, unknown>): PeerDeviceInventoryPayload {
  return {
    ok: typeof raw.ok === "boolean" ? raw.ok : undefined,
    nodeName: typeof raw.nodeName === "string" ? raw.nodeName : undefined,
    localDeviceId: typeof raw.localDeviceId === "string" ? raw.localDeviceId : undefined,
    version: typeof raw.version === "string" ? raw.version : undefined,
    liveDevices: Array.isArray(raw.liveDevices)
      ? (raw.liveDevices.filter(hasStringDeviceId).slice(0, MAX_PEER_INVENTORY_ITEMS) as SupportLiveDevice[])
      : undefined,
    knownDevices: Array.isArray(raw.knownDevices)
      ? (raw.knownDevices.filter(hasStringDeviceId).slice(0, MAX_PEER_INVENTORY_ITEMS) as PeerDeviceInventoryPayload["knownDevices"])
      : undefined
  };
}

export function createSupportClusterCoordinator(deps: SupportClusterCoordinatorDeps) {
  const {
    root,
    nodeName,
    clusterKey,
    registry,
    supportSessions,
    peerJsonRequest,
    getHub,
    getSshMeshStore,
    getSshTargetStore,
    getResolveAuthenticatedPeers
  } = deps;

  let cachedLocalDeviceId: string | undefined;
  function getLocalDeviceId(): string | undefined {
    if (cachedLocalDeviceId) return cachedLocalDeviceId;
    try {
      const raw = readFileSync(path.join(root, "data", "device.json"), "utf8");
      const parsed = JSON.parse(raw) as { deviceId?: string };
      if (typeof parsed?.deviceId === "string" && parsed.deviceId.trim()) {
        cachedLocalDeviceId = parsed.deviceId.trim();
        return cachedLocalDeviceId;
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  async function syncSupportSessionsWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (!clusterKey) return { peersReached: 0, applied: 0 };
    let peers: string[];
    try {
      peers = await getResolveAuthenticatedPeers()();
    } catch {
      return { peersReached: 0, applied: 0 };
    }
    if (peers.length === 0) return { peersReached: 0, applied: 0 };

    const hub = getHub();
    const localRecords = supportSessions.exportRecords();
    let peersReached = 0;
    let totalApplied = 0;

    await Promise.all(
      peers.map(async baseUrl => {
        const res = await peerJsonRequest(
          baseUrl,
          "POST",
          "/internal/support/sync",
          { records: localRecords },
          5_000,
          4 * 1024 * 1024
        );
        if (!res || res.status !== 200 || !res.json?.ok) return;
        peersReached += 1;
        if (Array.isArray(res.json.records)) {
          const merged = await supportSessions.mergePeerRecords(res.json.records);
          totalApplied += merged.applied;
          for (const revokedDeviceId of merged.newlyRevokedDeviceIds) {
            void hub.endSupportDevice(revokedDeviceId, "revoked_via_peer_sync");
          }
          if (merged.applied > 0) {
            for (const rec of supportSessions.listSessions()) {
              if (rec.status !== "revoked") {
                hub.updateSupportDeviceLabel(rec.deviceId, rec.label);
              }
            }
          }
        }
      })
    );

    return { peersReached, applied: totalApplied };
  }

  async function redeemSupportTokenAuthoritative(rawToken: string): Promise<SupportRedeemResult> {
    let pending = supportSessions.findPendingByRedeemToken(rawToken);
    if (!pending && clusterKey) {
      await syncSupportSessionsWithPeers();
      pending = supportSessions.findPendingByRedeemToken(rawToken);
    }

    if (pending && (pending.originNode === nodeName || !clusterKey)) {
      const res = await supportSessions.redeemSession(rawToken);
      if (res.ok) {
        void syncSupportSessionsWithPeers();
      }
      return res;
    }

    if (clusterKey) {
      let peers: string[] = [];
      try {
        peers = await getResolveAuthenticatedPeers()();
      } catch {}

      for (const baseUrl of peers) {
        const res = await peerJsonRequest(
          baseUrl,
          "POST",
          "/internal/support/redeem",
          { redeemToken: rawToken },
          5_000,
          256 * 1024
        );
        if (!res) continue;
        if (res.status === 200 && res.json?.ok && res.json.session && typeof res.json.supportToken === "string") {
          const remoteSession = res.json.session as SupportSessionRecord;
          await supportSessions.mergePeerRecords([remoteSession]);
          return {
            ok: true,
            session: remoteSession,
            supportToken: res.json.supportToken
          };
        }
        if (res.status === 401 && typeof res.json?.reason === "string") {
          return {
            ok: false,
            reason: parseSupportRedeemReason(res.json.reason)
          };
        }
      }
    }

    if (pending && pending.originNode !== nodeName) {
      return { ok: false, reason: "invalid" };
    }

    const localRes = await supportSessions.redeemSession(rawToken);
    if (localRes.ok) {
      void syncSupportSessionsWithPeers();
    }
    return localRes;
  }

  async function fetchPeerDeviceInventories(): Promise<PeerDeviceInventoryPayload[]> {
    if (!clusterKey) return [];
    let peers: string[];
    try {
      peers = await getResolveAuthenticatedPeers()();
    } catch {
      return [];
    }
    if (peers.length === 0) return [];
    const results = await Promise.all(
      peers.map(async baseUrl => {
        const res = await peerJsonRequest(baseUrl, "GET", "/internal/devices/inventory", undefined, 3_000, 2 * 1024 * 1024);
        if (!res || res.status !== 200 || !res.json?.ok) return null;
        return parsePeerDeviceInventoryPayload(res.json);
      })
    );
    return results.filter((r): r is PeerDeviceInventoryPayload => Boolean(r));
  }

  async function fetchPeerSupportDevices(): Promise<SupportLiveDevice[]> {
    if (!clusterKey) return [];
    let peers: string[];
    try {
      peers = await getResolveAuthenticatedPeers()();
    } catch {
      return [];
    }
    if (peers.length === 0) return [];

    const results = await Promise.all(
      peers.map(async baseUrl => {
        const res = await peerJsonRequest(baseUrl, "GET", "/internal/support/devices", undefined, 3_000, 1024 * 1024);
        if (!res || res.status !== 200 || !Array.isArray(res.json?.devices)) return [];
        const hostNode = typeof res.json.nodeName === "string" ? res.json.nodeName : undefined;
        return (res.json.devices as SupportLiveDevice[]).map(d => ({
          ...d,
          ...(hostNode ? { hostNode } : {})
        }));
      })
    );
    return results.flat();
  }

  async function buildDeviceInventoryAcrossCluster(): Promise<DashboardDeviceInventoryItem[]> {
    const hub = getHub();
    const sshMeshStore = getSshMeshStore();
    const sshTargetStore = getSshTargetStore();
    const localDevId = getLocalDeviceId();
    const [peerInventories, peerSupportLive] = await Promise.all([
      fetchPeerDeviceInventories(),
      fetchPeerSupportDevices()
    ]);

    const clusterDeviceIds = new Set<string>();
    if (localDevId) clusterDeviceIds.add(localDevId);
    for (const peer of peerInventories) {
      if (peer.localDeviceId) clusterDeviceIds.add(peer.localDeviceId);
    }

    const byId = new Map<string, DashboardDeviceInventoryItem>();

    const pickLatestIso = (a?: string, b?: string): string | undefined => {
      if (!a) return b;
      if (!b) return a;
      const am = Date.parse(a);
      const bm = Date.parse(b);
      if (!Number.isFinite(am)) return b;
      if (!Number.isFinite(bm)) return a;
      return bm > am ? b : a;
    };

    const upsertStandard = (item: Omit<DashboardDeviceInventoryItem, "category"> & { explicitCluster?: boolean }) => {
      const existing = byId.get(item.deviceId);
      const isCluster = Boolean(
        item.explicitCluster ||
        existing?.category === "cluster" ||
        clusterDeviceIds.has(item.deviceId)
      );
      const category: "cluster" | "agent" = isCluster ? "cluster" : "agent";
      if (!existing) {
        byId.set(item.deviceId, {
          deviceId: item.deviceId,
          displayName: item.displayName || item.hostname || item.deviceId,
          hostname: item.hostname,
          category,
          platform: item.platform || "unknown",
          arch: item.arch || "unknown",
          version: item.version,
          online: item.online,
          lastSeenAt: item.lastSeenAt,
          firstPairedAt: item.firstPairedAt,
          capabilities: item.capabilities ?? []
        });
        return;
      }
      const online = existing.online || item.online;
      const lastSeenAt = pickLatestIso(existing.lastSeenAt, item.lastSeenAt);
      const newer = item.online && !existing.online
        ? true
        : (!item.online && existing.online
          ? false
          : lastSeenAt === item.lastSeenAt);
      byId.set(item.deviceId, {
        deviceId: existing.deviceId,
        displayName: (newer ? item.displayName : existing.displayName) || existing.displayName,
        hostname: (newer ? item.hostname : existing.hostname) || existing.hostname,
        category,
        platform: (newer ? item.platform : existing.platform) || existing.platform,
        arch: (newer ? item.arch : existing.arch) || existing.arch,
        version: (newer ? item.version : existing.version) || existing.version,
        online,
        lastSeenAt,
        firstPairedAt: existing.firstPairedAt && item.firstPairedAt
          ? (Date.parse(item.firstPairedAt) < Date.parse(existing.firstPairedAt) ? item.firstPairedAt : existing.firstPairedAt)
          : (existing.firstPairedAt || item.firstPairedAt),
        capabilities: (newer && item.capabilities && item.capabilities.length > 0)
          ? item.capabilities
          : (existing.capabilities ?? [])
      });
    };

    // 1. Local + peer persisted registry records
    for (const r of registry.listRecords()) {
      if (r.deviceId.startsWith("support_")) continue;
      const desc = r.lastDescriptor;
      upsertStandard({
        deviceId: r.deviceId,
        displayName: desc?.displayName || desc?.hostname || r.deviceId,
        hostname: desc?.hostname,
        platform: desc?.platform || "unknown",
        arch: desc?.arch || "unknown",
        version: desc?.version,
        online: false,
        lastSeenAt: r.lastSeenAt,
        firstPairedAt: r.firstPairedAt,
        capabilities: desc?.capabilities ?? [],
        explicitCluster: r.nodeRole === "cluster"
      });
    }
    for (const peer of peerInventories) {
      for (const r of peer.knownDevices || []) {
        if (!r?.deviceId || r.deviceId.startsWith("support_")) continue;
        const desc = r.lastDescriptor;
        upsertStandard({
          deviceId: r.deviceId,
          displayName: desc?.displayName || desc?.hostname || r.deviceId,
          hostname: desc?.hostname,
          platform: desc?.platform || "unknown",
          arch: desc?.arch || "unknown",
          version: desc?.version,
          online: false,
          lastSeenAt: r.lastSeenAt,
          firstPairedAt: r.firstPairedAt,
          capabilities: desc?.capabilities ?? [],
          explicitCluster: r.nodeRole === "cluster"
        });
      }
    }

    // 2. Local + peer live standard devices
    for (const d of hub.listDevices()) {
      if (d.isSupportGuest) continue;
      upsertStandard({
        deviceId: d.deviceId,
        displayName: d.displayName,
        hostname: d.hostname,
        platform: d.platform,
        arch: d.arch,
        version: d.version,
        online: d.online,
        lastSeenAt: d.lastSeenAt,
        capabilities: d.capabilities ?? []
      });
    }
    for (const peer of peerInventories) {
      for (const d of peer.liveDevices || []) {
        if (!d?.deviceId || d.isSupportGuest) continue;
        upsertStandard({
          deviceId: d.deviceId,
          displayName: d.displayName,
          hostname: d.hostname,
          platform: d.platform,
          arch: d.arch,
          version: d.version,
          online: d.online,
          lastSeenAt: d.lastSeenAt,
          capabilities: d.capabilities ?? []
        });
      }
    }

    // Persist cluster role for recognized hubs so they remain categorized as Cluster when offline
    for (const item of byId.values()) {
      if (item.category === "cluster") {
        void registry.markClusterRole(item.deviceId).catch(() => {});
      }
    }

    // Deduplicate stale offline reinstall records that share the same normalized name/hostname + OS/arch as a newer or online record
    const rawStandard = Array.from(byId.values());
    const dedupeKeyFor = (item: DashboardDeviceInventoryItem): string =>
      `${item.category}:${(item.hostname || item.displayName || item.deviceId).trim().toLowerCase()}:${(item.platform || "").trim().toLowerCase()}:${(item.arch || "").trim().toLowerCase()}`;
    const newestByName = new Map<string, DashboardDeviceInventoryItem>();
    for (const item of rawStandard) {
      const key = dedupeKeyFor(item);
      const prev = newestByName.get(key);
      if (!prev) {
        newestByName.set(key, item);
        continue;
      }
      const prevMs = prev.lastSeenAt ? Date.parse(prev.lastSeenAt) : 0;
      const curMs = item.lastSeenAt ? Date.parse(item.lastSeenAt) : 0;
      if ((item.online && !prev.online) || (item.online === prev.online && curMs > prevMs)) {
        newestByName.set(key, item);
      }
    }
    const dedupedStandard = rawStandard.filter(item => {
      if (item.online) return true;
      const key = dedupeKeyFor(item);
      return newestByName.get(key)?.deviceId === item.deviceId;
    });

    // Attach SSH Mesh metadata onto cluster/agent devices (prefer active over revoked, then newest)
    const meshNodesSorted = [...sshMeshStore.listNodes(true)].sort((a, b) => {
      if (Boolean(a.revoked) !== Boolean(b.revoked)) return a.revoked ? 1 : -1;
      return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
    });
    const meshByDeviceId = new Map<string, (typeof meshNodesSorted)[number]>();
    const meshByHost = new Map<string, (typeof meshNodesSorted)[number]>();
    for (const m of meshNodesSorted) {
      if (!meshByDeviceId.has(m.deviceId)) meshByDeviceId.set(m.deviceId, m);
      const h = (m.hostname || "").trim().toLowerCase();
      if (h && !meshByHost.has(h)) meshByHost.set(h, m);
    }
    for (const item of dedupedStandard) {
      const mesh =
        meshByDeviceId.get(item.deviceId) ||
        meshByHost.get((item.hostname || item.displayName || "").trim().toLowerCase());
      if (mesh) {
        item.sshMeshDeviceId = mesh.deviceId;
        item.sshMeshIp = mesh.tailscaleIp || mesh.lanIps?.[0] || undefined;
        item.sshMeshUser = mesh.sshUser || undefined;
        item.sshMeshPort = mesh.sshPort || 22;
        item.sshMeshRevoked = Boolean(mesh.revoked);
      }
    }

    // 3. Remote Support sessions (non-revoked)
    const supportLiveMap = new Map<string, SupportLiveDevice>();
    for (const d of hub.listDevices().filter(dev => dev.isSupportGuest)) {
      supportLiveMap.set(d.deviceId, { ...d, hostNode: nodeName });
    }
    for (const d of peerSupportLive) {
      if (!supportLiveMap.has(d.deviceId) || d.online) {
        supportLiveMap.set(d.deviceId, d);
      }
    }

    const supportItems: DashboardDeviceInventoryItem[] = supportSessions
      .listSessions()
      .filter(s => s.status !== "revoked")
      .map(s => {
        const live = supportLiveMap.get(s.deviceId);
        return {
          deviceId: s.deviceId,
          displayName: s.label || live?.displayName || "Support Guest",
          hostname: live?.hostname,
          category: "support",
          platform: live?.platform || "win32",
          arch: live?.arch || "x64",
          version: live?.version,
          online: Boolean(live?.online),
          lastSeenAt: live?.lastSeenAt || (s.updatedAtMs ? new Date(s.updatedAtMs).toISOString() : undefined),
          firstPairedAt: s.createdAtMs ? new Date(s.createdAtMs).toISOString() : undefined,
          capabilities: live?.capabilities ?? [],
          hostNode: live?.hostNode || s.originNode,
          supportSessionId: s.sessionId,
          supportMode: s.persistent ? "persistent" : "ephemeral",
          supportStatus: s.status,
          expiresAt: s.expiresAtMs !== null ? new Date(s.expiresAtMs).toISOString() : null
        };
      });

    // 4. Agentless SSH Targets
    const nowForSshMs = Date.now();
    const sshTargetItems: DashboardDeviceInventoryItem[] = sshTargetStore.listTargets().map(t => ({
      deviceId: t.deviceId,
      displayName: t.label,
      hostname: t.remoteHostname || t.host,
      category: "ssh",
      platform: t.platform === "windows" ? "win32" : t.platform === "macos" ? "darwin" : t.platform === "linux" ? "linux" : "ssh",
      arch: "ssh",
      version: "agentless-ssh",
      online: isSshTargetEffectivelyOnline(t, nowForSshMs),
      lastSeenAt: t.lastSeenAtMs
        ? new Date(t.lastSeenAtMs).toISOString()
        : t.lastCheckedAtMs
          ? new Date(t.lastCheckedAtMs).toISOString()
          : undefined,
      firstPairedAt: t.createdAtMs ? new Date(t.createdAtMs).toISOString() : undefined,
      capabilities: [
        "system.info",
        "fs.list",
        "fs.read",
        "fs.read_range",
        "fs.write",
        "fs.patch",
        "fs.info",
        "fs.mkdir",
        "fs.move",
        "shell.exec",
        "system.processes",
        "ssh.agentless"
      ],
      hostNode: t.viaNode || nodeName,
      sshTargetId: t.id,
      sshHost: t.host,
      sshPort: t.port,
      sshUsername: t.username,
      sshPlatform: t.platform,
      sshViaNode: t.viaNode,
      sshLastError: t.lastError || undefined,
      sshSyncedKeyCount: t.syncedKeyCount,
      sshLastKeySyncAt: t.lastKeySyncAtMs ? new Date(t.lastKeySyncAtMs).toISOString() : undefined,
      sshLastKeySyncError: t.lastKeySyncError || undefined
    }));

    const all = [...dedupedStandard, ...supportItems, ...sshTargetItems];
    const catOrder = { cluster: 0, agent: 1, support: 2, ssh: 3 } as const;
    all.sort((a, b) => {
      if (catOrder[a.category] !== catOrder[b.category]) return catOrder[a.category] - catOrder[b.category];
      if (a.online !== b.online) return a.online ? -1 : 1;
      const am = a.lastSeenAt ? Date.parse(a.lastSeenAt) : 0;
      const bm = b.lastSeenAt ? Date.parse(b.lastSeenAt) : 0;
      if (bm !== am) return bm - am;
      return a.displayName.localeCompare(b.displayName);
    });
    return all;
  }

  async function forwardSupportRequestToPeers(
    deviceId: string,
    method: string,
    params: unknown,
    timeoutMs?: number
  ): Promise<unknown> {
    if (!clusterKey) {
      throw new Error(`Device is offline or unknown: ${deviceId}`);
    }
    const peers = await getResolveAuthenticatedPeers()();
    const forwardTimeout = Math.min(330_000, (timeoutMs ?? 120_000) + 10_000);

    for (const baseUrl of peers) {
      const res = await peerJsonRequest(
        baseUrl,
        "POST",
        "/internal/support/request",
        { deviceId, method, params, timeoutMs },
        forwardTimeout,
        20 * 1024 * 1024
      );
      if (!res) continue;
      if (res.status === 404 && res.json?.error === "device_not_local") {
        continue;
      }
      if (res.status >= 200 && res.status < 300 && res.json?.ok) {
        return res.json.result;
      }
      throw new Error(
        (typeof res.json?.error === "string" && res.json.error) ||
          `Remote support request failed: HTTP ${res.status}`
      );
    }

    throw new Error(`Device is offline or unknown: ${deviceId}`);
  }

  async function renameSupportSessionAcrossCluster(
    sessionIdOrDeviceId: string,
    label: string
  ): Promise<{ ok: boolean; sessionId?: string; deviceId?: string; label?: string; status?: "pending" | "active" | "revoked"; error?: string }> {
    const target = sessionIdOrDeviceId.trim();
    const nextLabel = label.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120);
    if (!target || !nextLabel) {
      return { ok: false, error: "Invalid sessionIdOrDeviceId or label." };
    }

    let updated = await supportSessions.renameSession(target, nextLabel);
    if (!updated && clusterKey) {
      await syncSupportSessionsWithPeers();
      updated = await supportSessions.renameSession(target, nextLabel);
    }
    if (!updated) {
      return { ok: false, error: `Support session not found: ${target}` };
    }

    getHub().updateSupportDeviceLabel(updated.deviceId, updated.label);
    if (clusterKey) {
      await syncSupportSessionsWithPeers().catch(() => {});
    }
    return {
      ok: true,
      sessionId: updated.sessionId,
      deviceId: updated.deviceId,
      label: updated.label,
      status: updated.status
    };
  }

  async function endSupportSessionAcrossCluster(
    sessionIdOrDeviceId: string,
    reason = "support_session_revoked"
  ): Promise<SupportSessionEndResult> {
    const target = sessionIdOrDeviceId.trim();
    if (!target) {
      throw new Error("Invalid sessionIdOrDeviceId: required.");
    }

    const hub = getHub();
    let revoked = await supportSessions.revokeSession(target);
    if (!revoked && clusterKey) {
      await syncSupportSessionsWithPeers();
      revoked = await supportSessions.revokeSession(target);
    }

    let resolvedSessionId = revoked?.sessionId;
    let resolvedDeviceId = revoked?.deviceId ?? (target.startsWith("support_") ? target : undefined);
    let disconnected = resolvedDeviceId ? await hub.endSupportDevice(resolvedDeviceId, reason) : false;
    let hostNode: string | undefined = disconnected ? nodeName : undefined;

    if (clusterKey) {
      let peers: string[] = [];
      try {
        peers = await getResolveAuthenticatedPeers()();
      } catch {}

      await Promise.all(
        peers.map(async baseUrl => {
          const res = await peerJsonRequest(
            baseUrl,
            "POST",
            "/internal/support/end",
            { sessionIdOrDeviceId: resolvedSessionId || target, reason },
            8_000,
            256 * 1024
          );
          if (!res || res.status !== 200 || !res.json?.ok) return;
          if (!resolvedSessionId && typeof res.json.sessionId === "string") {
            resolvedSessionId = res.json.sessionId;
          }
          if (!resolvedDeviceId && typeof res.json.deviceId === "string") {
            resolvedDeviceId = res.json.deviceId;
          }
          if (res.json.disconnected) {
            disconnected = true;
            if (!hostNode && typeof res.json.nodeName === "string") {
              hostNode = res.json.nodeName;
            }
          }
        })
      );
      void syncSupportSessionsWithPeers();
    }

    if (!revoked && !resolvedSessionId && !disconnected) {
      return {
        ok: false,
        error: `Support session not found: ${target}`
      };
    }

    return {
      ok: true,
      sessionId: resolvedSessionId,
      deviceId: resolvedDeviceId,
      status: "revoked",
      disconnected,
      ...(hostNode ? { hostNode } : {})
    };
  }

  async function verifySupportTokenWithSync(rawToken: string): Promise<SupportVerifyResult> {
    const first = supportSessions.verifySupportToken(rawToken);
    if (first.ok || first.reason !== "invalid" || !clusterKey) {
      return first;
    }
    await syncSupportSessionsWithPeers();
    return supportSessions.verifySupportToken(rawToken);
  }

  return {
    getLocalDeviceId,
    syncSupportSessionsWithPeers,
    redeemSupportTokenAuthoritative,
    fetchPeerDeviceInventories,
    fetchPeerSupportDevices,
    buildDeviceInventoryAcrossCluster,
    forwardSupportRequestToPeers,
    renameSupportSessionAcrossCluster,
    endSupportSessionAcrossCluster,
    verifySupportTokenWithSync
  };
}

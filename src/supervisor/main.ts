import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgentHub } from "../gateway/agent-hub.js";
import { OAuthService, resolveGoogleAuthConfig, resolveOwnerEmails } from "../gateway/oauth.js";
import { DeviceRegistry } from "../gateway/registry.js";
import { ReleaseManager } from "../shared/release-manager.js";
import { RuntimeManager } from "./runtime-manager.js";
import { getNomsodVersion } from "../shared/version.js";
import { createDistributionPeerResolver } from "./distribution-peers.js";
import { EnrollmentService } from "./enrollment.js";
import { resolveClusterId } from "../shared/single-cluster.js";
import { resolveClusterKey } from "../shared/cluster-token.js";
import { PeerListener, detectTailscaleIpv4 } from "./peer-listener.js";
import { ClusterMonitor, isLocalTunnelReady } from "./cluster-consistency.js";
import { TempMediaStore } from "./temp-media.js";
import { ClusterProfileStore } from "./profile-store.js";
import { ClusterSessionStore } from "./session-store.js";
import { ClusterMemoryStore } from "./memory-store.js";
import { CoordinationStore } from "./coordination-store.js";
import { ClusterDashboard } from "./dashboard.js";
import { createDeviceRoleSwitcher } from "./device-role-manager.js";
import { createMiniFederationFromEnv, excludeMiniDevices } from "./mini-federation.js";
import {
  createCoalescedShutdownRunner,
  executeSupervisorShutdown,
  psSingleQuote,
  renderSupportCmd as renderSupportCmdHelper,
  renderSupportRunPs1 as renderSupportRunPs1Helper
} from "./supervisor-helpers.js";
import { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import { ClusterSshTargetStore } from "./ssh-target-store.js";
import { createSshTargetDispatcher } from "./ssh-target-dispatcher.js";
import { createSupportClusterCoordinator } from "./support-cluster-coordinator.js";
import { createPeerHttpServer, pullOAuthRevocationsFromPeer } from "./peer-http-server.js";
import { createControlHttpServer } from "./control-http-server.js";
import { createPublicHttpServer } from "./public-http-server.js";
import {
  type SshTargetProbeResult,
  type SshTargetSaveParams
} from "../shared/ssh-target-types.js";
import { ClusterUpstreamMcpStore } from "./upstream-mcp-store.js";
import { ClusterSecretsStore } from "./cluster-secrets-store.js";
import { ClusterRelayStore } from "./relay-store.js";
import { ClusterEventBus } from "./cluster-events.js";
import { createCoalescedSyncController } from "./cluster-store-sync-core.js";
import { resolveToolAuditPath } from "../gateway/audit-log.js";
import { SupportRateLimiter, SupportSessionStore } from "./support-sessions.js";
import type { SupportSessionRecord } from "../shared/support-types.js";
import { startMacHousekeeping, type MacHousekeepingHandle } from "./mac-housekeeping.js";
import { createClusterUpdateService, DEFAULT_UPDATE_LEASE_TTL_MS } from "./update-coordinator.js";
import {
  buildVirtualSshDevices as buildVirtualSshDevicesHelper,
  createPeerJsonRequester,
  loadOrCreateControlKey,
  seedOrLoadGoogleAuthFromClusterSecrets,
  syncClusterReposAction
} from "./supervisor-peer-client.js";

const root = process.cwd();
const version = getNomsodVersion(root);
const host = process.env.NOMSOD_GATEWAY_HOST || "127.0.0.1";
const port = Number(process.env.NOMSOD_GATEWAY_PORT || 3219);
const configuredPeerHost = (process.env.NOMSOD_PEER_HOST || "").trim();
const peerDisabled = /^(0|false|off|disabled)$/i.test(configuredPeerHost);
const peerPort = Number(process.env.NOMSOD_PEER_PORT || port + 5);
const nodeName = process.env.NOMSOD_NODE_NAME || os.hostname();
const controlPort = Number(process.env.NOMSOD_CONTROL_PORT || port + 2);
const runtimePorts: [number, number] = [
  Number(process.env.NOMSOD_RUNTIME_PORT_A || port + 1),
  Number(process.env.NOMSOD_RUNTIME_PORT_B || port + 3)
];
const pairingToken = process.env.NOMSOD_PAIRING_TOKEN || "";
const ownerKey = process.env.NOMSOD_OWNER_KEY || pairingToken;
const publicBase = (process.env.NOMSOD_PUBLIC_BASE_URL || `http://${host}:${port}`).replace(/\/$/, "");
const clusterId = resolveClusterId();
const clusterKey = resolveClusterKey();
const controlKey = loadOrCreateControlKey(root);
const macHousekeepingIntervalMs = Number(process.env.NOMSOD_HOUSEKEEPING_INTERVAL_MS || 60_000);
const agentHealthPort = Number(process.env.NOMSOD_AGENT_GUARDIAN_HEALTH_PORT || 3232);
let macHousekeeping: MacHousekeepingHandle = { stop: () => {} };
const cloudflaredMetricsPort = Number(process.env.NOMSOD_CLOUDFLARED_METRICS_PORT || 34106);
let localTunnelReady = false;

if (!pairingToken) {
  console.warn("[supervisor] NOMSOD_PAIRING_TOKEN is empty; new devices cannot pair.");
}
if (!ownerKey) {
  console.warn("[supervisor] NOMSOD_OWNER_KEY is empty; OAuth authorization will be denied.");
}

const registry = new DeviceRegistry();
await registry.load();

const googleAuth = resolveGoogleAuthConfig();
if (googleAuth) {
  console.log(`[supervisor] Google email auth enabled for ${googleAuth.allowedEmails.length} owner email(s)`);
} else if (
  process.env.NOMSOD_GOOGLE_AUTH_CLIENT_ID ||
  process.env.NOMSOD_GOOGLE_AUTH_CLIENT_SECRET ||
  process.env.NOMSOD_OWNER_EMAILS
) {
  console.warn(
    "[supervisor] Google email auth is partially configured; set NOMSOD_GOOGLE_AUTH_CLIENT_ID, NOMSOD_GOOGLE_AUTH_CLIENT_SECRET, and NOMSOD_OWNER_EMAILS to enable."
  );
}

const peerJsonRequest = createPeerJsonRequester(clusterId, clusterKey);

let resolveAuthenticatedPeersRef: () => Promise<string[]> = async () => [];

async function broadcastOAuthRevocation(tokenKey: string, expiresAtMs: number): Promise<void> {
  if (!clusterKey) return;
  const peers = await resolveAuthenticatedPeersRef().catch(() => [] as string[]);
  if (peers.length === 0) return;
  await Promise.allSettled(
    peers.map(async peer => {
      const res = await peerJsonRequest(
        peer,
        "POST",
        "/internal/oauth/revocations",
        { revocations: { [tokenKey]: expiresAtMs } },
        5_000,
        1024 * 1024
      );
      if (res && res.status >= 200 && res.status < 300 && res.json && typeof res.json === "object") {
        const remoteRevocations = res.json.revocations;
        if (remoteRevocations) {
          await oauth.mergeRevokedTokens(remoteRevocations);
        }
        const nextOffset =
          res.json.hasMore === true &&
          typeof res.json.nextOffset === "number" &&
          Number.isFinite(res.json.nextOffset)
            ? Math.floor(res.json.nextOffset)
            : null;
        if (nextOffset !== null && nextOffset > 0) {
          await pullOAuthRevocationsFromPeer({
            peer,
            peerJsonRequest,
            mergeRevokedTokens: revocations => oauth.mergeRevokedTokens(revocations),
            initialOffset: nextOffset,
            onHttpError: (status, offset) => {
              console.warn(
                `[supervisor] oauth revocation follow-up pull from ${peer} (offset=${offset}) returned HTTP ${status}`
              );
            }
          });
        }
      } else if (res) {
        console.warn(`[supervisor] oauth revocation push to ${peer} returned HTTP ${res.status}`);
      }
    })
  );
}

async function syncOAuthRevocationsFromPeers(): Promise<void> {
  if (!clusterKey) return;
  const peers = await resolveAuthenticatedPeersRef().catch(() => [] as string[]);
  if (peers.length === 0) return;
  await Promise.allSettled(
    peers.map(async peer => {
      await pullOAuthRevocationsFromPeer({
        peer,
        peerJsonRequest,
        mergeRevokedTokens: revocations => oauth.mergeRevokedTokens(revocations),
        onHttpError: (status, offset) => {
          console.warn(`[supervisor] oauth revocation pull from ${peer} (offset=${offset}) returned HTTP ${status}`);
        }
      });
    })
  );
}

const oauthRevocationSync = createCoalescedSyncController<void>({
  runOnce: syncOAuthRevocationsFromPeers,
  emptyResult: () => undefined,
  intervalMs: 60_000,
  initialDelayMs: 4_000,
  canRun: () => Boolean(clusterKey),
  onBackgroundError: err => {
    console.warn(`[supervisor] oauth revocation sync error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

const oauth = new OAuthService(publicBase, ownerKey, undefined, {
  googleAuth,
  ownerEmails: resolveOwnerEmails(process.env),
  onTokenRevoked: (tokenKey, expiresAtMs) => {
    void broadcastOAuthRevocation(tokenKey, expiresAtMs);
  }
});
await oauth.initialize();

const supportSessions = new SupportSessionStore({
  rootDir: root,
  nodeName
});
await supportSessions.initialize();
const supportRateLimiter = new SupportRateLimiter(30, 60_000);

const {
  getLocalDeviceId,
  syncSupportSessionsWithPeers,
  redeemSupportTokenAuthoritative,
  fetchPeerSupportDevices,
  buildDeviceInventoryAcrossCluster,
  forwardSupportRequestToPeers,
  renameSupportSessionAcrossCluster,
  endSupportSessionAcrossCluster,
  verifySupportTokenWithSync
} = createSupportClusterCoordinator({
  root,
  nodeName,
  clusterKey,
  registry,
  supportSessions,
  peerJsonRequest,
  getHub: () => hub,
  getSshMeshStore: () => sshMeshStore,
  getSshTargetStore: () => sshTargetStore,
  getResolveAuthenticatedPeers: () => resolveAuthenticatedPeersRef
});

function renderSupportRunPs1(redeemToken: string, session: SupportSessionRecord): string {
  return renderSupportRunPs1Helper(root, publicBase, redeemToken, session);
}

function renderSupportCmd(redeemToken: string): string {
  return renderSupportCmdHelper(publicBase, redeemToken);
}

const hub = new AgentHub(registry, pairingToken, clusterId, 120_000, {
  supportSessions,
  onRedeemSupportToken: redeemSupportTokenAuthoritative,
  onVerifySupportToken: verifySupportTokenWithSync,
  onSupportSessionExpired: () => {
    void syncSupportSessionsWithPeers();
  }
});
// Mutually-authenticated peer resolver for distribution / tempMedia / clusterMonitor
const resolveDistributionPeers = createDistributionPeerResolver(peerPort, clusterId, 5_000, clusterKey || undefined, {
  requireProof: Boolean(clusterKey),
  localHubId: hub.id
});
// Strict mutually-authenticated peer resolver for profile/session sync (P0-1, P1-2, P1-7)
const resolveAuthenticatedPeers = createDistributionPeerResolver(peerPort, clusterId, 5_000, clusterKey || undefined, {
  requireProof: true,
  localHubId: hub.id
});
resolveAuthenticatedPeersRef = resolveAuthenticatedPeers;
const tempMediaDefaultTtlSeconds = Number(process.env.NOMSOD_TEMP_MEDIA_TTL_SECONDS || 600);
const tempMedia = new TempMediaStore({
  publicBase,
  defaultTtlSeconds:
    Number.isFinite(tempMediaDefaultTtlSeconds) && tempMediaDefaultTtlSeconds > 0
      ? tempMediaDefaultTtlSeconds
      : 600
});
const profileSyncIntervalMs = Number(process.env.NOMSOD_PROFILE_SYNC_MS || 30_000);
const profileStore = new ClusterProfileStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  profileDir: process.env.NOMSOD_PROFILE_DIR || undefined,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs:
    Number.isFinite(profileSyncIntervalMs) && profileSyncIntervalMs >= 5_000
      ? profileSyncIntervalMs
      : 30_000
});
await profileStore.initialize();

const envOptionalInt = (name: string): number | undefined => {
  const raw = (process.env[name] || "").trim();
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : undefined;
};
const envOptionalNonNegInt = (name: string): number | undefined => {
  const raw = (process.env[name] || "").trim();
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : undefined;
};
let runtimeManagerRef: RuntimeManager | undefined;
const sessionStore = new ClusterSessionStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  sessionsDir: process.env.NOMSOD_SESSIONS_DIR || undefined,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_SESSION_SYNC_MS") ?? 30_000,
  maxFieldChars: envOptionalInt("NOMSOD_SESSION_MAX_FIELD_CHARS"),
  maxListItems: envOptionalInt("NOMSOD_SESSION_MAX_LIST_ITEMS"),
  maxItemChars: envOptionalInt("NOMSOD_SESSION_MAX_ITEM_CHARS"),
  maxCheckpointNoteChars: envOptionalInt("NOMSOD_SESSION_MAX_NOTE_CHARS"),
  maxCheckpoints: envOptionalInt("NOMSOD_SESSION_MAX_CHECKPOINTS"),
  maxFileBytes: envOptionalInt("NOMSOD_SESSION_MAX_FILE_BYTES"),
  retentionDays: envOptionalNonNegInt("NOMSOD_SESSION_RETENTION_DAYS"),
  maxClosedSessions: envOptionalInt("NOMSOD_SESSION_MAX_CLOSED"),
  onSessionsApplied: items => {
    for (const item of items) {
      runtimeManagerRef?.notifyCheckpointReset({
        scopeKeys: item.relatedRepos.length > 0 ? item.relatedRepos : undefined,
        accountEmails: item.accountEmails.length > 0 ? item.accountEmails : undefined,
        resetAtMs: item.updatedAtMs
      });
    }
  }
});
await sessionStore.initialize();
const memoryStore = new ClusterMemoryStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  memoriesDir: process.env.NOMSOD_MEMORIES_DIR || undefined,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_MEMORY_SYNC_MS") ?? 30_000
});
await memoryStore.initialize();
const coordinationStore = new CoordinationStore({ stateDir: path.join(root, "state") });
await coordinationStore.initialize();
const sshMeshEnabled = !["0", "false", "no", "off"].includes(
  (process.env.NOMSOD_SSH_MESH_ENABLED || "").trim().toLowerCase()
);
const sshMeshStore = new ClusterSshMeshStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_SSH_MESH_SYNC_MS") ?? 60_000,
  enabled: sshMeshEnabled,
  onChange: nodes => {
    hub.broadcastSshMeshState(nodes);
    scheduleSshTargetKeySync(3_000);
    scheduleClusterCatchUpSync(1_500);
  }
});
await sshMeshStore.initialize();
const sshTargetStore = new ClusterSshTargetStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_SSH_TARGET_SYNC_MS") ?? 30_000
});
await sshTargetStore.initialize();

const sshTargetDispatcher = createSshTargetDispatcher({
  nodeName,
  hub,
  sshMeshStore,
  sshTargetStore
});
const {
  getSshTargetSetupCommands,
  dispatchSshTargetRequest,
  syncSshTargetKeys,
  scheduleSshTargetKeySync
} = sshTargetDispatcher;

let clusterCatchUpTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleClusterCatchUpSync(delayMs = 1_500): void {
  if (clusterCatchUpTimer) clearTimeout(clusterCatchUpTimer);
  clusterCatchUpTimer = setTimeout(() => {
    clusterCatchUpTimer = null;
    resolveAuthenticatedPeers.invalidate();
    void Promise.allSettled([
      profileStore.syncWithPeers(),
      sessionStore.syncWithPeers(),
      memoryStore.syncWithPeers(),
      sshMeshStore.syncWithPeers(),
      sshTargetStore.syncWithPeers(),
      upstreamMcpStore.syncWithPeers(),
      relayStore.syncWithPeers(),
      clusterSecretsStore.syncWithPeers(),
      syncSupportSessionsWithPeers(),
      oauthRevocationSync.runNow(),
      profileStore.notifyPeers(),
      sessionStore.notifyPeers(),
      memoryStore.notifyPeers(),
      sshMeshStore.notifyPeers(),
      sshTargetStore.notifyPeers(),
      upstreamMcpStore.notifyPeers(),
      relayStore.notifyPeers(),
      clusterSecretsStore.notifyPeers()
    ]);
  }, delayMs);
  clusterCatchUpTimer.unref();
}

function buildVirtualSshDevices() {
  return buildVirtualSshDevicesHelper(sshTargetStore, nodeName);
}

const upstreamMcpStore = new ClusterUpstreamMcpStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_UPSTREAM_MCP_SYNC_MS") ?? 30_000
});
await upstreamMcpStore.initialize();
const relayStore = new ClusterRelayStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  publicBaseUrl: publicBase,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_RELAY_SYNC_MS") ?? 30_000
});
await relayStore.initialize();
const clusterEventBus = new ClusterEventBus({
  nodeName,
  relaySink: {
    sendMessage: async params => {
      const fallbackEnv = await clusterSecretsStore.getDecryptedMap().catch(() => ({}));
      return relayStore.sendMessage(params, fallbackEnv);
    }
  }
});
const clusterSecretsStore = new ClusterSecretsStore({
  rootDir: root,
  nodeName,
  clusterId,
  clusterKey,
  resolvePeers: resolveAuthenticatedPeers,
  syncIntervalMs: envOptionalInt("NOMSOD_CLUSTER_SECRETS_SYNC_MS") ?? 30_000,
  onChange: async () => {
    const syncedMap = await clusterSecretsStore.getDecryptedMap();
    const nextAuth = resolveGoogleAuthConfig(process.env, syncedMap);
    const wasEnabled = oauth.isGoogleAuthEnabled();
    oauth.setGoogleAuth(nextAuth);
    if (!wasEnabled && nextAuth) {
      console.log(
        `[supervisor] Google email auth activated via cluster-secrets sync for ${nextAuth.allowedEmails.length} owner email(s)`
      );
    }
  }
});
await clusterSecretsStore.initialize();
await seedOrLoadGoogleAuthFromClusterSecrets(clusterKey, clusterSecretsStore, oauth);

if (sshMeshEnabled) {
  hub.setSshMeshHooks({
    onPublish: async (_deviceId, node) => {
      await sshMeshStore.upsertNode(node);
    },
    getSnapshot: () => sshMeshStore.listNodes(true)
  });
}
const releaseManager = new ReleaseManager(root);
const enrollment = new EnrollmentService(
  root,
  publicBase,
  pairingToken,
  ownerKey,
  clusterId,
  port,
  peerPort,
  () => oauth.getGoogleAuthConfig(),
  nodeName,
  resolveAuthenticatedPeers
);
const miniFederation = createMiniFederationFromEnv(process.env) ?? undefined;
const miniFederationActorEmail = (
  process.env.NOMSOD_MINI_ADMIN_ACTOR_EMAIL ||
  process.env.NOMSOD_OWNER_EMAILS ||
  process.env.NOMSOD_MINI_ADMIN_EMAILS ||
  ""
)
  .split(",")
  .map(email => email.trim())
  .find(Boolean);
if (miniFederation && !miniFederationActorEmail) {
  console.warn(
    "[supervisor] Mini federation is configured but no actor email (NOMSOD_MINI_ADMIN_ACTOR_EMAIL / NOMSOD_OWNER_EMAILS) is set; federated Mini devices will not be listed."
  );
}

const dashboard = new ClusterDashboard({
  oauth,
  nodeName,
  clusterId,
  version,
  publicBaseUrl: publicBase,
  auditLogPath: resolveToolAuditPath(root),
  logDir: process.env.NOMSOD_LOG_DIR?.trim() || path.join(root, "data", "logs"),
  createInstallCommand: platform => enrollment.createInvite(platform, 600),
  createSupportSession: async input => {
    const { session, redeemToken } = await supportSessions.createSession({
      label: input.label,
      persistent: input.persistent,
      ttlMinutes: input.ttlMinutes
    });
    void syncSupportSessionsWithPeers();
    const encodedToken = encodeURIComponent(redeemToken);
    const cmdUrl = `${publicBase}/support/${encodedToken}/NomsodSupport.cmd`;
    const ps1Url = `${publicBase}/support/${encodedToken}/run.ps1`;
    return {
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      label: session.label,
      persistent: session.persistent,
      supportMode: session.persistent ? "persistent" : "ephemeral",
      status: session.status,
      redeemExpiresAt: new Date(session.redeemExpiresAtMs).toISOString(),
      expiresAt: session.expiresAtMs !== null ? new Date(session.expiresAtMs).toISOString() : null,
      cmdUrl,
      ps1Url,
      oneLiner: `irm '${psSingleQuote(ps1Url)}' | iex`
    };
  },
  listSupportSessions: async () => {
    const localOnline = hub.listDevices().filter(d => d.isSupportGuest && d.online).map(d => d.deviceId);
    const peerLive = await fetchPeerSupportDevices();
    const onlineSet = new Set<string>([
      ...localOnline,
      ...peerLive.filter(d => d.online).map(d => d.deviceId)
    ]);
    return supportSessions.listSessions().map(s => ({
      sessionId: s.sessionId,
      deviceId: s.deviceId,
      label: s.label,
      persistent: s.persistent,
      supportMode: s.persistent ? "persistent" : "ephemeral",
      status: s.status,
      originNode: s.originNode,
      redeemExpiresAt: new Date(s.redeemExpiresAtMs).toISOString(),
      expiresAt: s.expiresAtMs !== null ? new Date(s.expiresAtMs).toISOString() : null,
      online: onlineSet.has(s.deviceId)
    }));
  },
  revokeSupportSession: async (sessionIdOrDeviceId, reason) =>
    endSupportSessionAcrossCluster(sessionIdOrDeviceId, reason),
  renameSupportSession: async (sessionIdOrDeviceId, label) =>
    renameSupportSessionAcrossCluster(sessionIdOrDeviceId, label),
  listSshTargets: () => ({
    targets: sshTargetStore.listEffectiveTargets(),
    setupCommands: getSshTargetSetupCommands()
  }),
  saveSshTarget: async (params: SshTargetSaveParams) => {
    const target = await sshTargetStore.saveTarget(params);
    return {
      ok: true,
      target,
      setupCommands: getSshTargetSetupCommands()
    };
  },
  testSshTarget: async (idOrDeviceId: string, viaNode?: string) =>
    (await dispatchSshTargetRequest(idOrDeviceId, "ssh.probe", {}, 20_000, viaNode)) as SshTargetProbeResult,
  deleteSshTarget: async (idOrDeviceId: string) => {
    const res = await sshTargetStore.deleteTarget(idOrDeviceId);
    return { ok: res.deleted, id: res.id, deviceId: `ssh_${res.id}` };
  },
  syncSshTargetKeys: async (params?: { idOrDeviceId?: string; force?: boolean }) =>
    syncSshTargetKeys(params),
  listDevices: () => hub.listDevices(),
  listDeviceInventory: buildDeviceInventoryAcrossCluster,
  switchDeviceRole: createDeviceRoleSwitcher({
    listInventory: buildDeviceInventoryAcrossCluster,
    execOnDevice: async (deviceId, command, timeoutMs, shell) =>
      (await hub.request(
        deviceId,
        "shell.exec",
        { command, timeoutMs, ...(shell ? { shell } : {}) },
        timeoutMs + 10_000,
      )) as { stdout?: string; stderr?: string; exitCode?: number | null },
    setRegistryNodeRole: (id, role) => registry.setNodeRole(id, role),
    getLocalDeviceId,
  }),
  listJobs: async () => {
    const devices = hub.listDevices().filter(d => d.online);
    return Promise.all(
      devices.map(async d => {
        try {
          const res = (await hub.request(d.deviceId, "job.list", undefined, 2500)) as {
            jobs?: Array<{
              jobId?: string;
              id?: string;
              status?: string;
              command?: string;
              startedAt?: string;
              exitCode?: number | null;
            }>;
          };
          return { deviceId: d.deviceId, displayName: d.displayName, jobs: Array.isArray(res?.jobs) ? res.jobs : [] };
        } catch {
          return { deviceId: d.deviceId, displayName: d.displayName, jobs: [] };
        }
      })
    );
  },
  listBackups: async () => {
    const devices = hub.listDevices().filter(d => d.online && !d.isSupportGuest);
    const perDevice = await Promise.all(
      devices.map(async d => {
        try {
          const res = (await hub.request(d.deviceId, "fs.list_backups", { limit: 25 }, 2500)) as {
            backups?: Array<{
              backupId: string;
              path: string;
              sha256: string;
              bytes: number;
              reason: string;
              createdAtMs: number;
            }>;
          };
          return (res?.backups || []).map(b => ({
            deviceId: d.deviceId,
            displayName: d.displayName,
            ...b
          }));
        } catch {
          return [];
        }
      })
    );
    return perDevice.flat();
  },
  isTunnelReady: () => localTunnelReady,
  isRuntimeAlive: () => Boolean(runtimeManager.status().active?.alive),
  getClusterReleaseStatus: () => {
    const rt = runtimeManager.status();
    const cl = clusterMonitor.current();
    return {
      activeReleaseId: rt.active?.id ?? null,
      runtimeAlive: Boolean(rt.active?.alive),
      tunnelReady: localTunnelReady,
      drainRecommended: cl.drainRecommended,
      consistent: cl.consistent,
      missingDevices: cl.missingDevices,
      checkedAt: cl.checkedAt,
      peers: cl.peers
    };
  },
  syncClusterRepos: () => syncClusterReposAction(root, nodeName),
  profileStore,
  sessionStore,
  memoryStore,
  sshMeshStore,
  sshTargetStore,
  upstreamMcpStore,
  relayStore,
  clusterSecretsStore,
  miniFederation,
  adminMiniPublicUrl: process.env.NOMSOD_MINI_ADMIN_URL?.trim() || undefined
});
const runtimeManager = new RuntimeManager(
  root,
  controlPort,
  controlKey,
  runtimePorts,
  releaseManager,
  Number(process.env.NOMSOD_RUNTIME_DRAIN_TIMEOUT_MS || 300_000)
);
runtimeManagerRef = runtimeManager;

await runtimeManager.initialize();

const deviceIds = () =>
  excludeMiniDevices(hub.listDevices())
    .filter(d => !d.isSupportGuest)
    .map(device => device.deviceId);
const clusterMonitor = new ClusterMonitor({
  resolvePeers: resolveDistributionPeers,
  localDeviceIds: deviceIds,
  intervalMs: Number(process.env.NOMSOD_CLUSTER_CHECK_MS || 60_000),
  clusterId,
  clusterKey
});

const refreshTunnelReady = async () => {
  localTunnelReady = await isLocalTunnelReady(cloudflaredMetricsPort);
};
const tunnelReadyTimer = setInterval(() => void refreshTunnelReady(), 15_000);
tunnelReadyTimer.unref();
void refreshTunnelReady();

const updateCoordinator = createClusterUpdateService({
  root,
  nodeName,
  clusterId,
  clusterKey,
  getPeerUrls: () => resolveAuthenticatedPeersRef().catch(() => [] as string[]),
  getRecentPeerUrls: () => resolveAuthenticatedPeers.getRecentPeers(DEFAULT_UPDATE_LEASE_TTL_MS),
  peerJsonRequest,
  getReadyTunnelPeers: () => clusterMonitor.current().peers.filter(p => p.reachable && p.tunnelReady).length
});

const controlServer = createControlHttpServer({
  controlKey,
  controlPort,
  nodeName,
  publicBase,
  clusterId,
  version,
  getLocalTunnelReady: () => localTunnelReady,
  hub,
  enrollment,
  tempMedia,
  runtimeManager,
  profileStore,
  sessionStore,
  memoryStore,
  coordinationStore,
  sshMeshStore,
  sshTargetStore,
  upstreamMcpStore,
  relayStore,
  clusterSecretsStore,
  supportSessions,
  clusterMonitor,
  getPeerListenerStatus: () => peerListener.status(),
  clusterEventBus,
  fetchPeerSupportDevices,
  buildVirtualSshDevices,
  dispatchSshTargetRequest,
  forwardSupportRequestToPeers,
  getSshTargetSetupCommands,
  syncSshTargetKeys,
  syncSupportSessionsWithPeers,
  renameSupportSessionAcrossCluster,
  endSupportSessionAcrossCluster,
  miniFederation,
  miniFederationActorEmail,
  updateCoordinator
});

function exitOnServerError(name: string) {
  return (error: Error) => {
    console.error(`[supervisor] ${name} server error: ${(error as NodeJS.ErrnoException).code || error.message}; exiting for service restart`);
    process.exit(1);
  };
}

controlServer.keepAliveTimeout = 65_000;
controlServer.headersTimeout = 70_000;
controlServer.requestTimeout = 330_000;

controlServer.on("error", exitOnServerError("control"));
controlServer.listen(controlPort, "127.0.0.1", () => {
  console.log(`[supervisor] internal control: http://127.0.0.1:${controlPort}`);
});

const publicServer = createPublicHttpServer({
  root,
  version,
  clusterId,
  clusterKey,
  publicBase,
  getLocalTunnelReady: () => localTunnelReady,
  deviceIds,
  resolveDistributionPeers,
  syncSupportSessionsWithPeers,
  renderSupportCmd,
  renderSupportRunPs1,
  getPeerPublicStatus: () => peerListener.publicStatus(),
  hub,
  oauth,
  dashboard,
  enrollment,
  tempMedia,
  runtimeManager,
  clusterMonitor,
  supportRateLimiter,
  supportSessions
});

const createPeerServer = (): http.Server =>
  createPeerHttpServer({
    root,
    version,
    clusterId,
    clusterKey,
    nodeName,
    getLocalTunnelReady: () => localTunnelReady,
    getLocalDeviceId,
    deviceIds,
    syncSupportSessionsWithPeers,
    hub,
    registry,
    tempMedia,
    profileStore,
    sessionStore,
    memoryStore,
    sshMeshStore,
    sshTargetStore,
    upstreamMcpStore,
    relayStore,
    clusterSecretsStore,
    enrollment,
    updateCoordinator,
    oauth,
    supportSessions
  });

const peerListener = new PeerListener({
  port: peerPort,
  resolveHost: () => (peerDisabled ? "" : configuredPeerHost || detectTailscaleIpv4()),
  createServer: createPeerServer,
  intervalMs: Number(process.env.NOMSOD_PEER_RECONCILE_MS || 15_000)
});
if (peerDisabled) console.log("[supervisor] peer listener disabled by NOMSOD_PEER_HOST");
else peerListener.start();
clusterMonitor.start();
profileStore.start();
sessionStore.start();
memoryStore.start();
sshMeshStore.start();
sshTargetStore.start();
sshTargetDispatcher.startPeriodicProbes();
upstreamMcpStore.start();
relayStore.start();
clusterSecretsStore.start();
const supportSyncIntervalMs = envOptionalInt("NOMSOD_SUPPORT_SYNC_MS") ?? 30_000;
const supportSyncController = createCoalescedSyncController({
  runOnce: () => syncSupportSessionsWithPeers(),
  emptyResult: () => ({ peersReached: 0, applied: 0 }),
  intervalMs: Math.max(5_000, supportSyncIntervalMs),
  initialDelayMs: 0,
  canRun: () => Boolean(clusterKey),
  onBackgroundError: err => {
    console.warn(`[supervisor] support session sync error: ${err instanceof Error ? err.message : String(err)}`);
  }
});
supportSyncController.start();
const sshKeySyncIntervalMs = envOptionalInt("NOMSOD_SSH_KEY_SYNC_MS") ?? 300_000;
const sshKeySyncController = createCoalescedSyncController<void>({
  runOnce: async () => {
    scheduleSshTargetKeySync(500);
  },
  emptyResult: () => undefined,
  intervalMs: Math.max(30_000, sshKeySyncIntervalMs),
  initialDelayMs: 25_000
});
sshKeySyncController.start();

publicServer.keepAliveTimeout = 65_000;
publicServer.headersTimeout = 70_000;
publicServer.requestTimeout = 330_000;

macHousekeeping = startMacHousekeeping({
  root,
  agentHealthPort,
  intervalMs: macHousekeepingIntervalMs,
  refreshTunnelReady,
  getLocalTunnelReady: () => localTunnelReady,
  getDrainRecommended: () => clusterMonitor.current().drainRecommended
});

oauthRevocationSync.start();

publicServer.on("error", exitOnServerError("public"));
publicServer.listen(port, host, () => {
  console.log(`[supervisor] node=${nodeName}`);
  console.log(`[supervisor] cluster=${clusterId}`);
  console.log(`[supervisor] Nomsod MCP public gateway: http://${host}:${port}`);
  console.log(`[supervisor] public MCP endpoint: ${publicBase}/mcp`);
  console.log(`[supervisor] agent endpoint: ws://${host}:${port}/agent`);
});

const shutdown = createCoalescedShutdownRunner(async () => {
  console.log("[supervisor] shutting down");
  const result = await executeSupervisorShutdown({
    servers: [publicServer, controlServer],
    stopTimers: () => {
      tempMedia.stop();
      macHousekeeping.stop();
      clusterMonitor.stop();
      clearInterval(tunnelReadyTimer);
      sshTargetDispatcher.clearTimers();
      if (clusterCatchUpTimer) clearTimeout(clusterCatchUpTimer);
      macHousekeeping = { stop: () => {} };
    },
    storeAndPeerSteps: [
      { label: "peerListener", stop: () => peerListener.stop() },
      { label: "profileStore", stop: () => profileStore.stop() },
      { label: "sessionStore", stop: () => sessionStore.stop() },
      { label: "memoryStore", stop: () => memoryStore.stop() },
      { label: "sshMeshStore", stop: () => sshMeshStore.stop() },
      { label: "sshTargetStore", stop: () => sshTargetStore.stop() },
      { label: "upstreamMcpStore", stop: () => upstreamMcpStore.stop() },
      { label: "relayStore", stop: () => relayStore.stop() },
      { label: "clusterSecretsStore", stop: () => clusterSecretsStore.stop() },
      { label: "oauthRevocationSync", stop: () => oauthRevocationSync.stop() },
      { label: "supportSyncController", stop: () => supportSyncController.stop() },
      { label: "sshKeySyncController", stop: () => sshKeySyncController.stop() }
    ],
    shutdownRuntime: () => runtimeManager.shutdown(),
    closeHub: () => hub.close()
  });
  return result.errors.length > 0 ? 1 : 0;
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().then(
      code => process.exit(code),
      () => process.exit(1)
    );
  });
}

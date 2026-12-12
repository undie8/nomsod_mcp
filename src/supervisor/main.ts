import { randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import { URL } from "node:url";
import { AgentHub } from "../gateway/agent-hub.js";
import { OAuthService, resolveGoogleAuthConfig } from "../gateway/oauth.js";
import { DeviceRegistry } from "../gateway/registry.js";
import { ReleaseManager } from "./release-manager.js";
import { RuntimeManager } from "./runtime-manager.js";
import { getNomsodVersion } from "../shared/version.js";
import { serveDistribution } from "./distribution.js";
import { createDistributionPeerResolver } from "./distribution-peers.js";
import { EnrollmentService, type EnrollmentPlatform } from "./enrollment.js";
import { resolveClusterId } from "../shared/single-cluster.js";
import { resolveClusterKey } from "../shared/cluster-token.js";
import { PeerListener, detectTailscaleIpv4 } from "./peer-listener.js";
import { ClusterMonitor, deviceSetHash, isLocalTunnelReady } from "./cluster-consistency.js";
import { decideTunnelAction, initialTunnelWatchdogState } from "./tunnel-watchdog.js";
import { TempMediaStore } from "./temp-media.js";
import { ClusterProfileStore } from "./profile-store.js";
import { ClusterSessionStore, parseSessionGetQuery } from "./session-store.js";
import { ClusterMemoryStore } from "./memory-store.js";
import { ClusterDashboard } from "./dashboard.js";
import {
  psSingleQuote,
  readJsonBody,
  renderSupportCmd as renderSupportCmdHelper,
  renderSupportRunPs1 as renderSupportRunPs1Helper,
  sendJson
} from "./supervisor-helpers.js";
import { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import { ClusterSshTargetStore } from "./ssh-target-store.js";
import { createSshTargetDispatcher } from "./ssh-target-dispatcher.js";
import { createSupportClusterCoordinator, type SupportLiveDevice } from "./support-cluster-coordinator.js";
import { createPeerHttpServer } from "./peer-http-server.js";
import { createControlHttpServer } from "./control-http-server.js";
import {
  type SshTargetProbeResult,
  type SshTargetSaveParams
} from "../shared/ssh-target-types.js";
import {
  ClusterUpstreamMcpStore,
  callHttpUpstreamMcp,
  resolveUpstreamFileBase64Fields,
  type RemoteFileChunkResponse
} from "./upstream-mcp-store.js";
import { isUpstreamToolAllowed, type UpstreamFileBase64Field } from "../shared/upstream-mcp-types.js";
import { ClusterSecretsStore } from "./cluster-secrets-store.js";
import { ClusterRelayStore } from "./relay-store.js";
import { ClusterEventBus } from "./cluster-events.js";
import type { RelayEventType, RelayMessageLevel } from "../shared/relay-types.js";
import { resolveToolAuditPath } from "../gateway/audit-log.js";
import {
  createPeerRequestAuth,
  mapControlErrorStatus,
  safeEqualString,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import {
  SupportRateLimiter,
  SupportSessionStore,
  extractClientIp,
  toPublicSupportSessionView
} from "./support-sessions.js";
import type {
  SupportSessionCreateResult,
  SupportSessionRecord
} from "../shared/support-types.js";

function loadOrCreateControlKey(rootDir: string): string {
  const configured = (process.env.NOMSOD_CONTROL_KEY || "").trim();
  if (configured) return configured;

  const keyPath = process.env.NOMSOD_CONTROL_KEY_PATH || path.resolve(rootDir, "data", "control.key");

  try {
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, "utf8").trim();
      if (existing) return existing;
    }
  } catch {}

  const generated = "nsc_" + randomBytes(32).toString("base64url");
  mkdirSync(path.dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, generated + "\n", { encoding: "utf8", mode: 0o600 });
  try { chmodSync(keyPath, 0o600); } catch {}
  return generated;
}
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
let macHousekeepingTimers: NodeJS.Timeout[] = [];
const cloudflaredMetricsPort = Number(process.env.NOMSOD_CLOUDFLARED_METRICS_PORT || 34106);
let localTunnelReady = false;

function launchDetached(command: string, args: string[]): void {
  try {
    const child = spawn(command, args, {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: process.env
    });
    child.on("error", (error) => {
      console.warn(`[supervisor] detached process error: ${command}: ${String(error)}`);
    });
    child.unref();
  } catch (error) {
    console.warn(`[supervisor] detached launch failed: ${command}: ${String(error)}`);
  }
}

function isHealthy(url: string, timeoutMs = 5_000): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = http.get(url, res => {
      res.resume();
      finish(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 400));
    });

    req.on("error", () => finish(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });
  });
}

function startMacHousekeeping(): void {
  if (process.platform !== "darwin") return;

  const updaterRunner = path.resolve(root, "scripts", "macos", "Nomsod MCP Updater");
  const domain = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "";

  const runUpdater = () => {
    if (!existsSync(updaterRunner)) return;
    launchDetached("/bin/sh", [updaterRunner, root]);
  };

  let agentCheckInFlight = false;
  const checkAgent = async () => {
    if (agentCheckInFlight) return;
    agentCheckInFlight = true;
    try {
      const healthy = await isHealthy(`http://127.0.0.1:${agentHealthPort}/health`);
      if (healthy || !domain) return;
      console.warn("[supervisor] agent health check failed; requesting launchd restart");
      launchDetached("/bin/launchctl", ["kickstart", "-k", `${domain}/com.nomsod.mcp.agent`]);
    } finally {
      agentCheckInFlight = false;
    }
  };

  const tunnelLabel = "com.nomsod.mcp.cloudflared";
  const tunnelPlist = path.join(os.homedir(), "Library", "LaunchAgents", `${tunnelLabel}.plist`);
  let tunnelState = initialTunnelWatchdogState();
  const launchctl = (args: string[]) => new Promise<string>(resolve => {
    execFile("/bin/launchctl", args, { timeout: 10_000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });

  let tunnelCheckInFlight = false;
  const checkTunnel = async () => {
    if (tunnelCheckInFlight) return;
    tunnelCheckInFlight = true;
    try {
      if (!domain || !process.env.NOMSOD_TUNNEL_ID || !existsSync(tunnelPlist)) return;
      const updateLockDir = path.join(root, "data", "update.lock");
      try {
        const lockStat = statSync(updateLockDir);
        if (Date.now() - lockStat.mtimeMs < 10 * 60_000) return;
      } catch {
        // No active update lock.
      }
      await refreshTunnelReady();
      const printed = await launchctl(["print", `${domain}/${tunnelLabel}`]);
      const decision = decideTunnelAction(tunnelState, {
        now: Date.now(),
        processRunning: /\bstate = running\b/.test(printed),
        ready: localTunnelReady,
        originHealthy: true,
        drainRecommended: clusterMonitor.current().drainRecommended
      });
      tunnelState = decision.state;
      if (decision.action === "none") return;
      console.warn(`[supervisor] tunnel watchdog: ${decision.action} (${decision.reason})`);
      if (decision.action === "drain") {
        await launchctl(["bootout", `${domain}/${tunnelLabel}`]);
      } else if (decision.action === "restart") {
        await launchctl(["kickstart", "-k", `${domain}/${tunnelLabel}`]);
      } else {
        await launchctl(["bootstrap", domain, tunnelPlist]);
        await launchctl(["kickstart", `${domain}/${tunnelLabel}`]);
      }
    } finally {
      tunnelCheckInFlight = false;
    }
  };

  const cleanupLegacyJobs = () => {
    if (!domain) return;
    for (const label of ["com.nomsod.mcp.updater", "com.nomsod.mcp.watchdog"]) {
      launchDetached("/bin/launchctl", ["bootout", `${domain}/${label}`]);
    }
  };

  const initial = setTimeout(() => {
    runUpdater();
    void checkAgent();
  }, 15_000);
  const updaterTimer = setInterval(runUpdater, macHousekeepingIntervalMs);
  const watchdogTimer = setInterval(() => {
    void checkAgent();
    void checkTunnel();
  }, macHousekeepingIntervalMs);
  const cleanupTimer = setTimeout(cleanupLegacyJobs, 30_000);

  for (const timer of [initial, updaterTimer, watchdogTimer, cleanupTimer]) timer.unref();
  macHousekeepingTimers = [initial, updaterTimer, watchdogTimer, cleanupTimer];
}

// sendJson and readJsonBody are imported from ./supervisor-helpers.js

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

const oauth = new OAuthService(publicBase, ownerKey, undefined, { googleAuth });
await oauth.initialize();

const supportSessions = new SupportSessionStore({
  rootDir: root,
  nodeName
});
await supportSessions.initialize();
const supportRateLimiter = new SupportRateLimiter(30, 60_000);

async function peerJsonRequest(
  baseUrl: string,
  method: "GET" | "POST",
  requestTarget: string,
  bodyObj?: unknown,
  timeoutMs = 10_000,
  maxResponseBytes = 20 * 1024 * 1024
): Promise<{ status: number; json: any } | null> {
  if (!clusterKey) return null;
  const auth = createPeerRequestAuth(clusterId, clusterKey, method, baseUrl, requestTarget);
  const payloadStr = method === "POST" ? JSON.stringify(bodyObj ?? {}) : undefined;
  const targetUrl = baseUrl.replace(/\/+$/, "") + requestTarget;

  return new Promise(resolve => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const finish = (value: { status: number; json: any } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(value);
    };

    const wallTimer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish(null);
    }, timeoutMs);
    wallTimer.unref();

    try {
      const headers: Record<string, string> = {
        ...auth.headers
      };
      if (payloadStr !== undefined) {
        headers["content-type"] = "application/json; charset=utf-8";
        headers["content-length"] = String(Buffer.byteLength(payloadStr, "utf8"));
      }
      req = http.request(targetUrl, { method, timeout: timeoutMs, headers }, res => {
        const declaredLen = Number(res.headers["content-length"] || "");
        if (Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
          req?.destroy();
          res.destroy();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", chunk => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > maxResponseBytes) {
            req?.destroy();
            res.destroy();
            finish(null);
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          const bodyBuf = Buffer.concat(chunks);
          const status = res.statusCode || 0;
          const sig =
            typeof res.headers["x-nomsod-peer-sig"] === "string"
              ? res.headers["x-nomsod-peer-sig"]
              : undefined;
          if (!verifyPeerResponseSig(clusterId, clusterKey, auth.reqNonce, status, bodyBuf, sig)) {
            finish(null);
            return;
          }
          try {
            const parsed = bodyBuf.length > 0 ? JSON.parse(bodyBuf.toString("utf8")) : {};
            finish({ status, json: parsed });
          } catch {
            finish(null);
          }
        });
        res.on("error", () => finish(null));
        res.on("close", () => {
          if (!settled) finish(null);
        });
      });
      req.on("timeout", () => {
        req?.destroy();
        finish(null);
      });
      req.on("error", () => finish(null));
      if (payloadStr !== undefined) req.write(payloadStr);
      req.end();
    } catch {
      finish(null);
    }
  });
}

let resolveAuthenticatedPeersRef: () => Promise<string[]> = async () => [];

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
  maxCheckpoints: envOptionalInt("NOMSOD_SESSION_MAX_CHECKPOINTS"),
  maxFileBytes: envOptionalInt("NOMSOD_SESSION_MAX_FILE_BYTES"),
  retentionDays: envOptionalNonNegInt("NOMSOD_SESSION_RETENTION_DAYS"),
  maxClosedSessions: envOptionalInt("NOMSOD_SESSION_MAX_CLOSED")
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
  return sshTargetStore.listTargets().map(t => ({
    deviceId: t.deviceId,
    displayName: t.label,
    hostname: t.remoteHostname || t.host,
    platform: t.platform === "windows" ? "win32" : t.platform === "macos" ? "darwin" : "linux",
    arch: "ssh",
    version: "agentless-ssh",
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
    online: t.online,
    isSshTarget: true,
    sshHost: t.host,
    sshPort: t.port,
    sshUsername: t.username,
    sshPlatform: t.platform,
    viaNode: t.viaNode || nodeName,
    lastSeenAt: t.lastSeenAtMs ? new Date(t.lastSeenAtMs).toISOString() : undefined,
    ...(t.lastError ? { lastError: t.lastError } : {})
  }));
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
// Auto-seed cluster-wide Google Email Sign-In keys from local .env into encrypted cluster secrets
// so every node behind the shared public URL receives them automatically.
if (clusterKey) {
  const localGoogleAuth = resolveGoogleAuthConfig(process.env);
  if (localGoogleAuth) {
    const existingSecrets = await clusterSecretsStore.getDecryptedMap();
    const desired: Array<[string, string]> = [
      ["NOMSOD_GOOGLE_AUTH_CLIENT_ID", localGoogleAuth.clientId],
      ["NOMSOD_GOOGLE_AUTH_CLIENT_SECRET", localGoogleAuth.clientSecret],
      ["NOMSOD_OWNER_EMAILS", localGoogleAuth.allowedEmails.join(",")]
    ];
    for (const [k, v] of desired) {
      if (!existingSecrets[k]) {
        try {
          await clusterSecretsStore.set(k, v);
        } catch (err) {
          console.warn(
            `[supervisor] failed to auto-seed cluster secret ${k}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
  } else {
    const syncedGoogleAuth = resolveGoogleAuthConfig(process.env, await clusterSecretsStore.getDecryptedMap());
    if (syncedGoogleAuth) {
      oauth.setGoogleAuth(syncedGoogleAuth);
      console.log(
        `[supervisor] Google email auth loaded from encrypted cluster secrets for ${syncedGoogleAuth.allowedEmails.length} owner email(s)`
      );
    }
  }
}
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
const dashboard = new ClusterDashboard({
  oauth,
  nodeName,
  clusterId,
  version,
  publicBaseUrl: publicBase,
  auditLogPath: resolveToolAuditPath(root),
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
    targets: sshTargetStore.listTargets(),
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
  listJobs: async () => {
    const devices = hub.listDevices().filter(d => d.online);
    return Promise.all(
      devices.map(async d => {
        try {
          const res = (await hub.request(d.deviceId, "job.list", undefined, 2500)) as { jobs?: any[] };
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
  syncClusterRepos: async () => {
    const mjsScript = path.join(root, "scripts", "release", "sync-cluster-repos.mjs");
    const ps1Script = path.join(root, "scripts", "release", "sync-cluster-repos.ps1");
    const runExec = (file: string, args: string[], cwdDir?: string) =>
      new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
        execFile(
          file,
          args,
          { cwd: cwdDir || root, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true },
          (err, stdout, stderr) => {
            const code = err && typeof (err as NodeJS.ErrnoException).code === "number"
              ? Number((err as NodeJS.ErrnoException).code)
              : err
                ? 1
                : 0;
            resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          }
        );
      });
    if (existsSync(mjsScript)) {
      const r = await runExec(process.execPath, [mjsScript, "--json"]);
      try {
        const parsed = JSON.parse(r.stdout.trim()) as {
          ok?: boolean;
          results?: Array<{ node: string; status: string; detail?: string }>;
        };
        if (Array.isArray(parsed.results)) {
          return { ok: parsed.ok ?? r.code === 0, results: parsed.results };
        }
      } catch {
        // Fallback to plain line summary below.
      }
      return {
        ok: r.code === 0,
        results: [{ node: nodeName, status: r.code === 0 ? "synced" : "error", detail: (r.stdout || r.stderr).trim().slice(0, 400) }]
      };
    }
    if (process.platform === "win32" && existsSync(ps1Script)) {
      const pwsh = existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
        ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
        : "powershell.exe";
      const r = await runExec(pwsh, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1Script]);
      return {
        ok: r.code === 0,
        results: [{ node: nodeName, status: r.code === 0 ? "synced" : "error", detail: (r.stdout || r.stderr).trim().slice(0, 400) }]
      };
    }
    const devRepoDir = (process.env.NOMSOD_DEV_REPO_DIR || "").trim();
    if (devRepoDir && existsSync(path.join(devRepoDir, ".git"))) {
      const r = await runExec("git", ["pull", "--ff-only"], devRepoDir);
      return {
        ok: r.code === 0,
        results: [{ node: nodeName, status: r.code === 0 ? "synced" : "error", detail: (r.stdout || r.stderr).trim().slice(0, 400) }]
      };
    }
    return {
      ok: true,
      results: [{ node: nodeName, status: "skipped", detail: "No sync script or NOMSOD_DEV_REPO_DIR configured" }]
    };
  },
  profileStore,
  sessionStore,
  memoryStore,
  sshMeshStore,
  sshTargetStore,
  upstreamMcpStore,
  relayStore,
  clusterSecretsStore
});
const runtimeManager = new RuntimeManager(
  root,
  controlPort,
  controlKey,
  runtimePorts,
  releaseManager,
  Number(process.env.NOMSOD_RUNTIME_DRAIN_TIMEOUT_MS || 300_000)
);

await runtimeManager.initialize();

const deviceIds = () => hub.listDevices().filter(d => !d.isSupportGuest).map(device => device.deviceId);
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
  endSupportSessionAcrossCluster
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

const publicServer = http.createServer(async (req, res) => {
  try {
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      sendJson(res, 400, { error: "invalid_url" });
      return;
    }

    if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "Authorization,Content-Type,MCP-Protocol-Version,Mcp-Method,Mcp-Name"
    });
    res.end();
    return;
  }

  if (await serveDistribution(req, res, url, root, resolveDistributionPeers)) return;

  if (await tempMedia.serveHttp(req, res, url, resolveDistributionPeers)) return;

  if (
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname.startsWith("/support/")
  ) {
    const supportSecurityHeaders: Record<string, string> = {
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
      "referrer-policy": "no-referrer"
    };
    const clientIp = extractClientIp(req);
    if (!supportRateLimiter.allow(clientIp)) {
      res.writeHead(429, {
        ...supportSecurityHeaders,
        "content-type": "application/json; charset=utf-8",
        "retry-after": "60"
      });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "rate_limited" }));
      return;
    }

    const match = url.pathname.match(/^\/support\/([^/]+)\/(NomsodSupport\.cmd|run\.ps1)$/);
    if (!match) {
      res.writeHead(404, {
        ...supportSecurityHeaders,
        "content-type": "application/json; charset=utf-8"
      });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "not_found" }));
      return;
    }

    let redeemToken = "";
    try {
      redeemToken = decodeURIComponent(match[1]);
    } catch {
      res.writeHead(400, {
        ...supportSecurityHeaders,
        "content-type": "application/json; charset=utf-8"
      });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "invalid_token" }));
      return;
    }
    const artifact = match[2];

    let pending = supportSessions.findPendingByRedeemToken(redeemToken);
    if (!pending && clusterKey) {
      await syncSupportSessionsWithPeers();
      pending = supportSessions.findPendingByRedeemToken(redeemToken);
    }

    if (!pending) {
      res.writeHead(404, {
        ...supportSecurityHeaders,
        "content-type": "text/plain; charset=utf-8"
      });
      res.end(req.method === "HEAD" ? undefined : "Invalid or expired support link.");
      return;
    }

    if (artifact === "NomsodSupport.cmd") {
      const body = renderSupportCmd(redeemToken);
      res.writeHead(200, {
        ...supportSecurityHeaders,
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="NomsodSupport.cmd"',
        "content-length": String(Buffer.byteLength(body, "utf8"))
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    const body = renderSupportRunPs1(redeemToken, pending);
    res.writeHead(200, {
      ...supportSecurityHeaders,
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(Buffer.byteLength(body, "utf8"))
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }

  if (url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "nomsod-supervisor",
      version,
      clusterId,
      supervisorPid: process.pid,
      connectedDevices: hub.listDevices().filter(d => !d.isSupportGuest).length,
      transport: "streamable-http-stateless",
      publicBase,
      runtime: runtimeManager.status().active,
      hubId: hub.id,
      deviceSetHash: deviceSetHash(deviceIds()),
      tunnelReady: localTunnelReady,
      peer: peerListener.publicStatus(),
      cluster: (({ consistent, missingDevices, drainRecommended, checkedAt, peers }) => ({
        consistent,
        missingDevices,
        drainRecommended,
        checkedAt,
        readyTunnelPeers: peers.filter(p => p.reachable && p.tunnelReady).length
      }))(clusterMonitor.current())
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/enroll/bootstrap") {
    const auth = String(req.headers.authorization || "");
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      sendJson(res, 401, { error: "invalid_enrollment_token" });
      return;
    }

    const platform = (url.searchParams.get("platform") || "").toLowerCase();
    const bundle = await enrollment.bootstrap(match[1], platform);
    if (!bundle) {
      sendJson(res, 401, { error: "invalid_or_expired_enrollment_token" });
      return;
    }

    sendJson(res, 200, bundle);
    return;
  }

  if (await oauth.handle(req, res, url)) return;

  if (await dashboard.handle(req, res, url)) return;

  if (url.pathname === "/devices" && req.method === "GET") {
    if (!(await oauth.isAuthorized(req))) {
      oauth.challenge(res);
      return;
    }
    sendJson(res, 200, { devices: hub.listDevices() });
    return;
  }

  if (url.pathname === "/jobs" && req.method === "GET") {
    if (!(await oauth.isAuthorized(req))) {
      oauth.challenge(res);
      return;
    }
    const devices = hub.listDevices();
    const results = await Promise.all(
      devices.map(async d => {
        try {
          const res = (await hub.request(d.deviceId, "job.list", undefined, 3000)) as { jobs?: unknown[] };
          return { deviceId: d.deviceId, hostname: d.hostname, jobs: res?.jobs || [] };
        } catch {
          return { deviceId: d.deviceId, hostname: d.hostname, jobs: [] };
        }
      })
    );
    sendJson(res, 200, { ok: true, devicesCount: devices.length, devices: results });
    return;
  }

  if (url.pathname === "/mcp") {
    const verified = await oauth.verifyBearerRequest(req);
    if (!verified) {
      oauth.challenge(res);
      return;
    }
    delete req.headers["x-nomsod-account-email"];
    delete req.headers["x-nomsod-token-key"];
    if (verified.email) {
      req.headers["x-nomsod-account-email"] = verified.email;
    }
    req.headers["x-nomsod-token-key"] = verified.tokenKey;
    runtimeManager.proxy(req, res);
    return;
  }

  sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    console.error(`[supervisor] publicServer error: ${error instanceof Error ? error.message : String(error)}`);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "internal_server_error" });
    } else {
      res.destroy();
    }
  }
});

publicServer.on("upgrade", (req, socket, head) => {
  let url: URL;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    socket.destroy();
    return;
  }

  if (url.pathname !== "/agent") {
    socket.destroy();
    return;
  }

  hub.handleUpgrade(req, socket, head);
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
upstreamMcpStore.start();
relayStore.start();
clusterSecretsStore.start();
const supportSyncIntervalMs = envOptionalInt("NOMSOD_SUPPORT_SYNC_MS") ?? 30_000;
const supportSyncTimer = setInterval(() => {
  void syncSupportSessionsWithPeers();
}, Math.max(5_000, supportSyncIntervalMs));
supportSyncTimer.unref();
void syncSupportSessionsWithPeers();
const sshKeySyncIntervalMs = envOptionalInt("NOMSOD_SSH_KEY_SYNC_MS") ?? 300_000;
const sshKeySyncTimer = setInterval(() => {
  scheduleSshTargetKeySync(500);
}, Math.max(30_000, sshKeySyncIntervalMs));
sshKeySyncTimer.unref();
scheduleSshTargetKeySync(25_000);

publicServer.keepAliveTimeout = 65_000;
publicServer.headersTimeout = 70_000;
publicServer.requestTimeout = 330_000;

startMacHousekeeping();

publicServer.on("error", exitOnServerError("public"));
publicServer.listen(port, host, () => {
  console.log(`[supervisor] node=${nodeName}`);
  console.log(`[supervisor] cluster=${clusterId}`);
  console.log(`[supervisor] Nomsod MCP public gateway: http://${host}:${port}`);
  console.log(`[supervisor] public MCP endpoint: ${publicBase}/mcp`);
  console.log(`[supervisor] agent endpoint: ws://${host}:${port}/agent`);
});

let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log("[supervisor] shutting down");
  tempMedia.stop();
  for (const timer of macHousekeepingTimers) clearTimeout(timer);
  clusterMonitor.stop();
  clearInterval(tunnelReadyTimer);
  clearInterval(supportSyncTimer);
  clearInterval(sshKeySyncTimer);
  sshTargetDispatcher.clearTimers();
  if (clusterCatchUpTimer) clearTimeout(clusterCatchUpTimer);
  macHousekeepingTimers = [];
  await peerListener.stop();
  await Promise.all([profileStore.stop(), sessionStore.stop(), memoryStore.stop(), sshMeshStore.stop(), sshTargetStore.stop(), upstreamMcpStore.stop(), relayStore.stop(), clusterSecretsStore.stop()]);
  await runtimeManager.shutdown();
  hub.close();

  const forceExitTimer = setTimeout(() => {
    console.warn("[supervisor] graceful shutdown timed out; forcing exit");
    process.exit(0);
  }, 8_000);
  forceExitTimer.unref();

  publicServer.closeIdleConnections?.();
  controlServer.closeIdleConnections?.();

  await Promise.all([
    new Promise<void>(resolve => publicServer.close(() => resolve())),
    new Promise<void>(resolve => controlServer.close(() => resolve())),
    Promise.resolve().then(() => {
      publicServer.closeAllConnections?.();
      controlServer.closeAllConnections?.();
    })
  ]);
  clearTimeout(forceExitTimer);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().finally(() => process.exit(0));
  });
}

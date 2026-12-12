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
import { ClusterDashboard, type DashboardDeviceInventoryItem } from "./dashboard.js";
import { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import { ClusterSshTargetStore } from "./ssh-target-store.js";
import {
  buildSshKeySetupCommands,
  computeClusterKeysHash,
  normalizeOpenSshPublicKey,
  type SshTargetKeySyncItemResult,
  type SshTargetKeySyncSummary,
  type SshTargetProbeResult,
  type SshTargetSaveParams,
  type SshTargetSetupCommands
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
  HEALTH_NONCE_RE,
  createPeerRequestAuth,
  mapControlErrorStatus,
  normalizeSocketHostPort,
  safeEqualString,
  signPeerHealthProof,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";
import {
  SupportRateLimiter,
  SupportSessionStore,
  extractClientIp,
  toPublicSupportSessionView
} from "./support-sessions.js";
import type {
  SupportRedeemResult,
  SupportSessionCreateResult,
  SupportSessionEndResult,
  SupportSessionRecord,
  SupportVerifyResult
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

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid request body: expected JSON object");
  }
  return parsed;
}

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

async function syncSupportSessionsWithPeers(): Promise<{ peersReached: number; applied: number }> {
  if (!clusterKey) return { peersReached: 0, applied: 0 };
  let peers: string[];
  try {
    peers = await resolveAuthenticatedPeersRef();
  } catch {
    return { peersReached: 0, applied: 0 };
  }
  if (peers.length === 0) return { peersReached: 0, applied: 0 };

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
      peers = await resolveAuthenticatedPeersRef();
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
        await supportSessions.mergePeerRecords([res.json.session]);
        return {
          ok: true,
          session: res.json.session as SupportSessionRecord,
          supportToken: res.json.supportToken
        };
      }
      if (res.status === 401 && res.json?.reason) {
        return {
          ok: false,
          reason: res.json.reason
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

type SupportLiveDevice = ReturnType<AgentHub["listDevices"]>[number] & { hostNode?: string };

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

interface PeerDeviceInventoryPayload {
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

async function fetchPeerDeviceInventories(): Promise<PeerDeviceInventoryPayload[]> {
  if (!clusterKey) return [];
  let peers: string[];
  try {
    peers = await resolveAuthenticatedPeersRef();
  } catch {
    return [];
  }
  if (peers.length === 0) return [];
  const results = await Promise.all(
    peers.map(async baseUrl => {
      const res = await peerJsonRequest(baseUrl, "GET", "/internal/devices/inventory", undefined, 3_000, 2 * 1024 * 1024);
      if (!res || res.status !== 200 || !res.json?.ok) return null;
      return res.json as PeerDeviceInventoryPayload;
    })
  );
  return results.filter((r): r is PeerDeviceInventoryPayload => Boolean(r));
}

async function buildDeviceInventoryAcrossCluster(): Promise<DashboardDeviceInventoryItem[]> {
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
  const sshTargetItems: DashboardDeviceInventoryItem[] = sshTargetStore.listTargets().map(t => ({
    deviceId: t.deviceId,
    displayName: t.label,
    hostname: t.remoteHostname || t.host,
    category: "ssh",
    platform: t.platform === "windows" ? "win32" : t.platform === "macos" ? "darwin" : t.platform === "linux" ? "linux" : "ssh",
    arch: "ssh",
    version: "agentless-ssh",
    online: t.online,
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

async function fetchPeerSupportDevices(): Promise<SupportLiveDevice[]> {
  if (!clusterKey) return [];
  let peers: string[];
  try {
    peers = await resolveAuthenticatedPeersRef();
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

async function forwardSupportRequestToPeers(
  deviceId: string,
  method: string,
  params: unknown,
  timeoutMs?: number
): Promise<unknown> {
  if (!clusterKey) {
    throw new Error(`Device is offline or unknown: ${deviceId}`);
  }
  const peers = await resolveAuthenticatedPeersRef();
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
    throw new Error(res.json?.error || `Remote support request failed: HTTP ${res.status}`);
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

  hub.updateSupportDeviceLabel(updated.deviceId, updated.label);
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
      peers = await resolveAuthenticatedPeersRef();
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

function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function renderSupportRunPs1(redeemToken: string, session: SupportSessionRecord): string {
  const wsUrl = publicBase.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://") + "/agent";
  const templateCandidates = [
    path.join(root, "scripts", "windows", "support-bootstrap.ps1"),
    path.join(root, "data", "distribution", "install", "support-bootstrap.ps1")
  ];
  const templatePath = templateCandidates.find((candidate) => existsSync(candidate)) ?? templateCandidates[0];
  const template = readFileSync(templatePath, "utf8");
  return template
    .replace(/(\[string\]\$WsUrl\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(wsUrl)}'`)
    .replace(/(\[string\]\$PublicBaseUrl\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(publicBase)}'`)
    .replace(/(\[string\]\$RedeemToken\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(redeemToken)}'`)
    .replace(/(\[string\]\$SessionId\s*=\s*)"[^"]*"/, `$1'${psSingleQuote(session.sessionId)}'`)
    .replace(
      /(\[string\]\$Persistent\s*=\s*)"[^"]*"/,
      `$1'${session.persistent ? "true" : "false"}'`
    )
    .replace(/__WS_URL__/g, psSingleQuote(wsUrl))
    .replace(/__PUBLIC_BASE_URL__/g, psSingleQuote(publicBase))
    .replace(/__REDEEM_TOKEN__/g, psSingleQuote(redeemToken))
    .replace(/__SESSION_ID__/g, psSingleQuote(session.sessionId))
    .replace(/__PERSISTENT__/g, session.persistent ? "true" : "false")
    .replace(/__LABEL__/g, psSingleQuote(session.label.replace(/[\r\n\x00]+/g, " ")));
}

function renderSupportCmd(redeemToken: string): string {
  const ps1Url = `${publicBase}/support/${encodeURIComponent(redeemToken)}/run.ps1`;
  const lines = [
    "@echo off",
    "setlocal",
    "echo Nomsod Support - Starting setup...",
    "echo Downloading setup script...",
    'set "TMP_PS1=%TEMP%\\nomsod-support-%RANDOM%-%RANDOM%.ps1"',
    `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Headers @{'Cache-Control'='no-store'} -Uri '${psSingleQuote(ps1Url)}' -OutFile $env:TMP_PS1"`,
    "if errorlevel 1 (",
    "  echo.",
    "  echo [FAILED] Failed to download Nomsod Support script.",
    "  echo Press any key to close this window...",
    "  pause >nul",
    "  exit /b 1",
    ")",
    'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%TMP_PS1%"',
    'set "INSTALL_EXIT=%ERRORLEVEL%"',
    'del /f /q "%TMP_PS1%" >nul 2>&1',
    "echo.",
    "echo Press any key to close this window...",
    "pause >nul",
    'if "%INSTALL_EXIT%"=="0" (',
    '  endlocal & (goto) 2>nul & del /f /q "%~f0" >nul 2>&1',
    ")",
    "endlocal",
    "exit /b %INSTALL_EXIT%",
    ""
  ];
  return lines.join("\r\n");
}

async function verifySupportTokenWithSync(rawToken: string): Promise<SupportVerifyResult> {
  const first = supportSessions.verifySupportToken(rawToken);
  if (first.ok || first.reason !== "invalid" || !clusterKey) {
    return first;
  }
  await syncSupportSessionsWithPeers();
  return supportSessions.verifySupportToken(rawToken);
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

function getClusterSshKeys(): { activeKeys: string[]; revokedKeys: string[]; keysHash: string } {
  const activeByBody = new Map<string, string>();
  const revokedByBody = new Map<string, string>();
  const addActive = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const body = normalizeOpenSshPublicKey(trimmed, false) || trimmed;
    if (!activeByBody.has(body)) activeByBody.set(body, trimmed);
  };
  const addRevoked = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const body = normalizeOpenSshPublicKey(trimmed, false) || trimmed;
    if (!revokedByBody.has(body)) revokedByBody.set(body, trimmed);
  };
  for (const node of sshMeshStore.listNodes(true)) {
    const key = node.clientPublicKey?.trim();
    if (!key) continue;
    if (node.revoked) {
      addRevoked(key);
    } else {
      addActive(key);
    }
  }
  try {
    const localPubPath = path.join(os.homedir(), ".ssh", "nomsod_mesh_ed25519.pub");
    if (existsSync(localPubPath)) {
      const pub = readFileSync(localPubPath, "utf8").trim();
      if (pub) addActive(pub);
    }
  } catch {}
  for (const body of activeByBody.keys()) {
    revokedByBody.delete(body);
  }
  const activeKeys = [...activeByBody.values()];
  const revokedKeys = [...revokedByBody.values()];
  return {
    activeKeys,
    revokedKeys,
    keysHash: computeClusterKeysHash(activeKeys, revokedKeys)
  };
}

function getSshTargetSetupCommands(): SshTargetSetupCommands {
  return buildSshKeySetupCommands(getClusterSshKeys().activeKeys);
}

function resolveSshRelayCandidates(preferredViaNode?: string) {
  const onlineAgents = hub.listDevices().filter(d => d.online && !d.isSupportGuest);
  if (onlineAgents.length === 0) return [];
  const ordered: typeof onlineAgents = [];
  const seen = new Set<string>();
  const add = (d: (typeof onlineAgents)[number] | undefined) => {
    if (!d || seen.has(d.deviceId)) return;
    seen.add(d.deviceId);
    ordered.push(d);
  };
  const pref = preferredViaNode?.trim().toLowerCase();
  if (pref) {
    add(
      onlineAgents.find(
        d =>
          d.deviceId.toLowerCase() === pref ||
          d.displayName.toLowerCase() === pref ||
          d.hostname.toLowerCase() === pref
      )
    );
  }
  add(
    onlineAgents.find(
      d =>
        d.displayName.toLowerCase() === nodeName.toLowerCase() ||
        d.hostname.toLowerCase() === nodeName.toLowerCase()
    )
  );
  for (const d of onlineAgents) add(d);
  return ordered;
}

function isSshRelayFailoverError(msg: string, method?: string): boolean {
  const m = msg.toLowerCase();
  const isSshAuthMethod = method === "ssh.probe" || method === "ssh.sync_keys";
  return (
    m.includes("permission denied (") ||
    (isSshAuthMethod && m.includes("permission denied")) ||
    m.includes("connection timed out") ||
    m.includes("operation timed out") ||
    m.includes("timed out") ||
    m.includes("connection refused") ||
    m.includes("no route to host") ||
    m.includes("network is unreachable") ||
    m.includes("host is down") ||
    m.includes("could not resolve") ||
    m.includes("connection reset") ||
    m.includes("econnrefused") ||
    m.includes("econnreset") ||
    m.includes("ehostunreach") ||
    m.includes("etimedout") ||
    m.includes("agent offline") ||
    m.includes("device is offline") ||
    m.includes("device disconnected") ||
    m.includes("device not connected")
  );
}

async function dispatchSshTargetRequest(
  targetDeviceId: string,
  method: string,
  params: unknown,
  timeoutMs?: number,
  overrideViaNode?: string
): Promise<unknown> {
  const target = sshTargetStore.getTarget(targetDeviceId);
  if (!target) {
    throw new Error(`Unknown SSH target: ${targetDeviceId}`);
  }
  const allCandidates = resolveSshRelayCandidates(overrideViaNode || target.viaNode);
  const candidates = overrideViaNode
    ? allCandidates.filter(d => {
        const pref = overrideViaNode.trim().toLowerCase();
        return (
          d.deviceId.toLowerCase() === pref ||
          d.displayName.toLowerCase() === pref ||
          d.hostname.toLowerCase() === pref
        );
      })
    : allCandidates;
  if (candidates.length === 0) {
    throw new Error(
      overrideViaNode
        ? `Requested relay node "${overrideViaNode}" is offline or unavailable for ${target.deviceId}.`
        : `No online Nomsod cluster agent available to relay SSH request to ${target.deviceId} (${target.host}).`
    );
  }
  const baseTimeout = timeoutMs ? Math.min(timeoutMs + 5_000, 310_000) : 90_000;
  const totalBudgetMs = Math.min(Math.max(baseTimeout, 30_000), 310_000);
  const deadlineMs = Date.now() + totalBudgetMs;
  let lastErr: unknown = null;
  let lastViaNodeLabel = candidates[0].displayName || candidates[0].hostname || nodeName;
  for (let i = 0; i < candidates.length; i++) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < 3_000) {
      if (!lastErr) lastErr = new Error(`SSH relay timeout budget exhausted for ${target.deviceId}`);
      break;
    }
    const perAttemptRpcTimeout = Math.min(baseTimeout, remainingMs);
    const perAttemptInnerTimeout = timeoutMs
      ? Math.min(timeoutMs, Math.max(3_000, perAttemptRpcTimeout - 2_000))
      : undefined;
    const relay = candidates[i];
    const viaNodeLabel = relay.displayName || relay.hostname || nodeName;
    lastViaNodeLabel = viaNodeLabel;
    try {
      const result = await hub.request(
        relay.deviceId,
        "ssh_target.exec_rpc",
        {
          target: {
            id: target.id,
            deviceId: target.deviceId,
            host: target.host,
            port: target.port,
            username: target.username,
            platform: target.platform,
            identityFile: target.identityFile
          },
          method,
          params: params && typeof params === "object" ? params : {},
          viaNodeLabel,
          timeoutMs: perAttemptInnerTimeout
        },
        perAttemptRpcTimeout
      );
      if (method === "ssh.probe" && result && typeof result === "object") {
        const probeRes = result as SshTargetProbeResult;
        if (!probeRes.ok && i < candidates.length - 1 && isSshRelayFailoverError(probeRes.error || "", method)) {
          lastErr = new Error(probeRes.error || "SSH probe failed");
          continue;
        }
        await sshTargetStore.recordProbeResult(target.id, probeRes);
        if (probeRes.ok) {
          const { keysHash } = getClusterSshKeys();
          if (target.syncedKeysHash !== keysHash) {
            void syncSshTargetKeys({ idOrDeviceId: target.id }).catch(err => {
              console.warn(`[ssh-target] post-probe key sync error for ${target.deviceId}: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
        }
      } else {
        void sshTargetStore.markActivity(target.id, true);
      }
      return result;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (i < candidates.length - 1 && isSshRelayFailoverError(msg, method)) {
        console.log(
          `[ssh-target] relay ${viaNodeLabel} failed for ${target.deviceId} (${msg}); failing over to next cluster agent`
        );
        continue;
      }
      break;
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr || "SSH request failed");
  if (method === "ssh.probe") {
    const failProbe: SshTargetProbeResult = {
      ok: false,
      id: target.id,
      deviceId: target.deviceId,
      viaNode: lastViaNodeLabel,
      latencyMs: 0,
      error: msg
    };
    await sshTargetStore.recordProbeResult(target.id, failProbe);
    return failProbe;
  }
  void sshTargetStore.markActivity(target.id, false, msg);
  throw lastErr instanceof Error ? lastErr : new Error(msg);
}

let sshKeySyncInFlight = false;
let sshKeySyncPending = false;
let sshKeySyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let clusterCatchUpTimer: ReturnType<typeof setTimeout> | null = null;
const sshTargetSyncLocks = new Map<string, Promise<SshTargetKeySyncItemResult>>();

function computeNodeStaggerMs(name: string, maxStaggerMs = 15_000): number {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.max(1, maxStaggerMs);
}

async function syncSingleSshTargetKeys(
  target: ReturnType<ClusterSshTargetStore["listTargets"]>[number],
  activeKeys: string[],
  revokedKeys: string[],
  keysHash: string,
  force: boolean
): Promise<SshTargetKeySyncItemResult> {
  const existing = sshTargetSyncLocks.get(target.id);
  if (existing) return existing;

  const run = (async (): Promise<SshTargetKeySyncItemResult> => {
    const fresh = sshTargetStore.getTarget(target.id) || target;
    if (!force && fresh.syncedKeysHash === keysHash) {
      return {
        id: fresh.id,
        deviceId: fresh.deviceId,
        label: fresh.label,
        ok: true,
        skipped: true,
        totalClusterKeys: fresh.syncedKeyCount ?? activeKeys.length
      };
    }
    try {
      const res = (await dispatchSshTargetRequest(
        fresh.id,
        "ssh.sync_keys",
        { activeKeys, revokedKeys },
        30_000
      )) as {
        ok?: boolean;
        viaNode?: string;
        added?: number;
        removed?: number;
        totalClusterKeys?: number;
        filePath?: string;
        error?: string;
      };
      if (res && res.ok) {
        await sshTargetStore.recordKeySyncResult(fresh.id, {
          ok: true,
          keysHash,
          keyCount: typeof res.totalClusterKeys === "number" ? res.totalClusterKeys : activeKeys.length
        });
        return {
          id: fresh.id,
          deviceId: fresh.deviceId,
          label: fresh.label,
          ok: true,
          viaNode: res.viaNode,
          added: res.added,
          removed: res.removed,
          totalClusterKeys: res.totalClusterKeys ?? activeKeys.length,
          filePath: res.filePath
        };
      }
      const errMsg = res?.error || "ssh.sync_keys returned failure";
      await sshTargetStore.recordKeySyncResult(fresh.id, {
        ok: false,
        keysHash,
        keyCount: activeKeys.length,
        error: errMsg
      });
      return {
        id: fresh.id,
        deviceId: fresh.deviceId,
        label: fresh.label,
        ok: false,
        viaNode: res?.viaNode,
        error: errMsg
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await sshTargetStore.recordKeySyncResult(fresh.id, {
        ok: false,
        keysHash,
        keyCount: activeKeys.length,
        error: errMsg
      });
      return {
        id: fresh.id,
        deviceId: fresh.deviceId,
        label: fresh.label,
        ok: false,
        error: errMsg
      };
    }
  })().finally(() => {
    if (sshTargetSyncLocks.get(target.id) === run) {
      sshTargetSyncLocks.delete(target.id);
    }
  });

  sshTargetSyncLocks.set(target.id, run);
  return run;
}

async function syncSshTargetKeys(opts?: {
  idOrDeviceId?: string;
  force?: boolean;
}): Promise<SshTargetKeySyncSummary> {
  const { activeKeys, revokedKeys, keysHash } = getClusterSshKeys();
  const targets = opts?.idOrDeviceId
    ? (() => {
        const t = sshTargetStore.getTarget(opts.idOrDeviceId);
        if (!t) throw new Error(`Unknown SSH target: ${opts.idOrDeviceId}`);
        return [t];
      })()
    : sshTargetStore.listTargets();

  const results: SshTargetKeySyncItemResult[] = [];
  let synced = 0;
  let skipped = 0;
  let failed = 0;

  for (const target of targets) {
    const item = await syncSingleSshTargetKeys(target, activeKeys, revokedKeys, keysHash, Boolean(opts?.force));
    results.push(item);
    if (!item.ok) failed++;
    else if (item.skipped) skipped++;
    else synced++;
  }

  return {
    ok: failed === 0,
    keysHash,
    activeKeyCount: activeKeys.length,
    revokedKeyCount: revokedKeys.length,
    synced,
    skipped,
    failed,
    results
  };
}

function scheduleSshTargetKeySync(delayMs = 3_000): void {
  const effectiveDelay = delayMs + computeNodeStaggerMs(nodeName, 12_000);
  if (sshKeySyncInFlight) {
    sshKeySyncPending = true;
    return;
  }
  if (sshKeySyncDebounceTimer) clearTimeout(sshKeySyncDebounceTimer);
  sshKeySyncDebounceTimer = setTimeout(() => {
    sshKeySyncDebounceTimer = null;
    if (sshKeySyncInFlight) {
      sshKeySyncPending = true;
      return;
    }
    if (sshTargetStore.listTargets().length === 0) return;
    sshKeySyncInFlight = true;
    sshKeySyncPending = false;
    void syncSshTargetKeys()
      .then(summary => {
        if (summary.synced > 0 || summary.failed > 0) {
          console.log(
            `[ssh-target] auto key sync complete: synced=${summary.synced} skipped=${summary.skipped} failed=${summary.failed} (keys=${summary.activeKeyCount})`
          );
        }
      })
      .catch(err => {
        console.warn(`[ssh-target] auto key sync error: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        sshKeySyncInFlight = false;
        if (sshKeySyncPending) {
          sshKeySyncPending = false;
          scheduleSshTargetKeySync(2_000);
        }
      });
  }, effectiveDelay);
  sshKeySyncDebounceTimer.unref();
}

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

const controlServer = http.createServer(async (req, res) => {
  const providedKey = typeof req.headers["x-nomsod-control-key"] === "string"
    ? req.headers["x-nomsod-control-key"]
    : "";
  if (!safeEqualString(providedKey, controlKey)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  let url: URL;
  try {
    url = new URL(req.url || "/", `http://127.0.0.1:${controlPort}`);
  } catch {
    sendJson(res, 400, { error: "invalid_url" });
    return;
  }

  try {
    if (req.method === "GET" && url.pathname === "/devices") {
      const localDevices: SupportLiveDevice[] = hub.listDevices().map(d =>
        d.isSupportGuest ? { ...d, hostNode: nodeName } : d
      );
      const localIds = new Set(localDevices.map(d => d.deviceId));
      const peerSupportDevices = await fetchPeerSupportDevices();
      const merged = [...localDevices];
      for (const peerDev of peerSupportDevices) {
        if (!localIds.has(peerDev.deviceId)) {
          localIds.add(peerDev.deviceId);
          merged.push(peerDev);
        }
      }
      for (const sshDev of buildVirtualSshDevices()) {
        if (!localIds.has(sshDev.deviceId)) {
          localIds.add(sshDev.deviceId);
          merged.push(sshDev as unknown as SupportLiveDevice);
        }
      }
      sendJson(res, 200, { devices: merged });
      return;
    }

    if (req.method === "GET" && url.pathname === "/jobs") {
      const devices = hub.listDevices().filter(d => d.online);
      const results = await Promise.all(
        devices.map(async d => {
          try {
            const resJobs = (await hub.request(d.deviceId, "job.list", undefined, 3000)) as { jobs?: unknown[] };
            return { deviceId: d.deviceId, hostname: d.hostname, jobs: resJobs?.jobs || [] };
          } catch {
            return { deviceId: d.deviceId, hostname: d.hostname, jobs: [] };
          }
        })
      );
      sendJson(res, 200, { ok: true, devicesCount: devices.length, devices: results });
      return;
    }

    if (req.method === "POST" && url.pathname === "/enrollment/invite") {
      const body = await readJsonBody(req, 16 * 1024);
      const platformRaw = String(body.platform || "any").toLowerCase();
      const platform: EnrollmentPlatform =
        platformRaw === "windows" || platformRaw === "macos" ? platformRaw : "any";
      const ttlSeconds = typeof body.ttlSeconds === "number" ? body.ttlSeconds : 600;
      sendJson(res, 200, enrollment.createInvite(platform, ttlSeconds));
      return;
    }

    if (req.method === "POST" && url.pathname === "/request") {
      const body = await readJsonBody(req);
      const targetDeviceId = String(body.deviceId || "");
      const method = String(body.method || body.action || "");
      const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
      const result = targetDeviceId.startsWith("ssh_")
        ? await dispatchSshTargetRequest(targetDeviceId, method, body.params, timeoutMs)
        : targetDeviceId.startsWith("support_") && !hub.hasDevice(targetDeviceId)
          ? await forwardSupportRequestToPeers(targetDeviceId, method, body.params, timeoutMs)
          : await hub.request(targetDeviceId, method, body.params, timeoutMs);
      sendJson(res, 200, { result });
      return;
    }

    if (req.method === "GET" && url.pathname === "/ssh-targets") {
      sendJson(res, 200, {
        targets: sshTargetStore.listTargets(),
        setupCommands: getSshTargetSetupCommands()
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/ssh-targets") {
      const body = await readJsonBody(req, 32 * 1024);
      const target = await sshTargetStore.saveTarget(body as SshTargetSaveParams);
      sendJson(res, 200, {
        ok: true,
        target,
        setupCommands: getSshTargetSetupCommands()
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/ssh-targets/test") {
      const body = await readJsonBody(req, 16 * 1024);
      const idOrDeviceId = String(body.idOrDeviceId || body.id || body.deviceId || "").trim();
      if (!idOrDeviceId) {
        sendJson(res, 400, { error: "idOrDeviceId is required" });
        return;
      }
      const viaNode = typeof body.viaNode === "string" && body.viaNode.trim() ? body.viaNode.trim() : undefined;
      const probe = await dispatchSshTargetRequest(idOrDeviceId, "ssh.probe", {}, 20_000, viaNode);
      sendJson(res, 200, probe);
      return;
    }

    if (req.method === "POST" && url.pathname === "/ssh-targets/delete") {
      const body = await readJsonBody(req, 16 * 1024);
      const idOrDeviceId = String(body.idOrDeviceId || body.id || body.deviceId || "").trim();
      if (!idOrDeviceId) {
        sendJson(res, 400, { error: "idOrDeviceId is required" });
        return;
      }
      const deleted = await sshTargetStore.deleteTarget(idOrDeviceId);
      sendJson(res, 200, { ok: deleted.deleted, id: deleted.id, deviceId: `ssh_${deleted.id}` });
      return;
    }

    if (req.method === "POST" && url.pathname === "/ssh-targets/sync-keys") {
      const body = await readJsonBody(req, 16 * 1024);
      const idOrDeviceId =
        typeof body.idOrDeviceId === "string" && body.idOrDeviceId.trim()
          ? body.idOrDeviceId.trim()
          : undefined;
      const force = Boolean(body.force);
      const summary = await syncSshTargetKeys({ idOrDeviceId, force });
      sendJson(res, 200, summary);
      return;
    }

    if (req.method === "POST" && url.pathname === "/support/sessions") {
      const body = await readJsonBody(req, 32 * 1024);
      const { session, redeemToken } = await supportSessions.createSession({
        label: typeof body.label === "string" ? body.label : undefined,
        persistent: typeof body.persistent === "boolean" ? body.persistent : undefined,
        ttlMinutes:
          body.ttlMinutes === null
            ? null
            : typeof body.ttlMinutes === "number"
              ? body.ttlMinutes
              : undefined
      });
      void syncSupportSessionsWithPeers();
      const encodedToken = encodeURIComponent(redeemToken);
      const cmdUrl = `${publicBase}/support/${encodedToken}/NomsodSupport.cmd`;
      const ps1Url = `${publicBase}/support/${encodedToken}/run.ps1`;
      const responseBody: SupportSessionCreateResult = {
        sessionId: session.sessionId,
        deviceId: session.deviceId,
        label: session.label,
        persistent: session.persistent,
        supportMode: session.persistent ? "persistent" : "ephemeral",
        status: session.status,
        originNode: session.originNode,
        redeemExpiresAt: new Date(session.redeemExpiresAtMs).toISOString(),
        expiresAt: session.expiresAtMs !== null ? new Date(session.expiresAtMs).toISOString() : null,
        cmdUrl,
        ps1Url,
        oneLiner: `irm '${psSingleQuote(ps1Url)}' | iex`
      };
      sendJson(res, 200, responseBody);
      return;
    }

    if (req.method === "GET" && url.pathname === "/support/sessions") {
      const liveByDeviceId = new Map<
        string,
        { online: boolean; hostNode?: string; sessionType?: "interactive" | "service_session0" }
      >();
      for (const dev of hub.listDevices()) {
        if (!dev.isSupportGuest) continue;
        liveByDeviceId.set(dev.deviceId, {
          online: dev.online,
          hostNode: nodeName,
          sessionType: dev.sessionType
        });
      }
      const peerSupportDevices = await fetchPeerSupportDevices();
      for (const dev of peerSupportDevices) {
        if (!liveByDeviceId.has(dev.deviceId) || dev.online) {
          liveByDeviceId.set(dev.deviceId, {
            online: dev.online,
            hostNode: dev.hostNode,
            sessionType: dev.sessionType
          });
        }
      }
      const sessions = supportSessions.listSessions().map(rec =>
        toPublicSupportSessionView(rec, liveByDeviceId.get(rec.deviceId) ?? { online: false })
      );
      sendJson(res, 200, { sessions });
      return;
    }

    if (req.method === "POST" && url.pathname === "/support/sessions/rename") {
      const body = await readJsonBody(req, 32 * 1024);
      const id = String(body.sessionIdOrDeviceId || body.sessionId || body.deviceId || "");
      const label = typeof body.label === "string" ? body.label : "";
      const renamed = await renameSupportSessionAcrossCluster(id, label);
      sendJson(res, renamed.ok ? 200 : 404, renamed);
      return;
    }

    if (req.method === "POST" && url.pathname === "/support/sessions/end") {
      const body = await readJsonBody(req, 32 * 1024);
      const id = String(body.sessionIdOrDeviceId || body.sessionId || body.deviceId || "");
      const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
      const ended = await endSupportSessionAcrossCluster(id, reason);
      sendJson(res, ended.ok ? 200 : 404, ended);
      return;
    }

    if (req.method === "POST" && url.pathname === "/temp-media") {
      const body = await readJsonBody(req, 20 * 1024 * 1024);
      const created = tempMedia.create({
        base64: String(body.base64 || ""),
        mimeType: String(body.mimeType || "image/png"),
        ttlSeconds: typeof body.ttlSeconds === "number" ? body.ttlSeconds : undefined,
        maxViews: typeof body.maxViews === "number" ? body.maxViews : undefined,
        filename: typeof body.filename === "string" ? body.filename : undefined
      });
      sendJson(res, 200, created);
      return;
    }

    if (req.method === "POST" && url.pathname === "/reload") {
      sendJson(res, 200, await runtimeManager.reload());
      return;
    }

    if (req.method === "POST" && url.pathname === "/rollback") {
      sendJson(res, 200, await runtimeManager.rollback());
      return;
    }

    if (req.method === "GET" && url.pathname === "/profile/context") {
      const maxPolicyBytesRaw = Number(url.searchParams.get("maxPolicyBytes") || "");
      const maxSkillsRaw = Number(url.searchParams.get("maxSkills") || "");
      sendJson(
        res,
        200,
        await profileStore.getGlobalContext({
          maxPolicyBytes: Number.isFinite(maxPolicyBytesRaw) && maxPolicyBytesRaw > 0 ? maxPolicyBytesRaw : undefined,
          maxSkills: Number.isFinite(maxSkillsRaw) && maxSkillsRaw > 0 ? maxSkillsRaw : undefined
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/profile/skill") {
      const name = url.searchParams.get("name") || "";
      const file = url.searchParams.get("file") || undefined;
      sendJson(res, 200, await profileStore.readGlobalSkill(name, file));
      return;
    }

    if (req.method === "POST" && url.pathname === "/profile/policy") {
      const body = await readJsonBody(req, 1024 * 1024);
      if (typeof body.content !== "string") {
        sendJson(res, 400, { error: "Invalid content: expected string" });
        return;
      }
      sendJson(
        res,
        200,
        await profileStore.saveGlobalPolicy({
          content: body.content,
          expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/profile/skill") {
      const body = await readJsonBody(req, 1024 * 1024);
      if (typeof body.name !== "string" || typeof body.content !== "string") {
        sendJson(res, 400, { error: "Invalid name or content: expected string" });
        return;
      }
      sendJson(
        res,
        200,
        await profileStore.saveGlobalSkill({
          name: body.name,
          content: body.content,
          file: typeof body.file === "string" ? body.file : undefined,
          expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/profile/skill/delete") {
      const body = await readJsonBody(req, 64 * 1024);
      sendJson(
        res,
        200,
        await profileStore.deleteGlobalSkill({
          name: String(body.name || ""),
          file: typeof body.file === "string" ? body.file : undefined
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/profile/sync") {
      sendJson(res, 200, await profileStore.syncWithPeers());
      return;
    }

    if (req.method === "GET" && url.pathname === "/sessions") {
      const statusRaw = url.searchParams.get("status") || undefined;
      const status =
        statusRaw === "active" || statusRaw === "done" || statusRaw === "all"
          ? statusRaw
          : undefined;
      const tag = url.searchParams.get("tag") || undefined;
      const accountEmail = url.searchParams.get("accountEmail") || undefined;
      const chatPlatform = url.searchParams.get("chatPlatform") || undefined;
      const repo = url.searchParams.get("repo") || undefined;
      const device = url.searchParams.get("device") || undefined;
      const queryText = url.searchParams.get("query") || undefined;
      const limitRaw = Number(url.searchParams.get("limit") || "");
      sendJson(
        res,
        200,
        await sessionStore.listSessions({
          status,
          tag,
          accountEmail,
          chatPlatform,
          repo,
          device,
          query: queryText,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/sessions/get") {
      sendJson(res, 200, await sessionStore.getSession(parseSessionGetQuery(url)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/sessions/checkpoint") {
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      const checkpointNote = typeof body.checkpointNote === "string" ? body.checkpointNote : undefined;
      const saved = await sessionStore.saveSessionCheckpoint({
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        addTags: Array.isArray(body.addTags) ? body.addTags.map(String) : undefined,
        relatedRepos: Array.isArray(body.relatedRepos) ? body.relatedRepos.map(String) : undefined,
        devices: Array.isArray(body.devices) ? body.devices.map(String) : undefined,
        summary: typeof body.summary === "string" ? body.summary : undefined,
        currentState: typeof body.currentState === "string" ? body.currentState : undefined,
        decisions: Array.isArray(body.decisions) ? body.decisions.map(String) : undefined,
        appendDecisions: Array.isArray(body.appendDecisions) ? body.appendDecisions.map(String) : undefined,
        nextSteps: Array.isArray(body.nextSteps) ? body.nextSteps.map(String) : undefined,
        appendNextSteps: Array.isArray(body.appendNextSteps) ? body.appendNextSteps.map(String) : undefined,
        checkpointNote,
        reopen: body.reopen === true,
        accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
        chatPlatform: typeof body.chatPlatform === "string" ? body.chatPlatform : undefined,
        chatTitle: typeof body.chatTitle === "string" ? body.chatTitle : undefined,
        conversationUrl: typeof body.conversationUrl === "string" ? body.conversationUrl : undefined,
        relatedMemoryIds: Array.isArray(body.relatedMemoryIds) ? body.relatedMemoryIds.map(String) : undefined,
        expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined
      });
      sendJson(res, 200, saved);
      void (async () => {
        try {
          const detail = await sessionStore.getSession({ sessionId: saved.sessionId, mode: "compact" });
          if (detail.session) {
            const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
            await relayStore.notifySessionEvent("session.checkpoint", detail.session, checkpointNote, fallbackEnv);
          }
        } catch {}
      })();
      return;
    }

    if (req.method === "POST" && url.pathname === "/sessions/close") {
      const body = await readJsonBody(req, 512 * 1024);
      const finalNote = typeof body.finalNote === "string" ? body.finalNote : undefined;
      const closed = await sessionStore.closeSession({
        sessionId: String(body.sessionId || ""),
        summary: typeof body.summary === "string" ? body.summary : undefined,
        finalNote
      });
      sendJson(res, 200, closed);
      void (async () => {
        try {
          const detail = await sessionStore.getSession({ sessionId: closed.sessionId, mode: "compact" });
          if (detail.session) {
            const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
            await relayStore.notifySessionEvent("session.close", detail.session, finalNote, fallbackEnv);
          }
        } catch {}
      })();
      return;
    }

    if (req.method === "POST" && url.pathname === "/sessions/sync") {
      sendJson(res, 200, await sessionStore.syncWithPeers());
      return;
    }

    if (req.method === "GET" && url.pathname === "/memories") {
      const queryText = url.searchParams.get("query") || undefined;
      const category = url.searchParams.get("category") || undefined;
      const tag = url.searchParams.get("tag") || undefined;
      const accountEmail = url.searchParams.get("accountEmail") || undefined;
      const limitRaw = Number(url.searchParams.get("limit") || "");
      const includeContentParam = (url.searchParams.get("includeContent") || "").toLowerCase();
      const includeContent = includeContentParam === "1" || includeContentParam === "true";
      sendJson(
        res,
        200,
        await memoryStore.searchMemories({
          query: queryText,
          category,
          tag,
          accountEmail,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
          includeContent
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/memories/get") {
      const memoryId = url.searchParams.get("memoryId") || "";
      const includeHistoryParam = (url.searchParams.get("includeHistory") || "").toLowerCase();
      const includeHistory = includeHistoryParam === "1" || includeHistoryParam === "true";
      const revision = url.searchParams.get("revision") || undefined;
      sendJson(res, 200, await memoryStore.getMemory({ memoryId, includeHistory, revision }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/memories/save") {
      const body = await readJsonBody(req, 512 * 1024);
      sendJson(
        res,
        200,
        await memoryStore.saveMemory({
          memoryId: typeof body.memoryId === "string" ? body.memoryId : undefined,
          title: typeof body.title === "string" ? body.title : "",
          category: typeof body.category === "string" ? body.category : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          content: typeof body.content === "string" ? body.content : "",
          expectedSha256: typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined,
          accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
          chatPlatform: typeof body.chatPlatform === "string" ? body.chatPlatform : undefined,
          sourceSessionId: typeof body.sourceSessionId === "string" ? body.sourceSessionId : undefined,
          lastVerifiedAtMs: typeof body.lastVerifiedAtMs === "number" ? body.lastVerifiedAtMs : undefined,
          expiresAtMs: typeof body.expiresAtMs === "number" ? body.expiresAtMs : undefined,
          bump: body.bump === "minor" || body.bump === "major" ? body.bump : undefined,
          changeNote: typeof body.changeNote === "string" ? body.changeNote : undefined
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/memories/delete") {
      const body = await readJsonBody(req, 64 * 1024);
      sendJson(
        res,
        200,
        await memoryStore.deleteMemory({
          memoryId: String(body.memoryId || "")
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/memories/sync") {
      sendJson(res, 200, await memoryStore.syncWithPeers());
      return;
    }

    if (req.method === "GET" && url.pathname === "/ssh-mesh/status") {
      sendJson(res, 200, {
        ...sshMeshStore.status(),
        nodes: sshMeshStore.listNodes(true)
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/ssh-mesh/revoke") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await sshMeshStore.revokeNode(String(body.deviceId || "")));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ssh-mesh/sync") {
      sendJson(res, 200, await sshMeshStore.syncWithPeers());
      return;
    }

    if (req.method === "GET" && url.pathname === "/cluster-secrets") {
      sendJson(res, 200, {
        status: clusterSecretsStore.status(),
        secrets: await clusterSecretsStore.list()
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/cluster-secrets/set") {
      const body = await readJsonBody(req, 64 * 1024);
      sendJson(
        res,
        200,
        await clusterSecretsStore.set(String(body.key || ""), String(body.value || ""))
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/cluster-secrets/delete") {
      const body = await readJsonBody(req, 16 * 1024);
      sendJson(res, 200, await clusterSecretsStore.delete(String(body.key || "")));
      return;
    }

    if (req.method === "POST" && url.pathname === "/cluster-secrets/import-from-dotenv") {
      const body = await readJsonBody(req, 32 * 1024);
      const keys = Array.isArray(body.keys) ? body.keys.map(String) : undefined;
      sendJson(res, 200, await clusterSecretsStore.importFromDotEnv(keys));
      return;
    }

    if (req.method === "POST" && url.pathname === "/cluster-secrets/sync") {
      sendJson(res, 200, await clusterSecretsStore.syncWithPeers());
      return;
    }

    if (req.method === "GET" && url.pathname === "/upstream-mcps") {
      sendJson(res, 200, {
        status: upstreamMcpStore.status(),
        clusterSecrets: clusterSecretsStore.status(),
        mcps: await upstreamMcpStore.list()
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/upstream-mcps/save") {
      const body = await readJsonBody(req, 128 * 1024);
      sendJson(
        res,
        200,
        await upstreamMcpStore.save({
          id: String(body.id || ""),
          name: typeof body.name === "string" ? body.name : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          transport: body.transport === "http" ? "http" : body.transport === "stdio" ? "stdio" : ("" as any),
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          command: typeof body.command === "string" ? body.command : undefined,
          args: Array.isArray(body.args) ? body.args.map(String) : undefined,
          url: typeof body.url === "string" ? body.url : undefined,
          headers:
            body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
              ? (body.headers as Record<string, string>)
              : undefined,
          env:
            body.env && typeof body.env === "object" && !Array.isArray(body.env)
              ? (body.env as Record<string, string>)
              : undefined,
          idleTimeoutMs: typeof body.idleTimeoutMs === "number" ? body.idleTimeoutMs : undefined,
          allowedTools: Array.isArray(body.allowedTools) ? body.allowedTools.map(String) : undefined,
          disabledTools: Array.isArray(body.disabledTools) ? body.disabledTools.map(String) : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/upstream-mcps/toggle") {
      const body = await readJsonBody(req, 32 * 1024);
      sendJson(res, 200, await upstreamMcpStore.setEnabled(String(body.id || ""), body.enabled !== false));
      return;
    }

    if (req.method === "POST" && url.pathname === "/upstream-mcps/delete") {
      const body = await readJsonBody(req, 32 * 1024);
      sendJson(res, 200, await upstreamMcpStore.delete(String(body.id || "")));
      return;
    }

    if (
      req.method === "POST" &&
      (url.pathname === "/upstream-mcps/tools" ||
        url.pathname === "/upstream-mcps/describe" ||
        url.pathname === "/upstream-mcps/call" ||
        url.pathname === "/upstream-mcps/stop")
    ) {
      const body = await readJsonBody(
        req,
        url.pathname === "/upstream-mcps/call" ? 80 * 1024 * 1024 : 512 * 1024
      );
      const mcpId = String(body.mcpId || body.id || "").trim();
      const record = await upstreamMcpStore.get(mcpId);
      if (!record) {
        sendJson(res, 404, { error: `Upstream MCP not found: ${mcpId}` });
        return;
      }
      if (url.pathname === "/upstream-mcps/stop") {
        if (record.transport !== "stdio") {
          sendJson(res, 200, { ok: true, mcpId, note: "HTTP upstream MCPs are stateless; nothing to stop." });
          return;
        }
        const targetDeviceId =
          typeof body.deviceId === "string" && body.deviceId.trim()
            ? body.deviceId.trim()
            : hub.listDevices().find(d => d.online && !d.isSupportGuest)?.deviceId;
        if (!targetDeviceId) {
          sendJson(res, 400, { error: "No online device available to stop stdio MCP." });
          return;
        }
        const stopped = await hub.request(targetDeviceId, "upstream_mcp.close", { id: record.id }, 15_000);
        sendJson(res, 200, stopped);
        return;
      }
      if (!record.enabled) {
        sendJson(res, 400, { error: `Upstream MCP "${record.id}" is disabled. Enable it first.` });
        return;
      }
      const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : 60_000;
      if (record.transport === "http") {
        const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
        if (url.pathname === "/upstream-mcps/tools") {
          const tools = await callHttpUpstreamMcp(record, "list_tools", { timeoutMs, fallbackEnv });
          sendJson(res, 200, { mcpId: record.id, transport: "http", tools });
          return;
        }
        if (url.pathname === "/upstream-mcps/describe") {
          const tool = await callHttpUpstreamMcp(record, "describe_tool", {
            toolName: String(body.toolName || ""),
            timeoutMs,
            fallbackEnv
          });
          sendJson(res, 200, { mcpId: record.id, found: Boolean(tool), tool });
          return;
        }
        const httpToolName = String(body.toolName || "");
        if (!isUpstreamToolAllowed(record, httpToolName)) {
          sendJson(res, 403, {
            error: `Tool "${httpToolName}" is blocked by upstream MCP "${record.id}" tool filter policy.`
          });
          return;
        }
        const baseArgs =
          body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
        const fileBase64Fields = Array.isArray(body.fileBase64Fields)
          ? (body.fileBase64Fields as UpstreamFileBase64Field[])
          : undefined;
        const resolvedArgs = await resolveUpstreamFileBase64Fields({
          baseArgs,
          fields: fileBase64Fields,
          defaultDeviceId:
            typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : undefined,
          readRemoteChunk: async (devId, filePath, offset, length) =>
            (await hub.request(
              devId,
              "fs.read_chunk",
              { path: filePath, offset, length },
              60_000
            )) as RemoteFileChunkResponse
        });
        const result = await callHttpUpstreamMcp(record, "call_tool", {
          toolName: String(body.toolName || ""),
          arguments: resolvedArgs,
          timeoutMs,
          fallbackEnv
        });
        sendJson(res, 200, result);
        return;
      }

      // stdio transport runs lazily on target device
      const targetDeviceId =
        typeof body.deviceId === "string" && body.deviceId.trim()
          ? body.deviceId.trim()
          : hub.listDevices().find(d => d.online && !d.isSupportGuest)?.deviceId;
      if (!targetDeviceId) {
        sendJson(res, 400, { error: "No online device available to run stdio upstream MCP." });
        return;
      }
      const specPayload = {
        id: record.id,
        command: record.command,
        args: record.args,
        env: record.env,
        idleTimeoutMs: record.idleTimeoutMs,
        timeoutMs
      };
      const agentTimeout = Math.min(200_000, Math.max(15_000, timeoutMs + 10_000));
      if (url.pathname === "/upstream-mcps/tools") {
        const resTools = (await hub.request(targetDeviceId, "upstream_mcp.list_tools", specPayload, agentTimeout)) as any;
        const rawTools = Array.isArray(resTools?.tools) ? resTools.tools : [];
        const filteredTools = rawTools.filter(
          (t: any) => typeof t?.name === "string" && isUpstreamToolAllowed(record, t.name)
        );
        sendJson(res, 200, { mcpId: record.id, transport: "stdio", deviceId: targetDeviceId, tools: filteredTools });
        return;
      }
      if (url.pathname === "/upstream-mcps/describe") {
        const requestedToolName = String(body.toolName || "");
        if (!isUpstreamToolAllowed(record, requestedToolName)) {
          sendJson(res, 200, { mcpId: record.id, deviceId: targetDeviceId, found: false, tool: null });
          return;
        }
        const resDesc = await hub.request(
          targetDeviceId,
          "upstream_mcp.describe_tool",
          { ...specPayload, toolName: requestedToolName },
          agentTimeout
        );
        sendJson(res, 200, { mcpId: record.id, deviceId: targetDeviceId, ...(resDesc as object) });
        return;
      }
      const stdioToolName = String(body.toolName || "");
      if (!isUpstreamToolAllowed(record, stdioToolName)) {
        sendJson(res, 403, {
          error: `Tool "${stdioToolName}" is blocked by upstream MCP "${record.id}" tool filter policy.`
        });
        return;
      }
      const stdioBaseArgs =
        body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
          ? (body.arguments as Record<string, unknown>)
          : {};
      const stdioFileBase64Fields = Array.isArray(body.fileBase64Fields)
        ? (body.fileBase64Fields as UpstreamFileBase64Field[])
        : undefined;
      const stdioResolvedArgs = await resolveUpstreamFileBase64Fields({
        baseArgs: stdioBaseArgs,
        fields: stdioFileBase64Fields,
        defaultDeviceId:
          typeof body.deviceId === "string" && body.deviceId.trim()
            ? body.deviceId.trim()
            : targetDeviceId,
        readRemoteChunk: async (devId, filePath, offset, length) =>
          (await hub.request(
            devId,
            "fs.read_chunk",
            { path: filePath, offset, length },
            60_000
          )) as RemoteFileChunkResponse
      });
      const resCall = await hub.request(
        targetDeviceId,
        "upstream_mcp.call_tool",
        {
          ...specPayload,
          toolName: String(body.toolName || ""),
          arguments: stdioResolvedArgs
        },
        agentTimeout
      );
      sendJson(res, 200, resCall);
      return;
    }

    if (req.method === "GET" && url.pathname === "/relays") {
      sendJson(res, 200, {
        status: relayStore.status(),
        relays: await relayStore.list()
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/relays/save") {
      const body = await readJsonBody(req, 128 * 1024);
      sendJson(
        res,
        200,
        await relayStore.save({
          id: String(body.id || ""),
          name: typeof body.name === "string" ? body.name : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          provider: body.provider === "telegram" ? "telegram" : body.provider === "webhook" ? "webhook" : ("" as any),
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          events: Array.isArray(body.events) ? (body.events.map(String) as RelayEventType[]) : undefined,
          config:
            body.config && typeof body.config === "object" && !Array.isArray(body.config)
              ? (body.config as Record<string, string>)
              : undefined,
          headers:
            body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
              ? (body.headers as Record<string, string>)
              : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/relays/toggle") {
      const body = await readJsonBody(req, 32 * 1024);
      sendJson(res, 200, await relayStore.setEnabled(String(body.id || ""), body.enabled !== false));
      return;
    }

    if (req.method === "POST" && url.pathname === "/relays/delete") {
      const body = await readJsonBody(req, 32 * 1024);
      sendJson(res, 200, await relayStore.delete(String(body.id || "")));
      return;
    }

    if (req.method === "POST" && url.pathname === "/relays/test") {
      const body = await readJsonBody(req, 32 * 1024);
      const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
      sendJson(
        res,
        200,
        await relayStore.testRelay(
          String(body.id || ""),
          fallbackEnv,
          typeof body.accountEmail === "string" ? body.accountEmail : undefined
        )
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/relays/send") {
      const body = await readJsonBody(req, 128 * 1024);
      const fallbackEnv = await clusterSecretsStore.getDecryptedMap();
      const levelRaw = typeof body.level === "string" ? body.level : undefined;
      const level: RelayMessageLevel | undefined =
        levelRaw === "info" || levelRaw === "success" || levelRaw === "warn" || levelRaw === "error"
          ? levelRaw
          : undefined;
      sendJson(
        res,
        200,
        await relayStore.sendMessage(
          {
            relayId: typeof body.relayId === "string" ? body.relayId : undefined,
            event: typeof body.event === "string" ? (body.event as RelayEventType) : "manual",
            title: typeof body.title === "string" ? body.title : undefined,
            summary: typeof body.summary === "string" ? body.summary : undefined,
            text: typeof body.text === "string" ? body.text : undefined,
            level,
            sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
            accountEmail: typeof body.accountEmail === "string" ? body.accountEmail : undefined,
            chatPlatform: typeof body.chatPlatform === "string" ? body.chatPlatform : undefined,
            chatTitle: typeof body.chatTitle === "string" ? body.chatTitle : undefined,
            conversationUrl: typeof body.conversationUrl === "string" ? body.conversationUrl : undefined,
            devices: Array.isArray(body.devices) ? body.devices.map(String) : undefined,
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined
          },
          fallbackEnv
        )
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/cluster/health") {
      const devices = hub.listDevices().filter(d => !d.isSupportGuest);
      const onlineDevices = devices.filter(d => d.online);
      const profileSt = profileStore.status();
      const sessionsSt = sessionStore.status();
      const memoriesSt = memoryStore.status();
      const sshMeshSt = sshMeshStore.status();
      const sshTargetsSt = sshTargetStore.status();
      const upstreamMcpsSt = upstreamMcpStore.status();
      const relaysSt = relayStore.status();
      const secretsSt = clusterSecretsStore.status();
      const runtimeSt = runtimeManager.status();
      const alerts: string[] = [];

      if (!localTunnelReady) alerts.push("Cloudflare tunnel is not ready");
      if (!runtimeSt.active?.alive) alerts.push("Active gateway runtime is not alive");
      if (profileSt.lastSyncError) alerts.push(`Profile sync error: ${profileSt.lastSyncError}`);
      if (sessionsSt.lastSyncError) alerts.push(`Session sync error: ${sessionsSt.lastSyncError}`);
      if (memoriesSt.lastSyncError) alerts.push(`Memory sync error: ${memoriesSt.lastSyncError}`);
      if (sshMeshSt.lastSyncError) alerts.push(`SSH Mesh sync error: ${sshMeshSt.lastSyncError}`);
      if (sshTargetsSt.lastSyncError) alerts.push(`SSH Targets sync error: ${sshTargetsSt.lastSyncError}`);
      if (upstreamMcpsSt.lastSyncError) alerts.push(`Upstream MCP sync error: ${upstreamMcpsSt.lastSyncError}`);
      if (relaysSt.lastSyncError) alerts.push(`Relay sync error: ${relaysSt.lastSyncError}`);
      if (secretsSt.lastSyncError) alerts.push(`Secrets sync error: ${secretsSt.lastSyncError}`);

      const onlineVersions = Array.from(
        new Set(onlineDevices.map(d => d.version).filter(Boolean))
      );
      if (onlineVersions.length > 1) {
        const msg = `Version mismatch across online nodes: ${onlineVersions.join(", ")}`;
        alerts.push(msg);
        void clusterEventBus.emitAlert({
          key: `version-mismatch:${onlineVersions.slice().sort().join(",")}`,
          title: "Cluster Version Mismatch",
          summary: msg,
          level: "warn",
          devices: onlineDevices.map(d => d.displayName),
          dashboardUrl: `${publicBase}/dashboard`
        });
      }
      const offlineDevices = devices.filter(d => !d.online);
      if (offlineDevices.length > 0) {
        alerts.push(`Offline node(s): ${offlineDevices.map(d => d.displayName).join(", ")}`);
      }

      const ok = alerts.length === 0;
      const summaryLine = ok
        ? `Cluster: ${onlineDevices.length}/${devices.length} online | ${profileSt.skillCount} skills, ${sessionsSt.totalSessions} sess, ${memoriesSt.totalMemories} mem | OK`
        : `Cluster: ${onlineDevices.length}/${devices.length} online | ${alerts.length} alert(s)`;

      const detailLines = [
        `Node: ${nodeName} (Cluster: ${clusterId})`,
        `Tunnel: ${localTunnelReady ? "Ready" : "Not Ready"} | Runtime: ${runtimeSt.active?.alive ? "Alive" : "Down"}`,
        "",
        `Devices (${onlineDevices.length}/${devices.length} online):`,
        ...devices.map(
          d => `  - ${d.displayName} (${d.platform}/${d.arch}) v${d.version || "?"} [${d.online ? "ONLINE" : "OFFLINE"}]`
        ),
        "",
        "Cluster Stores:",
        `  - Profile: ${profileSt.skillCount} skills (${profileSt.lastSyncError ? "ERR: " + profileSt.lastSyncError : "OK"})`,
        `  - Sessions: ${sessionsSt.activeSessions} active / ${sessionsSt.totalSessions} total (${sessionsSt.lastSyncError ? "ERR: " + sessionsSt.lastSyncError : "OK"})`,
        `  - Memories: ${memoriesSt.totalMemories} items (${memoriesSt.lastSyncError ? "ERR: " + memoriesSt.lastSyncError : "OK"})`,
        `  - SSH Mesh: ${sshMeshSt.activeNodes} active nodes (${sshMeshSt.lastSyncError ? "ERR: " + sshMeshSt.lastSyncError : "OK"})`,
        `  - SSH Targets: ${sshTargetsSt.onlineTargets}/${sshTargetsSt.totalTargets} online (${sshTargetsSt.lastSyncError ? "ERR: " + sshTargetsSt.lastSyncError : "OK"})`,
        `  - Upstream MCPs: ${upstreamMcpsSt.enabledMcps}/${upstreamMcpsSt.totalMcps} enabled (${upstreamMcpsSt.lastSyncError ? "ERR: " + upstreamMcpsSt.lastSyncError : "OK"})`,
        `  - Relays: ${relaysSt.enabledRelays}/${relaysSt.totalRelays} enabled (${relaysSt.lastSyncError ? "ERR: " + relaysSt.lastSyncError : "OK"})`,
        `  - Secrets: ${secretsSt.totalSecrets} keys (${secretsSt.lastSyncError ? "ERR: " + secretsSt.lastSyncError : "OK"})`
      ];
      if (alerts.length > 0) {
        detailLines.push("", "Alerts:", ...alerts.map(a => `  ! ${a}`));
      }

      sendJson(res, 200, {
        ok,
        nodeName,
        clusterId,
        onlineDevices: onlineDevices.length,
        totalDevices: devices.length,
        tunnelReady: localTunnelReady,
        alerts,
        summaryLine,
        detailText: detailLines.join("\n")
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/runtime") {
      const cluster = clusterMonitor.current();
      sendJson(res, 200, {
        supervisorPid: process.pid,
        peer: peerListener.status(),
        cluster,
        meshExpectedNodes: 1 + cluster.expectedPeers,
        meshOnlinePeers: cluster.onlinePeers,
        profile: profileStore.status(),
        sessions: sessionStore.status(),
        memories: memoryStore.status(),
        sshMesh: sshMeshStore.status(),
        sshTargets: sshTargetStore.status(),
        upstreamMcps: upstreamMcpStore.status(),
        relays: relayStore.status(),
        secrets: clusterSecretsStore.status(),
        recentAlerts: clusterEventBus.recentAlerts(10),
        tunnelReady: localTunnelReady,
        ...runtimeManager.status()
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, mapControlErrorStatus(error), { error: message });
  }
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

function createPeerServer(): http.Server {
  const peerServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if (req.method === "GET" && url.pathname === "/health") {
        const nonce = (url.searchParams.get("nonce") || "").trim();
        const body = JSON.stringify({
          ok: true,
          service: "nomsod-peer",
          version,
          clusterId,
          gatewayNode: nodeName,
          connectedDevices: hub.listDevices().filter(d => !d.isSupportGuest).length,
          hubId: hub.id,
          deviceIds: deviceIds(),
          tunnelReady: localTunnelReady
        });
        const headers: Record<string, string> = {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        };
        const responderHostPort = normalizeSocketHostPort(
          req.socket?.localAddress,
          req.socket?.localPort
        );
        if (HEALTH_NONCE_RE.test(nonce) && clusterKey && responderHostPort) {
          headers["x-nomsod-peer-proof"] = signPeerHealthProof(
            clusterId,
            clusterKey,
            nonce,
            responderHostPort,
            body
          );
        }
        res.writeHead(200, headers);
        res.end(body);
        return;
      }

      if (await serveDistribution(req, res, url, root)) return;

      if (await tempMedia.serveHttp(req, res, url)) return;

      if (await profileStore.servePeerHttp(req, res, url)) return;

      if (await sessionStore.servePeerHttp(req, res, url)) return;

      if (await memoryStore.servePeerHttp(req, res, url)) return;

      if (await sshMeshStore.servePeerHttp(req, res, url)) return;

      if (await sshTargetStore.servePeerHttp(req, res, url)) return;

      if (await upstreamMcpStore.servePeerHttp(req, res, url)) return;

      if (await relayStore.servePeerHttp(req, res, url)) return;

      if (await clusterSecretsStore.servePeerHttp(req, res, url)) return;

      if (await enrollment.servePeerHttp(req, res, url)) return;

      if (
        url.pathname.startsWith("/internal/support/") ||
        url.pathname === "/internal/devices/inventory" ||
        url.pathname === "/internal/sync/digest"
      ) {
        if (!clusterKey) {
          sendJson(res, 503, { error: "cluster_key_unavailable" });
          return;
        }
        const requestTarget = url.pathname + url.search;
        const auth = verifyPeerAuthRequest(req, requestTarget, clusterId, clusterKey);
        if (!auth.ok) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const sendSignedPeer = (status: number, value: unknown): void => {
          const bodyStr = JSON.stringify(value);
          const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, status, bodyStr);
          res.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-nomsod-peer-sig": sig
          });
          res.end(bodyStr);
        };

        if (req.method === "GET" && url.pathname === "/internal/support/sessions") {
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            records: supportSessions.exportRecords()
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/sync") {
          const body = await readJsonBody(req, 4 * 1024 * 1024);
          const merged = await supportSessions.mergePeerRecords(body.records);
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
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            applied: merged.applied,
            records: supportSessions.exportRecords()
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/redeem") {
          const body = await readJsonBody(req, 32 * 1024);
          const rawToken = typeof body.redeemToken === "string" ? body.redeemToken : "";
          if (!rawToken) {
            sendSignedPeer(400, { ok: false, error: "missing_redeem_token" });
            return;
          }
          const candidate = supportSessions.findByRedeemToken(rawToken);
          if (!candidate) {
            sendSignedPeer(404, { ok: false, error: "session_not_found" });
            return;
          }
          if (candidate.originNode !== nodeName) {
            sendSignedPeer(404, { ok: false, error: "wrong_origin_node" });
            return;
          }
          const redeemed = await supportSessions.redeemSession(rawToken);
          if (!redeemed.ok) {
            sendSignedPeer(401, redeemed);
            return;
          }
          void syncSupportSessionsWithPeers();
          sendSignedPeer(200, redeemed);
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/support/devices") {
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            devices: hub.listDevices().filter(d => d.isSupportGuest)
          });
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/sync/digest") {
          const profileSt = profileStore.status();
          const sessionsSt = sessionStore.status();
          const memoriesSt = memoryStore.status();
          const sshMeshSt = sshMeshStore.status();
          const sshTargetsSt = sshTargetStore.status();
          const upstreamMcpsSt = upstreamMcpStore.status();
          const relaysSt = relayStore.status();
          const secretsSt = clusterSecretsStore.status();
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            clusterId,
            version,
            generatedAtMs: Date.now(),
            stores: {
              profile: {
                count: profileSt.skillCount,
                lastSyncAt: profileSt.lastSyncAt,
                lastSyncError: profileSt.lastSyncError
              },
              sessions: {
                count: sessionsSt.totalSessions,
                active: sessionsSt.activeSessions,
                lastSyncAt: sessionsSt.lastSyncAt,
                lastSyncError: sessionsSt.lastSyncError
              },
              memories: {
                count: memoriesSt.totalMemories,
                lastSyncAt: memoriesSt.lastSyncAt,
                lastSyncError: memoriesSt.lastSyncError
              },
              sshMesh: {
                count: sshMeshSt.activeNodes,
                revoked: sshMeshSt.revokedNodes,
                lastSyncAt: sshMeshSt.lastSyncAt,
                lastSyncError: sshMeshSt.lastSyncError
              },
              sshTargets: {
                count: sshTargetsSt.totalTargets,
                online: sshTargetsSt.onlineTargets,
                lastSyncAt: sshTargetsSt.lastSyncAt,
                lastSyncError: sshTargetsSt.lastSyncError
              },
              upstreamMcps: {
                count: upstreamMcpsSt.totalMcps,
                enabled: upstreamMcpsSt.enabledMcps,
                lastSyncAt: upstreamMcpsSt.lastSyncAt,
                lastSyncError: upstreamMcpsSt.lastSyncError
              },
              relays: {
                count: relaysSt.totalRelays,
                enabled: relaysSt.enabledRelays,
                lastSyncAt: relaysSt.lastSyncAt,
                lastSyncError: relaysSt.lastSyncError
              },
              secrets: {
                count: secretsSt.totalSecrets,
                lastSyncAt: secretsSt.lastSyncAt,
                lastSyncError: secretsSt.lastSyncError
              }
            }
          });
          return;
        }

        if (req.method === "GET" && url.pathname === "/internal/devices/inventory") {
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            localDeviceId: getLocalDeviceId(),
            version,
            liveDevices: hub.listDevices().filter(d => !d.isSupportGuest),
            knownDevices: registry.listRecords().map(r => ({
              deviceId: r.deviceId,
              firstPairedAt: r.firstPairedAt,
              lastSeenAt: r.lastSeenAt,
              nodeRole: r.nodeRole,
              lastDescriptor: r.lastDescriptor
            }))
          });
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/request") {
          const body = await readJsonBody(req, 20 * 1024 * 1024);
          const targetDeviceId = String(body.deviceId || "");
          const method = String(body.method || "");
          const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : undefined;
          if (!targetDeviceId || !hub.hasDevice(targetDeviceId) || !hub.isSupportGuestDevice(targetDeviceId)) {
            sendSignedPeer(404, { ok: false, error: "device_not_local" });
            return;
          }
          try {
            const result = await hub.request(targetDeviceId, method, body.params, timeoutMs);
            sendSignedPeer(200, { ok: true, result });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            sendSignedPeer(500, { ok: false, error: message });
          }
          return;
        }

        if (req.method === "POST" && url.pathname === "/internal/support/end") {
          const body = await readJsonBody(req, 32 * 1024);
          const target = String(body.sessionIdOrDeviceId || "");
          const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
          const revoked = target ? await supportSessions.revokeSession(target) : null;
          const targetDeviceId = revoked?.deviceId ?? (target.startsWith("support_") ? target : undefined);
          const disconnected = targetDeviceId ? await hub.endSupportDevice(targetDeviceId, reason) : false;
          sendSignedPeer(200, {
            ok: true,
            nodeName,
            revoked: Boolean(revoked),
            sessionId: revoked?.sessionId,
            deviceId: targetDeviceId,
            disconnected
          });
          return;
        }

        sendSignedPeer(404, { error: "not_found" });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_peer_error" });
      } else {
        res.destroy();
      }
    }
  });

  peerServer.keepAliveTimeout = 10_000;
  peerServer.headersTimeout = 15_000;
  peerServer.requestTimeout = 330_000;

  peerServer.on("upgrade", (req, socket, head) => {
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

  return peerServer;
}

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
  if (sshKeySyncDebounceTimer) clearTimeout(sshKeySyncDebounceTimer);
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

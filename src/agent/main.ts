import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import WebSocket from "ws";
import { buildDescriptor, loadIdentity, saveIdentity } from "../shared/identity.js";
import type { AgentRequest, AgentToGateway, DeviceDescriptor, GatewayToAgent } from "../shared/protocol.js";
import { ReleaseManager } from "../shared/release-manager.js";
import { getNomsodVersion } from "../shared/version.js";
import { AgentWorkerManager } from "./worker-manager.js";
import { JobManager } from "./job-manager.js";
import {
  AGENT_PROTOCOL_VERSION,
  ConnectionLiveness,
  ReconnectScheduler,
  classifyGatewayCloseCode,
  fallbackProbeBackoffMs
} from "./connection-recovery.js";
import {
  decideFallbackProbe,
  isFallbackGatewayUrl,
  isHubCoveredByPrimary,
  resolveInitialGatewayUrls,
  shouldParkFallbackGateway
} from "./gateway-routing.js";
import { resolveClusterId } from "../shared/single-cluster.js";
import { discoverTailscalePeerAddresses } from "../shared/tailscale-cli.js";
import type { AgentSshMeshSummary, SshMeshNodeRecord } from "../shared/ssh-mesh-types.js";
import { applySshMeshPeers, collectLocalSshMeshNode, isSshMeshEnabled } from "./ssh-mesh.js";
import { consumeLockAfterLogonFlag } from "./windows-autologon.js";
import {
  createAgentResilientLookup,
  handleAgentRequest,
  loadOrCreateAgentControlKey,
  probeNomsodPeerGateway,
  readInstallRole,
  sshNodeFingerprint
} from "./agent-guardian-helpers.js";
import { startAgentHealthServer } from "./agent-health-server.js";
import { WorkersExtensionManager } from "./workers-extension-manager.js";

const miniMode = process.env.NOMSOD_MINI_MODE === "1" || process.env.NOMSOD_MINI_MODE === "true";
const root = process.cwd();
const version = getNomsodVersion(root);
const clusterId = resolveClusterId();
const gatewayPort = Number(process.env.NOMSOD_GATEWAY_PORT || 3219);
const peerPort = Number(process.env.NOMSOD_PEER_PORT || gatewayPort + 5);
const legacyGatewayUrl = process.env.NOMSOD_GATEWAY_WS || ("ws://127.0.0.1:" + gatewayPort + "/agent");
const localGatewayUrl = "ws://127.0.0.1:" + gatewayPort + "/agent";
const configuredGatewayUrls = (process.env.NOMSOD_GATEWAY_WS_LIST || legacyGatewayUrl)
  .split(/[;,\s]+/)
  .map(value => value.trim())
  .filter(Boolean);

const agentControlKey = loadOrCreateAgentControlKey(root);
const installRole = readInstallRole(root);
const gatewayUrls = new Set<string>(
  miniMode
    ? configuredGatewayUrls
    : resolveInitialGatewayUrls(localGatewayUrl, configuredGatewayUrls, installRole)
);
const pairingToken = process.env.NOMSOD_PAIRING_TOKEN || "";
const heartbeatMs = Number(process.env.NOMSOD_HEARTBEAT_MS || 15_000);
const staleMs = Number(process.env.NOMSOD_STALE_MS || 45_000);
const workerPorts: [number, number] = [
  Number(process.env.NOMSOD_AGENT_WORKER_PORT_A || (miniMode ? 3330 : 3230)),
  Number(process.env.NOMSOD_AGENT_WORKER_PORT_B || (miniMode ? 3331 : 3231))
];
const healthPort = Number(
  process.env.NOMSOD_AGENT_GUARDIAN_HEALTH_PORT || (miniMode ? 3332 : 3232)
);
const dnsServers = (process.env.NOMSOD_DNS_SERVERS || "1.1.1.1,8.8.8.8")
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);
const resilientLookup = createAgentResilientLookup(dnsServers);

const MAX_INFLIGHT_WS_REQUESTS = 32;
let inFlightWsRequests = 0;
let stopping = false;
let healthServer: http.Server | undefined;
const connectedGateways = new Set<string>();
const haltedGateways = new Map<string, { code: number; reason: string }>();
const sockets = new Set<WebSocket>();
const socketAbortControllers = new WeakMap<WebSocket, AbortController>();
const socketByGatewayUrl = new Map<string, WebSocket>();
const hubIdByGatewayUrl = new Map<string, string>();
const discoveredPeerUrls = new Set<string>();
const unreachablePeerUrls = new Set<string>();
let reconnectScheduler: ReconnectScheduler | undefined;
let fallbackProbeScheduler: ReconnectScheduler | undefined;
const parkedSockets = new WeakSet<WebSocket>();
const lastParkedHubByGatewayUrl = new Map<string, string>();
const fallbackProbeWaitMs = Number(process.env.NOMSOD_FALLBACK_PROBE_WAIT_MS || 3_000);
const livenessBySocket = new WeakMap<WebSocket, ConnectionLiveness>();
const connectingGateways = new Set<string>();
let peerDiscoveryTimer: NodeJS.Timeout | undefined;
let fallbackGatewayTimer: NodeJS.Timeout | undefined;
let sleepDetectorTimer: NodeJS.Timeout | undefined;
let sshMeshTimer: NodeJS.Timeout | undefined;
let identityWriteChain: Promise<void> = Promise.resolve();
let sshMeshApplyChain: Promise<void> = Promise.resolve();
let sshNodeRefreshInFlight: Promise<{ node: SshMeshNodeRecord; changed: boolean } | null> | null = null;
let activeDescriptor: DeviceDescriptor | null = null;
let lastLocalSshNode: SshMeshNodeRecord | null = null;
let lastLocalSshFingerprint = "";
let warnedWindowsAdminSshd = false;
const sshMeshEnabled = !miniMode && isSshMeshEnabled();
const sshMeshSummary: AgentSshMeshSummary = {
  enabled: sshMeshEnabled,
  alias: null,
  sshUser: null,
  sshPort: Number(process.env.NOMSOD_SSH_PORT || 22) || 22,
  tailscaleIp: null,
  sshdListening: false,
  needsElevatedSshdConfig: false,
  peerCount: 0,
  lastAppliedAt: null,
  lastError: null
};

async function discoverTailscaleGatewayUrls(): Promise<string[]> {
  return (await discoverTailscalePeerAddresses()).map(address => "ws://" + address + ":" + peerPort + "/agent");
}

const bundledWorkerExists = existsSync(path.join(root, "worker-bundle.mjs"));
const workerManager = new AgentWorkerManager(
  root,
  workerPorts,
  bundledWorkerExists
    ? new ReleaseManager(root, {
        releasesDirName: "agent-releases",
        stateFileName: "agent-runtime-state.json",
        entryRelativePath: "worker-bundle.mjs"
      })
    : undefined,
  Number(process.env.NOMSOD_AGENT_DRAIN_TIMEOUT_MS || 300_000)
);

const jobManager = new JobManager();
const workersExtensionManager = new WorkersExtensionManager({
  root,
  discoverPeerIps: discoverTailscalePeerAddresses
});

function parseHttpCloseHeader(value: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 1_000 && parsed <= 4_999 ? parsed : undefined;
}

function parseRetryAfterMs(value: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  const seconds = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1_000, 300_000);
}

async function run(): Promise<void> {
  if (!miniMode) {
    void consumeLockAfterLogonFlag(root).then(locked => {
      if (locked) console.log("[agent-guardian] locked interactive workstation per one-shot auto-logon flag");
    });
  }
  await workerManager.initialize();
  if (!miniMode) {
    workersExtensionManager.start();
  }
  healthServer = await startAgentHealthServer({
    root,
    version,
    clusterId,
    healthPort,
    agentControlKey,
    workerManager,
    jobManager,
    sshMeshSummary,
    getConnectedGatewayCount: () => connectedGateways.size,
    getConfiguredGatewayCount: () => gatewayUrls.size
  });

  const identity = await loadIdentity();
  const descriptor = buildDescriptor(identity.deviceId, version);
  activeDescriptor = descriptor;

  console.log(
    `[agent-guardian] device=${descriptor.displayName} id=${descriptor.deviceId} platform=${descriptor.platform}`
  );
  console.log(`[agent-guardian] cluster=${clusterId}`);
  console.log(`[agent-guardian] configured gateways=${gatewayUrls.size}`);

  const saveDeviceToken = async (deviceToken: string) => {
    if (
      identity.deviceToken?.startsWith("ndt2.") &&
      !deviceToken.startsWith("ndt2.")
    ) {
      return;
    }

    identity.deviceToken = deviceToken;
    const nextWrite = identityWriteChain
      .catch(() => {})
      .then(() => saveIdentity(identity));
    identityWriteChain = nextWrite.catch(() => {});
    await nextWrite;
  };

  function closeFallbackConnections(): void {
    for (const [gatewayUrl, socket] of socketByGatewayUrl) {
      if (!isFallbackGatewayUrl(gatewayUrl)) continue;
      if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) continue;
      if (!shouldParkFallbackGateway(gatewayUrl, connectedGateways, hubIdByGatewayUrl)) continue;
      console.log(`[agent-guardian] parking fallback gateway; hub ${hubIdByGatewayUrl.get(gatewayUrl)} is covered by a primary route: ${gatewayUrl}`);
      parkedSockets.add(socket);
      try { socket.close(4007, "primary gateway available"); }
      catch { try { socket.terminate(); } catch {} }
    }
  }

  function ensureFallbackConnections(): void {
    if (stopping) return;
    for (const gatewayUrl of gatewayUrls) {
      if (isFallbackGatewayUrl(gatewayUrl) && !shouldParkFallbackGateway(gatewayUrl, connectedGateways, hubIdByGatewayUrl)) {
        connect(gatewayUrl);
      }
    }
  }

  function resetFallbackProbes(): void {
    lastParkedHubByGatewayUrl.clear();
    for (const gatewayUrl of gatewayUrls) {
      if (isFallbackGatewayUrl(gatewayUrl)) fallbackProbeScheduler?.reset(gatewayUrl);
    }
  }

  function scheduleFallbackConnections(delayMs = 1_500): void {
    if (fallbackGatewayTimer) clearTimeout(fallbackGatewayTimer);
    fallbackGatewayTimer = setTimeout(() => ensureFallbackConnections(), delayMs);
    fallbackGatewayTimer.unref();
  }

  const connect = (gatewayUrl: string) => {
    if (stopping || !gatewayUrls.has(gatewayUrl) || haltedGateways.has(gatewayUrl)
      || reconnectScheduler?.hasPending(gatewayUrl)
      || fallbackProbeScheduler?.hasPending(gatewayUrl)
      || connectingGateways.has(gatewayUrl) || connectedGateways.has(gatewayUrl)) return;
    if (!miniMode && isFallbackGatewayUrl(gatewayUrl) && shouldParkFallbackGateway(gatewayUrl, connectedGateways, hubIdByGatewayUrl)) return;
    connectingGateways.add(gatewayUrl);

    const activeToken = identity.deviceToken || (miniMode ? process.env.NOMSOD_DEVICE_TOKEN?.trim() : undefined);
    const ws = new WebSocket(gatewayUrl, {
      handshakeTimeout: 15_000,
      perMessageDeflate: false,
      lookup: resilientLookup as never,
      ...(miniMode && activeToken ? { headers: { Authorization: `Bearer ${activeToken}` } } : {})
    });
    sockets.add(ws);
    socketByGatewayUrl.set(gatewayUrl, ws);

    const liveness = new ConnectionLiveness(staleMs);
    livenessBySocket.set(ws, liveness);
    const wsAbortController = new AbortController();
    socketAbortControllers.set(ws, wsAbortController);
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let staleTimer: NodeJS.Timeout | undefined;
    let probeTimer: NodeJS.Timeout | undefined;
    let helloSent = false;
    let disconnected = false;
    const isFallback = !miniMode && isFallbackGatewayUrl(gatewayUrl);

    const send = (message: AgentToGateway) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };

    const cleanupTimers = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (staleTimer) clearInterval(staleTimer);
      if (probeTimer) clearTimeout(probeTimer);
    };

    const handleDisconnect = (code: number, reasonText: string, retryAfterMs?: number) => {
      if (disconnected) return;
      disconnected = true;
      if (!wsAbortController.signal.aborted) {
        wsAbortController.abort(new Error(`WebSocket disconnected (code=${code})`));
      }
      connectingGateways.delete(gatewayUrl);
      connectedGateways.delete(gatewayUrl);
      hubIdByGatewayUrl.delete(gatewayUrl);
      sockets.delete(ws);
      if (socketByGatewayUrl.get(gatewayUrl) === ws) socketByGatewayUrl.delete(gatewayUrl);
      cleanupTimers();
      if (stopping || !gatewayUrls.has(gatewayUrl)) return;

      const disposition = classifyGatewayCloseCode(code, reconnectScheduler?.getAttempt(gatewayUrl) ?? 0);
      if (disposition.action === "halt") {
        haltedGateways.set(gatewayUrl, { code: disposition.code, reason: disposition.reason });
        reconnectScheduler?.reset(gatewayUrl);
        fallbackProbeScheduler?.reset(gatewayUrl);
        console.error(
          `[agent-guardian] permanently halting reconnects to ${gatewayUrl} code=${disposition.code} reason=${reasonText || disposition.reason}; re-enroll or update the agent`
        );
        return;
      }

      if (!miniMode) {
        if (!isFallback) {
          resetFallbackProbes();
        }
        scheduleFallbackConnections(250);

        if (isFallback && parkedSockets.has(ws)) {
          reconnectScheduler?.reset(gatewayUrl);
          fallbackProbeScheduler?.schedule(gatewayUrl);
          return;
        }
      }

      const useClassifiedDelay = miniMode || disposition.tier === "suspended";
      const delayOverride = useClassifiedDelay
        ? retryAfterMs !== undefined
          ? Math.max(disposition.delayMs, retryAfterMs)
          : disposition.delayMs
        : retryAfterMs;
      const delay = reconnectScheduler?.schedule(gatewayUrl, delayOverride);
      if (delay !== undefined) {
        console.warn(
          `[agent-guardian] disconnected ${gatewayUrl} code=${code} reason=${reasonText || "-"}; reconnect in ${delay}ms`
        );
      }
    };

    const sendHello = () => {
      if (helloSent || ws.readyState !== WebSocket.OPEN) return;
      helloSent = true;
      if (miniMode) {
        send({
          type: "hello",
          ...(activeToken ? { token: activeToken } : {}),
          agentVersion: version,
          protocolVersion: AGENT_PROTOCOL_VERSION
        });
        return;
      }
      send({
        type: "hello",
        device: descriptor,
        deviceToken: identity.deviceToken,
        pairingToken: pairingToken || undefined,
        agentVersion: version,
        protocolVersion: AGENT_PROTOCOL_VERSION
      });
    };

    const resolveFallbackProbe = (announcedHubId: string | undefined) => {
      if (helloSent || ws.readyState !== WebSocket.OPEN) return;
      if (probeTimer) clearTimeout(probeTimer);
      probeTimer = undefined;
      const decision = decideFallbackProbe(announcedHubId, connectedGateways, hubIdByGatewayUrl);
      if (decision === "hello") {
        lastParkedHubByGatewayUrl.delete(gatewayUrl);
        if (announcedHubId) hubIdByGatewayUrl.set(gatewayUrl, announcedHubId);
        sendHello();
        return;
      }
      parkedSockets.add(ws);
      const parkKey = announcedHubId || "__unannounced__";
      if (lastParkedHubByGatewayUrl.get(gatewayUrl) !== parkKey) {
        lastParkedHubByGatewayUrl.set(gatewayUrl, parkKey);
        console.log(`[agent-guardian] fallback probe reached ${announcedHubId ? `covered hub ${announcedHubId}` : "a hub without announce while a primary route is up"}; parking: ${gatewayUrl}`);
      }
      try { ws.close(4007, "hub covered by primary route"); }
      catch { try { ws.terminate(); } catch {} }
    };

    ws.on("open", () => {
      connectedGateways.delete(gatewayUrl);
      liveness.received();

      const netSocket = (ws as unknown as { _socket?: { setKeepAlive?: (enable: boolean, delay: number) => void } })._socket;
      if (netSocket && typeof netSocket.setKeepAlive === "function") {
        try { netSocket.setKeepAlive(true, 10_000); } catch {}
      }

      if (isFallback) {
        probeTimer = setTimeout(() => resolveFallbackProbe(undefined), fallbackProbeWaitMs);
      } else {
        sendHello();
      }

      heartbeatTimer = setInterval(
        () => { if (helloSent) send({ type: "heartbeat", at: Date.now() }); },
        heartbeatMs
      );

      staleTimer = setInterval(() => {
        if (liveness.isStale()) {
          console.warn(`[agent-guardian] gateway stale ${gatewayUrl}; forcing reconnect`);
          ws.terminate();
        }
      }, Math.max(5_000, Math.floor(heartbeatMs / 2)));
    });

    ws.on("message", async raw => {
      liveness.received();

      let message: GatewayToAgent;
      try {
        message = JSON.parse(raw.toString()) as GatewayToAgent;
      } catch {
        return;
      }

      if (message.type === "heartbeat") return;

      if (message.type === "hub") {
        if (isFallback) resolveFallbackProbe(message.hubId);
        return;
      }

      if (message.type === "paired") {
        try {
          await saveDeviceToken(message.deviceToken);
          console.log(`[agent-guardian] paired via ${gatewayUrl}; persistent device token saved`);
        } catch (error) {
          console.warn(
            `[agent-guardian] failed to persist device token from ${gatewayUrl}:`,
            error instanceof Error ? error.message : String(error)
          );
        }
        return;
      }

      if (message.type === "welcome") {
        connectingGateways.delete(gatewayUrl);
        connectedGateways.add(gatewayUrl);
        reconnectScheduler?.reset(gatewayUrl);
        console.log(
          `[agent-guardian] connected to Mini gateway: ${gatewayUrl} (wireDeviceId=${message.wireDeviceId})`
        );
        if (message.outdated) {
          console.warn(
            `[agent-guardian] agent version ${version} is outdated; download the latest bundle from your Mini portal`
          );
        }
        return;
      }

      if (message.type === "ready") {
        connectingGateways.delete(gatewayUrl);
        connectedGateways.add(gatewayUrl);
        if (message.hubId) {
          hubIdByGatewayUrl.set(gatewayUrl, message.hubId);
        }
        reconnectScheduler?.reset(gatewayUrl);
        if (isFallback && message.hubId && isHubCoveredByPrimary(message.hubId, connectedGateways, hubIdByGatewayUrl)) {
          parkedSockets.add(ws);
          console.log(`[agent-guardian] fallback reached covered hub ${message.hubId} after hello; parking: ${gatewayUrl}`);
          try { ws.close(4007, "hub covered by primary route"); } catch {}
          return;
        }
        if (isFallback) fallbackProbeScheduler?.reset(gatewayUrl);
        console.log(`[agent-guardian] connected and ready: ${gatewayUrl}${message.hubId ? ` (hub=${message.hubId})` : ""}`);

        if (!isFallback) {
          closeFallbackConnections();
          scheduleFallbackConnections();
        }
        void publishLocalSshMesh(ws, true);
        return;
      }

      if (message.type === "ssh_mesh_state") {
        if (sshMeshEnabled && Array.isArray(message.nodes)) {
          queueApplySshMesh(message.nodes);
        }
        return;
      }

      if (message.type === "request") {
        const request = message as AgentRequest;
        if (wsAbortController.signal.aborted) return;
        if (inFlightWsRequests >= MAX_INFLIGHT_WS_REQUESTS) {
          send({
            type: "response",
            requestId: request.requestId,
            error: {
              message: `Agent busy: concurrent request limit (${MAX_INFLIGHT_WS_REQUESTS}) exceeded`
            }
          });
          return;
        }

        inFlightWsRequests += 1;
        try {
          const result = await handleAgentRequest(request, { workerManager, jobManager });
          if (wsAbortController.signal.aborted) return;
          send({
            type: "response",
            requestId: request.requestId,
            result
          });
        } catch (error) {
          if (wsAbortController.signal.aborted) return;
          send({
            type: "response",
            requestId: request.requestId,
            error: {
              message: error instanceof Error ? error.message : String(error)
            }
          });
        } finally {
          inFlightWsRequests = Math.max(0, inFlightWsRequests - 1);
        }
      }
    });

    ws.on("ping", data => {
      liveness.received();
      try { ws.pong(data); } catch {}
    });

    ws.on("pong", () => liveness.received());

    ws.on("unexpected-response", (_req, res) => {
      const statusCode = res.statusCode ?? 0;
      const closeCode = parseHttpCloseHeader(res.headers["x-nomsod-close-code"]);
      const retryAfterMs = parseRetryAfterMs(res.headers["retry-after"]);
      res.resume();
      try { res.destroy(); } catch {}
      const effectiveCode = closeCode ?? (statusCode === 401 || statusCode === 403 ? 4008 : 1006);
      handleDisconnect(effectiveCode, `http_${statusCode}`, retryAfterMs);
    });

    ws.on("error", error => {
      console.warn(`[agent-guardian] websocket error ${gatewayUrl}:`, error.message);
    });

    ws.on("close", (code, reason) => {
      handleDisconnect(code, reason.toString());
    });
  };

  reconnectScheduler = new ReconnectScheduler(connect);
  fallbackProbeScheduler = new ReconnectScheduler(connect, fallbackProbeBackoffMs);

  const discoverAndConnectPeers = async () => {
    let livePeerUrls: Set<string>;
    try {
      livePeerUrls = new Set(await discoverTailscaleGatewayUrls());
    } catch (error) {
      console.warn(
        "[agent-guardian] Tailscale peer discovery failed:",
        error instanceof Error ? error.message : String(error)
      );
      return;
    }

    for (const peerUrl of discoveredPeerUrls) {
      if (!livePeerUrls.has(peerUrl)) {
        discoveredPeerUrls.delete(peerUrl);
        gatewayUrls.delete(peerUrl);
        reconnectScheduler?.reset(peerUrl);
        resetFallbackProbes();
        const ws = socketByGatewayUrl.get(peerUrl);
        if (ws) {
          console.log(`[agent-guardian] peer went offline on Tailscale; closing socket: ${peerUrl}`);
          try { ws.terminate(); } catch {}
        }
      }
    }

    await Promise.all([...livePeerUrls].map(async gatewayUrl => {
      if (gatewayUrls.has(gatewayUrl)) {
        connect(gatewayUrl);
        return;
      }

      if (!(await probeNomsodPeerGateway(gatewayUrl, clusterId))) {
        if (!unreachablePeerUrls.has(gatewayUrl)) {
          unreachablePeerUrls.add(gatewayUrl);
          console.log(`[agent-guardian] Tailscale peer has no reachable Nomsod peer endpoint (will keep probing): ${gatewayUrl}`);
        }
        return;
      }
      unreachablePeerUrls.delete(gatewayUrl);

      discoveredPeerUrls.add(gatewayUrl);
      gatewayUrls.add(gatewayUrl);
      console.log("[agent-guardian] discovered Nomsod peer gateway: " + gatewayUrl);
      connect(gatewayUrl);
    }));
  };

  let lastTick = Date.now();
  const sleepCheckIntervalMs = 2_500;
  sleepDetectorTimer = setInterval(() => {
    const now = Date.now();
    const drift = now - lastTick - sleepCheckIntervalMs;
    lastTick = now;
    if (drift > 5_000) {
      console.warn(`[agent-guardian] detected event-loop pause (${drift}ms); allowing heartbeat recovery and reconnecting unavailable gateways`);
      reconnectScheduler?.clear();
      fallbackProbeScheduler?.clear();
      for (const [, ws] of socketByGatewayUrl) {
        if (ws.readyState === WebSocket.OPEN) {
          livenessBySocket.get(ws)?.resume(now);
          try { ws.ping(); } catch {}
          try { ws.send(JSON.stringify({ type: "heartbeat", at: now })); } catch {}
        } else {
          try { ws.terminate(); } catch {}
        }
      }
      for (const url of gatewayUrls) connect(url);
      if (!miniMode) {
        scheduleFallbackConnections(100);
      }
    }
  }, sleepCheckIntervalMs);
  sleepDetectorTimer.unref();

  for (const gatewayUrl of gatewayUrls) {
    if (miniMode || !isFallbackGatewayUrl(gatewayUrl)) connect(gatewayUrl);
  }

  if (!miniMode) {
    scheduleFallbackConnections();
    void discoverAndConnectPeers().catch(error => {
      console.warn("[agent-guardian] initial peer discovery error:", error instanceof Error ? error.message : String(error));
    });
    peerDiscoveryTimer = setInterval(() => {
      void discoverAndConnectPeers().catch(error => {
        console.warn("[agent-guardian] periodic peer discovery error:", error instanceof Error ? error.message : String(error));
      });
    }, 30_000);
    peerDiscoveryTimer.unref();
  }

  if (sshMeshEnabled) {
    void refreshAndBroadcastLocalSshMesh(false);
    const sshRefreshMs = Math.max(30_000, Number(process.env.NOMSOD_SSH_MESH_REFRESH_MS || 300_000));
    sshMeshTimer = setInterval(() => void refreshAndBroadcastLocalSshMesh(false), sshRefreshMs);
    sshMeshTimer.unref();
  }
}

async function refreshLocalSshNode(): Promise<{ node: SshMeshNodeRecord; changed: boolean } | null> {
  if (!sshMeshEnabled || !activeDescriptor) return null;
  if (sshNodeRefreshInFlight) return sshNodeRefreshInFlight;
  const currentDescriptor = activeDescriptor;
  sshNodeRefreshInFlight = (async () => {
    try {
      const node = await collectLocalSshMeshNode(currentDescriptor);
      const fp = sshNodeFingerprint(node);
      const changed = fp !== lastLocalSshFingerprint;
      lastLocalSshNode = node;
      lastLocalSshFingerprint = fp;
      sshMeshSummary.alias = node.alias;
      sshMeshSummary.sshUser = node.sshUser;
      sshMeshSummary.sshPort = node.sshPort;
      sshMeshSummary.tailscaleIp = node.tailscaleIp || null;
      sshMeshSummary.sshdListening = node.sshdListening;
      sshMeshSummary.windowsAdminKeysMode = node.windowsAdminKeysMode;
      sshMeshSummary.needsElevatedSshdConfig = node.windowsAdminKeysMode === "admin-file-only";
      sshMeshSummary.lastError = null;
      if (sshMeshSummary.needsElevatedSshdConfig && !warnedWindowsAdminSshd) {
        warnedWindowsAdminSshd = true;
        console.warn("[ssh-mesh] Windows sshd_config currently restricts admin users to administrators_authorized_keys; run scripts\\windows\\ensure-ssh-mesh.ps1 once from an elevated PowerShell to enable automatic ~/.ssh/authorized_keys sync.");
      }
      return { node, changed };
    } catch (error) {
      sshMeshSummary.lastError = error instanceof Error ? error.message : String(error);
      console.warn(`[ssh-mesh] failed to collect local SSH mesh identity: ${sshMeshSummary.lastError}`);
      return null;
    } finally {
      sshNodeRefreshInFlight = null;
    }
  })();
  return sshNodeRefreshInFlight;
}

async function publishLocalSshMesh(targetWs: WebSocket, forceSend: boolean): Promise<void> {
  if (!sshMeshEnabled || stopping) return;
  const current = lastLocalSshNode ? { node: lastLocalSshNode, changed: false } : await refreshLocalSshNode();
  if (!current) return;
  if (!forceSend && !current.changed) return;
  if (targetWs.readyState !== WebSocket.OPEN) return;
  try {
    targetWs.send(JSON.stringify({ type: "ssh_mesh_publish", node: current.node } satisfies AgentToGateway));
  } catch {}
}

async function refreshAndBroadcastLocalSshMesh(forceSend: boolean): Promise<void> {
  if (!sshMeshEnabled || stopping) return;
  const refreshed = await refreshLocalSshNode();
  if (!refreshed) return;
  if (!forceSend && !refreshed.changed) return;
  const payload = JSON.stringify({ type: "ssh_mesh_publish", node: refreshed.node } satisfies AgentToGateway);
  for (const ws of sockets) {
    if (ws.readyState !== WebSocket.OPEN || parkedSockets.has(ws)) continue;
    try { ws.send(payload); } catch {}
  }
}

function queueApplySshMesh(nodes: SshMeshNodeRecord[]): void {
  const localDeviceId = activeDescriptor?.deviceId;
  if (!localDeviceId) return;
  sshMeshApplyChain = sshMeshApplyChain
    .then(async () => {
      const result = await applySshMeshPeers(localDeviceId, nodes);
      sshMeshSummary.peerCount = result.peerCount;
      sshMeshSummary.lastAppliedAt = new Date().toISOString();
      sshMeshSummary.lastError = null;
      if (result.changedFiles.length > 0) {
        console.log(`[ssh-mesh] updated ${result.changedFiles.join(", ")} (${result.peerCount} peer(s): ${result.aliases.join(", ") || "none"})`);
      }
    })
    .catch(error => {
      sshMeshSummary.lastError = error instanceof Error ? error.message : String(error);
      console.warn(`[ssh-mesh] failed to apply peer config: ${sshMeshSummary.lastError}`);
    });
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  connectedGateways.clear();
  connectingGateways.clear();
  hubIdByGatewayUrl.clear();
  discoveredPeerUrls.clear();
  if (sleepDetectorTimer) clearInterval(sleepDetectorTimer);
  if (peerDiscoveryTimer) clearInterval(peerDiscoveryTimer);
  if (sshMeshTimer) clearInterval(sshMeshTimer);
  if (fallbackGatewayTimer) clearTimeout(fallbackGatewayTimer);
  reconnectScheduler?.clear();
  fallbackProbeScheduler?.clear();

  for (const ws of sockets) {
    const controller = socketAbortControllers.get(ws);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error("agent shutdown"));
    }
    try { ws.close(1001, "agent shutdown"); } catch {}
  }
  sockets.clear();
  socketByGatewayUrl.clear();

  await Promise.all([
    jobManager.cancelAll(2_500),
    workerManager.shutdown(),
    ...(miniMode ? [] : [workersExtensionManager.stop()]),
    new Promise<void>(resolve => {
      if (!healthServer) {
        resolve();
        return;
      }
      const timer = setTimeout(() => resolve(), 2_000);
      timer.unref();
      healthServer.close(() => {
        clearTimeout(timer);
        resolve();
      });
      if (typeof healthServer.closeAllConnections === "function") {
        try { healthServer.closeAllConnections(); } catch {}
      }
    })
  ]);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().finally(() => process.exit(0));
  });
}

run().catch(error => {
  console.error("[agent-guardian] fatal:", error);
  process.exitCode = 1;
});

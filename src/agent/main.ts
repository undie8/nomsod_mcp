import crypto from "node:crypto";
import dns from "node:dns";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { URL } from "node:url";
import WebSocket from "ws";
import { buildDescriptor, loadIdentity, saveIdentity } from "../shared/identity.js";
import type { AgentRequest, AgentToGateway, DeviceDescriptor, GatewayToAgent } from "../shared/protocol.js";
import { getNomsodVersion } from "../shared/version.js";
import { AgentWorkerManager } from "./worker-manager.js";
import { JobManager } from "./job-manager.js";
import { ConnectionLiveness, ReconnectScheduler, fallbackProbeBackoffMs } from "./connection-recovery.js";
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
function readInstallRole(baseDir: string): string | undefined {
  try {
    return readFileSync(path.join(baseDir, "data", "install-role.txt"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function loadOrCreateAgentControlKey(baseDir: string): string {
  const configured = (process.env.NOMSOD_CONTROL_KEY || "").trim();
  if (configured) return configured;

  const keyPath = process.env.NOMSOD_CONTROL_KEY_PATH || path.resolve(baseDir, "data", "control.key");
  try {
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, "utf8").trim();
      if (existing) return existing;
    }
  } catch {}

  const generated = "nsc_" + crypto.randomBytes(32).toString("base64url");
  mkdirSync(path.dirname(keyPath), { recursive: true });
  const tmpPath = `${keyPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, generated + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { chmodSync(tmpPath, 0o600); } catch {}
    try {
      linkSync(tmpPath, keyPath);
      return generated;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        try {
          const winner = readFileSync(keyPath, "utf8").trim();
          if (winner) return winner;
        } catch {}
        // Pre-existing 0-byte/whitespace truncated file: self-heal atomically via rename.
        renameSync(tmpPath, keyPath);
        return generated;
      }
      throw err;
    }
  } finally {
    try { unlinkSync(tmpPath); } catch {}
  }
}

function safeEqualControlKey(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorizedControlRequest(req: http.IncomingMessage, baseDir: string): boolean {
  const headerVal = req.headers["x-nomsod-control-key"];
  const provided = typeof headerVal === "string" ? headerVal.trim() : "";
  if (!provided) return false;

  const envKey = (process.env.NOMSOD_CONTROL_KEY || "").trim();
  if (envKey && safeEqualControlKey(provided, envKey)) return true;

  const keyPath = process.env.NOMSOD_CONTROL_KEY_PATH || path.resolve(baseDir, "data", "control.key");
  try {
    if (existsSync(keyPath)) {
      const fileKey = readFileSync(keyPath, "utf8").trim();
      if (fileKey && safeEqualControlKey(provided, fileKey)) return true;
    }
  } catch {}

  return safeEqualControlKey(provided, agentControlKey);
}

function extractSafeActionDetail(params: Record<string, unknown>): string {
  return typeof params.path === "string"
    ? params.path
    : typeof params.command === "string"
      ? params.command
      : typeof params.query === "string"
        ? params.query
        : typeof params.url === "string"
          ? params.url
          : typeof params.selector === "string"
            ? params.selector
            : typeof params.text === "string"
              ? "[redacted]"
              : typeof params.key === "string"
                ? params.key
                : typeof params.title === "string"
                  ? params.title
                  : "";
}

const agentControlKey = loadOrCreateAgentControlKey(root);
const installRole = readInstallRole(root);
const gatewayUrls = new Set<string>(
  resolveInitialGatewayUrls(localGatewayUrl, configuredGatewayUrls, installRole)
);
const pairingToken = process.env.NOMSOD_PAIRING_TOKEN || "";
const heartbeatMs = Number(process.env.NOMSOD_HEARTBEAT_MS || 15_000);
const staleMs = Number(process.env.NOMSOD_STALE_MS || 45_000);
const workerPorts: [number, number] = [
  Number(process.env.NOMSOD_AGENT_WORKER_PORT_A || 3230),
  Number(process.env.NOMSOD_AGENT_WORKER_PORT_B || 3231)
];
const healthPort = Number(process.env.NOMSOD_AGENT_GUARDIAN_HEALTH_PORT || 3232);
const dnsServers = (process.env.NOMSOD_DNS_SERVERS || "1.1.1.1,8.8.8.8")
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);
const fallbackResolver = new dns.promises.Resolver();
fallbackResolver.setServers(dnsServers);

let stopping = false;
let healthServer: http.Server | undefined;
const connectedGateways = new Set<string>();
const sockets = new Set<WebSocket>();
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
const sshMeshEnabled = isSshMeshEnabled();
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

function resilientLookup(
  hostname: string,
  options: any,
  callback: (...args: any[]) => void
): void {
  dns.lookup(hostname, options, async (error: NodeJS.ErrnoException | null, address: any, family: any) => {
    if (!error) {
      if (options && typeof options === "object" && options.all === true) {
        callback(null, address);
      } else {
        callback(null, address, family);
      }
      return;
    }

    if (!["ENOTFOUND", "EAI_AGAIN"].includes(error.code || "")) {
      callback(error);
      return;
    }

    try {
      const [v4, v6] = await Promise.allSettled([
        fallbackResolver.resolve4(hostname),
        fallbackResolver.resolve6(hostname)
      ]);

      const addresses: Array<{ address: string; family: 4 | 6 }> = [];
      if (v4.status === "fulfilled") {
        addresses.push(...v4.value.map(address => ({ address, family: 4 as const })));
      }
      if (v6.status === "fulfilled") {
        addresses.push(...v6.value.map(address => ({ address, family: 6 as const })));
      }

      if (addresses.length === 0) {
        callback(error);
        return;
      }

      console.warn(
        `[agent-guardian] system DNS failed for ${hostname}; using fallback DNS ${dnsServers.join(",")}`
      );

      if (options && typeof options === "object" && options.all === true) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    } catch {
      callback(error);
    }
  });
}

async function discoverTailscaleGatewayUrls(): Promise<string[]> {
  return (await discoverTailscalePeerAddresses()).map(address => "ws://" + address + ":" + peerPort + "/agent");
}
async function probeNomsodPeerGateway(gatewayUrl: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(gatewayUrl.replace(/^ws:/, "http:"));
    url.pathname = "/health";
    url.search = "";
  } catch {
    return false;
  }

  return new Promise(resolve => {
    const req = http.get(url, { timeout: 1_200 }, res => {
      const chunks: Buffer[] = [];
      let size = 0;

      res.on("data", chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size <= 16 * 1024) chunks.push(buffer);
      });

      res.on("end", () => {
        if (res.statusCode !== 200 || size > 16 * 1024) {
          resolve(false);
          return;
        }

        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(
            body?.ok === true &&
            body?.service === "nomsod-peer" &&
            (body?.clusterId === undefined || body?.clusterId === clusterId)
          );
        } catch {
          resolve(false);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}
const workerManager = new AgentWorkerManager(
  root,
  workerPorts,
  undefined,
  Number(process.env.NOMSOD_AGENT_DRAIN_TIMEOUT_MS || 300_000)
);

const jobManager = new JobManager();

async function handleRequest(request: AgentRequest): Promise<unknown> {
  if (request.method === "agent.ping") {
    return {
      pong: true,
      agentTime: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime())
    };
  }

  if (request.method === "agent.runtime_status") {
    return workerManager.status();
  }

  if (request.method === "agent.reload_runtime") {
    return workerManager.reload();
  }

  if (request.method === "agent.rollback_runtime") {
    return workerManager.rollback();
  }

  if (request.method === "job.start") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    return jobManager.start({
      command: String(params.command || ""),
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      shell: typeof params.shell === "string" ? params.shell : undefined,
      timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined
    });
  }

  if (request.method === "job.status") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    const jobId = String(params.jobId || "");
    const maxLines = typeof params.maxLines === "number" ? params.maxLines : undefined;
    const outputMode: "tail" | "head_tail" =
      params.outputMode === "head_tail" ? "head_tail" : "tail";
    const waitMs =
      typeof params.waitMs === "number" && Number.isFinite(params.waitMs) && params.waitMs > 0
        ? Math.min(Math.trunc(params.waitMs), 25_000)
        : 0;
    const record = waitMs > 0
      ? await jobManager.waitForStatus(jobId, maxLines, waitMs, outputMode)
      : jobManager.getStatus(jobId, maxLines, outputMode);
    if (!record) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return record;
  }

  if (request.method === "job.cancel") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    return jobManager.cancel(String(params.jobId || ""));
  }

  if (request.method === "job.send_input") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    return jobManager.sendInput(
      String(params.jobId || ""),
      typeof params.input === "string" ? params.input : "",
      {
        appendNewline: typeof params.appendNewline === "boolean" ? params.appendNewline : undefined,
        closeStdin: typeof params.closeStdin === "boolean" ? params.closeStdin : undefined
      }
    );
  }

  if (request.method === "job.list") {
    return { jobs: jobManager.listJobs(), lastAction: jobManager.getLastAction() };
  }

  const start = Date.now();
  const params = request.params && typeof request.params === "object"
    ? request.params as Record<string, unknown>
    : {};
  const baseTimeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? params.timeoutMs
      : request.method === "desktop.run_steps" || request.method === "cua.run_steps"
        ? 150_000
        : 120_000;
  // Route actions through the replaceable action worker with HTTP headroom (+15s,
  // or +35s for desktop.run_script which carries +30s QuickJS RPC overhead)
  // so worker actions can return structured timeout results cleanly, while keeping
  // long-running async jobs (job.start/status/cancel/send_input/list) in the Guardian.
  const headroomMs =
    request.method === "desktop.run_script" || request.method === "cua.run_script"
      ? 35_000
      : 15_000;
  const workerTimeoutMs = Math.min(330_000, Math.max(15_000, baseTimeoutMs + headroomMs));

  try {
    const result = await workerManager.execute(request.method, request.params, workerTimeoutMs);
    const detail = extractSafeActionDetail(params);
    jobManager.recordAction(request.method, detail, Date.now() - start, "completed");
    return result;
  } catch (error) {
    const detail = extractSafeActionDetail(params);
    jobManager.recordAction(request.method, detail, Date.now() - start, "failed");
    throw error;
  }
}

async function startHealthServer(): Promise<void> {
  healthServer = http.createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "bad_request" }));
      }
      return;
    }
    
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({
        ok: true,
        service: "nomsod-agent-guardian",
        version,
        clusterId,
        guardianPid: process.pid,
        gatewayConnected: connectedGateways.size > 0,
        connectedGateways: connectedGateways.size,
        configuredGateways: gatewayUrls.size,
        worker: workerManager.status().active,
        activeJobs: jobManager.listJobs().filter(j => j.status === "running").length,
        lastAction: jobManager.getLastAction(),
        sshMesh: sshMeshSummary
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/jobs") {
      if (!isAuthorizedControlRequest(req, root)) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({
        ok: true,
        jobs: jobManager.listJobs(),
        lastAction: jobManager.getLastAction()
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/jobs/cancel") {
      if (!isAuthorizedControlRequest(req, root)) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.headers.origin) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "forbidden_origin" }));
        return;
      }
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        res.writeHead(415, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "unsupported_media_type" }));
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > 64 * 1024) {
            throw new Error("Request body too large");
          }
          chunks.push(buf);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const jobId = String(parsed.jobId || "");
        const result = await jobManager.cancel(jobId);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        res.writeHead(400, {
          "content-type": "application/json; charset=utf-8"
        });
        res.end(JSON.stringify({ ok: false, error: err.message || "Invalid JSON" }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      healthServer?.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      healthServer?.off("error", onError);
      resolve();
    };

    healthServer!.once("error", onError);
    healthServer!.once("listening", onListening);
    healthServer!.listen(healthPort, "127.0.0.1");
  });

  console.log(`[agent-guardian] health=http://127.0.0.1:${healthPort}/health`);
}

async function run(): Promise<void> {
  void consumeLockAfterLogonFlag(root).then(locked => {
    if (locked) console.log("[agent-guardian] locked interactive workstation per one-shot auto-logon flag");
  });
  await workerManager.initialize();
  await startHealthServer();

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
    if (stopping || !gatewayUrls.has(gatewayUrl) || reconnectScheduler?.hasPending(gatewayUrl)
      || fallbackProbeScheduler?.hasPending(gatewayUrl)
      || connectingGateways.has(gatewayUrl) || connectedGateways.has(gatewayUrl)) return;
    if (isFallbackGatewayUrl(gatewayUrl) && shouldParkFallbackGateway(gatewayUrl, connectedGateways, hubIdByGatewayUrl)) return;
    connectingGateways.add(gatewayUrl);

    const ws = new WebSocket(gatewayUrl, {
      handshakeTimeout: 15_000,
      perMessageDeflate: false,
      lookup: resilientLookup as any
    });
    sockets.add(ws);
    socketByGatewayUrl.set(gatewayUrl, ws);

    const liveness = new ConnectionLiveness(staleMs);
    livenessBySocket.set(ws, liveness);
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let staleTimer: NodeJS.Timeout | undefined;
    let probeTimer: NodeJS.Timeout | undefined;
    let helloSent = false;
    const isFallback = isFallbackGatewayUrl(gatewayUrl);

    const send = (message: AgentToGateway) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };

    const cleanupTimers = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (staleTimer) clearInterval(staleTimer);
      if (probeTimer) clearTimeout(probeTimer);
    };

    const sendHello = () => {
      if (helloSent || ws.readyState !== WebSocket.OPEN) return;
      helloSent = true;
      send({
        type: "hello",
        device: descriptor,
        deviceToken: identity.deviceToken,
        pairingToken: pairingToken || undefined
      });
    };

    // Public route: learn which hub this socket reached before saying hello,
    // so a hub already reached through a primary route is never superseded.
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

      // Enable TCP keep-alive on the underlying socket (10s probe interval)
      const netSocket = (ws as any)._socket;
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

      if (message.type === "ready") {
        connectingGateways.delete(gatewayUrl);
        connectedGateways.add(gatewayUrl);
        if (message.hubId) {
          hubIdByGatewayUrl.set(gatewayUrl, message.hubId);
        }
        reconnectScheduler?.reset(gatewayUrl);
        if (isFallback && message.hubId && isHubCoveredByPrimary(message.hubId, connectedGateways, hubIdByGatewayUrl)) {
          // A primary reached this hub while hello was in flight.
          parkedSockets.add(ws);
          console.log(`[agent-guardian] fallback reached covered hub ${message.hubId} after hello; parking: ${gatewayUrl}`);
          try { ws.close(4007, "hub covered by primary route"); } catch {}
          return;
        }
        if (isFallback) fallbackProbeScheduler?.reset(gatewayUrl);
        console.log(`[agent-guardian] connected and ready: ${gatewayUrl}${message.hubId ? ` (hub=${message.hubId})` : ""}`);

        if (!isFallback) {
          closeFallbackConnections();
          // Still sample the public route: it may reach a hub no primary route covers.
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

        try {
          const result = await handleRequest(request);
          send({
            type: "response",
            requestId: request.requestId,
            result
          });
        } catch (error) {
          send({
            type: "response",
            requestId: request.requestId,
            error: {
              message: error instanceof Error ? error.message : String(error)
            }
          });
        }
      }
    });

    ws.on("ping", data => {
      liveness.received();
      try { ws.pong(data); } catch {}
    });

    ws.on("pong", () => liveness.received());

    ws.on("error", error => {
      console.warn(`[agent-guardian] websocket error ${gatewayUrl}:`, error.message);
    });

    ws.on("close", (code, reason) => {
      connectingGateways.delete(gatewayUrl);
      connectedGateways.delete(gatewayUrl);
      hubIdByGatewayUrl.delete(gatewayUrl);
      sockets.delete(ws);
      if (socketByGatewayUrl.get(gatewayUrl) === ws) socketByGatewayUrl.delete(gatewayUrl);
      cleanupTimers();
      if (stopping || !gatewayUrls.has(gatewayUrl)) return;

      if (!isFallback) {
        // A primary route dropped: the public route may now be the only way to that hub.
        resetFallbackProbes();
      }
      scheduleFallbackConnections(250);

      if (isFallback && parkedSockets.has(ws)) {
        reconnectScheduler?.reset(gatewayUrl);
        fallbackProbeScheduler?.schedule(gatewayUrl);
        return;
      }

      const delay = reconnectScheduler?.schedule(gatewayUrl);
      if (delay !== undefined) {
        console.warn(
          `[agent-guardian] disconnected ${gatewayUrl} code=${code} reason=${reason.toString() || "-"}; reconnect in ${delay}ms`
        );
      }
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

    // Prune discovered peers that went offline on Tailscale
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

      if (!(await probeNomsodPeerGateway(gatewayUrl))) {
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

  // Sleep/wake detection via timer drift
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
      for (const [url, ws] of socketByGatewayUrl) {
        if (ws.readyState === WebSocket.OPEN) {
          livenessBySocket.get(ws)?.resume(now);
          try { ws.ping(); } catch {}
          try { ws.send(JSON.stringify({ type: "heartbeat", at: now })); } catch {}
        } else {
          try { ws.terminate(); } catch {}
        }
      }
      for (const url of gatewayUrls) connect(url);
      scheduleFallbackConnections(100);
    }
  }, sleepCheckIntervalMs);
  sleepDetectorTimer.unref();

  // Primaries first; the public route is probed after they had a chance to report their hubs.
  for (const gatewayUrl of gatewayUrls) {
    if (!isFallbackGatewayUrl(gatewayUrl)) connect(gatewayUrl);
  }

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

  if (sshMeshEnabled) {
    void refreshAndBroadcastLocalSshMesh(false);
    const sshRefreshMs = Math.max(30_000, Number(process.env.NOMSOD_SSH_MESH_REFRESH_MS || 300_000));
    sshMeshTimer = setInterval(() => void refreshAndBroadcastLocalSshMesh(false), sshRefreshMs);
    sshMeshTimer.unref();
  }
}

function sshNodeFingerprint(node: SshMeshNodeRecord): string {
  return JSON.stringify({
    displayName: node.displayName,
    alias: node.alias,
    hostname: node.hostname,
    platform: node.platform,
    sshUser: node.sshUser,
    sshPort: node.sshPort,
    tailscaleIp: node.tailscaleIp || "",
    lanIps: node.lanIps,
    clientPublicKey: node.clientPublicKey,
    hostPublicKeys: node.hostPublicKeys,
    sshdListening: node.sshdListening,
    windowsAdminKeysMode: node.windowsAdminKeysMode || ""
  });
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
    try { ws.close(1001, "agent shutdown"); } catch {}
  }
  sockets.clear();
  socketByGatewayUrl.clear();

  await Promise.all([
    jobManager.cancelAll(),
    workerManager.shutdown(),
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
      if (typeof (healthServer as any).closeAllConnections === "function") {
        try { (healthServer as any).closeAllConnections(); } catch {}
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

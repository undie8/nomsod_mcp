import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";
import { getNomsodVersion } from "../shared/version.js";
import { executeAction, shutdownActions } from "./actions.js";
import { ConnectionLiveness } from "./connection-recovery.js";
import { JobManager } from "./job-manager.js";
import {
  createResilientLookup,
  extractSafeActionDetail,
  isAllowedSupportMethod,
  loadSavedSupportState,
  saveSupportStateAtomic
} from "./support-helpers.js";
import { psSingleQuote, runSupportAutoUpdateCheck } from "./support-updater.js";

const execFileAsync = promisify(execFile);

type SupportSessionType = "interactive" | "service_session0";
type SupportMode = "persistent" | "ephemeral";

interface SupportDeviceDescriptor {
  deviceId: string;
  displayName: string;
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  version: string;
  capabilities: string[];
  isSupportGuest: true;
  supportMode: SupportMode;
  supportSessionId?: string;
  expiresAtMs?: number | null;
  sessionType: SupportSessionType;
}

interface SupportAgentHello {
  type: "hello";
  device: SupportDeviceDescriptor;
  supportToken?: string;
  supportRedeemToken?: string;
}

interface SupportHeartbeat {
  type: "heartbeat";
  at: number;
}

interface SupportAgentResponse {
  type: "response";
  requestId: string;
  result?: unknown;
  error?: { message: string; code?: string };
}

type SupportAgentToGateway = SupportAgentHello | SupportHeartbeat | SupportAgentResponse;

interface SupportGatewayPaired {
  type: "paired";
  deviceId: string;
  deviceToken?: string;
  supportToken?: string;
  supportSessionId?: string;
  persistent?: boolean;
  expiresAtMs?: number | null;
}

interface SupportGatewayReady {
  type: "ready";
  deviceId: string;
  hubId?: string;
}

interface SupportGatewayRequest {
  type: "request";
  requestId: string;
  method: string;
  params?: unknown;
}

type SupportGatewayMessage =
  | SupportGatewayPaired
  | SupportGatewayReady
  | SupportHeartbeat
  | SupportGatewayRequest
  | { type: string; [key: string]: unknown };

// Read and immediately scrub the one-time redeem token from process.env
let redeemToken: string | undefined = (process.env.NOMSOD_SUPPORT_REDEEM_TOKEN || "").trim() || undefined;
delete process.env.NOMSOD_SUPPORT_REDEEM_TOKEN;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, "..", "..");
const version = getNomsodVersion(appRoot);
const workDir = path.resolve((process.env.NOMSOD_SUPPORT_WORK_DIR || appRoot).trim());
const stateFilePath = path.join(workDir, "state.json");
const statusFilePath = path.join(workDir, "tmp", "status.json");
const isSupervised = process.env.NOMSOD_SUPPORT_SUPERVISED === "1";
const heartbeatMs = 15_000;
const staleMs = 45_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

let wsUrl = (process.env.NOMSOD_SUPPORT_WS_URL || "wss://mcp.nomsod.net/agent").trim();
let persistent = process.env.NOMSOD_SUPPORT_PERSISTENT === "true";
let taskName = (process.env.NOMSOD_SUPPORT_TASK_NAME || "").trim() || undefined;
const sessionType: SupportSessionType =
  process.env.NOMSOD_SUPPORT_SESSION_TYPE === "service_session0"
    ? "service_session0"
    : "interactive";

let supportToken: string | undefined;
let sessionId: string | undefined;
let expiresAtMs: number | null = null;

const dnsServers = (process.env.NOMSOD_DNS_SERVERS || "1.1.1.1,8.8.8.8")
  .split(",")
  .map(v => v.trim())
  .filter(Boolean);
const resilientLookup = createResilientLookup(dnsServers);

const jobManager = new JobManager();

let activeSocket: WebSocket | null = null;
let reconnectTimer: NodeJS.Timeout | undefined;
let expiryTimer: NodeJS.Timeout | undefined;
let updateInitialTimer: NodeJS.Timeout | undefined;
let updateIntervalTimer: NodeJS.Timeout | undefined;
const updateState = { updateInProgress: false };
let activeRequests = 0;
let reconnectAttempts = 0;
let stopping = false;
let selfDestructStarted = false;

const UPDATE_INITIAL_DELAY_MS = 30_000;
const UPDATE_CHECK_INTERVAL_MS = Math.max(
  30_000,
  Number(process.env.NOMSOD_SUPPORT_UPDATE_INTERVAL_MS || 120_000) || 120_000
);

function writeSupportStatus(state: string): void {
  if (!persistent) return;
  const payload = JSON.stringify({
    state,
    version,
    sessionId: sessionId || "",
    label: os.hostname(),
    updatedAtMs: Date.now()
  });
  void fs
    .mkdir(path.dirname(statusFilePath), { recursive: true })
    .then(() => fs.writeFile(statusFilePath, payload, "utf8"))
    .catch(() => {});
}

async function checkAndApplySupportUpdate(): Promise<void> {
  await runSupportAutoUpdateCheck(
    {
      version,
      workDir,
      isSupervised,
      sessionType,
      jobManager,
      getWsUrl: () => wsUrl,
      getPersistent: () => persistent,
      getSupportToken: () => supportToken,
      getTaskName: () => taskName,
      isStopping: () => stopping,
      isSelfDestructStarted: () => selfDestructStarted,
      getActiveRequests: () => activeRequests,
      writeSupportStatus,
      shutdownGracefully
    },
    updateState
  );
}

function startSupportAutoUpdater(): void {
  if (process.platform !== "win32" || !persistent || process.env.NOMSOD_SUPPORT_AUTO_UPDATE === "0") {
    return;
  }
  updateInitialTimer = setTimeout(() => {
    void checkAndApplySupportUpdate();
  }, UPDATE_INITIAL_DELAY_MS);
  updateInitialTimer.unref?.();
  updateIntervalTimer = setInterval(() => {
    void checkAndApplySupportUpdate();
  }, UPDATE_CHECK_INTERVAL_MS);
  updateIntervalTimer.unref?.();
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function loadSavedState(): Promise<void> {
  if (!persistent) return;
  const parsed = await loadSavedSupportState(stateFilePath);
  if (!parsed) return;
  if (typeof parsed.wsUrl === "string" && parsed.wsUrl.trim()) {
    wsUrl = parsed.wsUrl.trim();
  }
  if (typeof parsed.supportToken === "string" && parsed.supportToken.trim()) {
    supportToken = parsed.supportToken.trim();
  }
  if (typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
    sessionId = parsed.sessionId.trim();
  }
  if (typeof parsed.taskName === "string" && parsed.taskName.trim()) {
    taskName = parsed.taskName.trim();
  }
  if (typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)) {
    expiresAtMs = parsed.expiresAtMs;
  } else if (parsed.expiresAtMs === null) {
    expiresAtMs = null;
  }
}

async function saveStateAtomic(): Promise<void> {
  if (!persistent || !supportToken) return;
  await saveSupportStateAtomic(workDir, stateFilePath, {
    wsUrl,
    supportToken,
    sessionId: sessionId || "support_pending",
    ...(taskName ? { taskName } : {}),
    expiresAtMs
  });
}

function scheduleExpiryTimer(): void {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
    return;
  }
  const remainingMs = expiresAtMs - Date.now();
  if (remainingMs <= 0) {
    void selfDestruct("support_session_expired");
    return;
  }
  const maxTimeoutMs = 2_147_483_647;
  const delayMs = Math.min(remainingMs, maxTimeoutMs);
  expiryTimer = setTimeout(() => {
    if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
      void selfDestruct("support_session_expired");
    } else {
      scheduleExpiryTimer();
    }
  }, delayMs);
  expiryTimer.unref();
}

async function selfDestruct(reason = "support_session_ended"): Promise<void> {
  if (selfDestructStarted) return;
  selfDestructStarted = true;
  stopping = true;

  console.log(`[support-agent] initiating self-destruct (${reason})`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  if (updateInitialTimer) {
    clearTimeout(updateInitialTimer);
    updateInitialTimer = undefined;
  }
  if (updateIntervalTimer) {
    clearInterval(updateIntervalTimer);
    updateIntervalTimer = undefined;
  }

  if (activeSocket) {
    const ws = activeSocket;
    activeSocket = null;
    try {
      ws.close(1000, "support self-destruct");
    } catch {
      try {
        ws.terminate();
      } catch {}
    }
  }

  await Promise.allSettled([
    Promise.race([
      Promise.allSettled([jobManager.cancelAll(), shutdownActions()]),
      sleep(5_000)
    ])
  ]);

  if (taskName && process.platform === "win32") {
    try {
      await execFileAsync("schtasks.exe", ["/Delete", "/TN", taskName, "/F"], {
        windowsHide: true,
        timeout: 5_000
      });
    } catch {}
  }

  if (process.platform === "win32" && workDir) {
    const resolvedDir = path.resolve(workDir);
    const psCleanup =
      `$d = '${psSingleQuote(resolvedDir)}'; ` +
      `for ($i = 0; $i -lt 15; $i++) { ` +
      `Start-Sleep -Seconds 1; ` +
      `if (-not (Test-Path -LiteralPath $d)) { break }; ` +
      `Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue ` +
      `}`;
    try {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCleanup],
        {
          cwd: process.env.SystemRoot || "C:\\Windows",
          detached: true,
          stdio: "ignore",
          windowsHide: true
        }
      );
      child.unref();
    } catch {}
  }

  process.exit(0);
}

async function handleRequest(request: SupportGatewayRequest): Promise<unknown> {
  const method = typeof request.method === "string" ? request.method : "";
  if (!isAllowedSupportMethod(method)) {
    throw new Error(`Method "${method}" is not allowed in support mode.`);
  }

  if (method === "agent.ping") {
    return {
      pong: true,
      agentTime: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime())
    };
  }

  if (method === "support.self_destruct") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    const reason = typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : "rpc_self_destruct";
    const timer = setTimeout(() => {
      void selfDestruct(reason);
    }, 150);
    timer.unref();
    return { ok: true, scheduledCleanup: true };
  }

  if (method === "job.start") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    return jobManager.start({
      command: String(params.command || ""),
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      shell: typeof params.shell === "string" ? params.shell : undefined,
      timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined
    });
  }

  if (method === "job.status") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    const jobId = String(params.jobId || "");
    const maxLines = typeof params.maxLines === "number" ? params.maxLines : undefined;
    const outputMode: "tail" | "head_tail" =
      params.outputMode === "head_tail" ? "head_tail" : "tail";
    const waitMs =
      typeof params.waitMs === "number" && Number.isFinite(params.waitMs) && params.waitMs > 0
        ? Math.min(Math.trunc(params.waitMs), 25_000)
        : 0;
    const record =
      waitMs > 0
        ? await jobManager.waitForStatus(jobId, maxLines, waitMs, outputMode)
        : jobManager.getStatus(jobId, maxLines, outputMode);
    if (!record) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return record;
  }

  if (method === "job.cancel") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    return jobManager.cancel(String(params.jobId || ""));
  }

  if (method === "job.send_input") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    return jobManager.sendInput(
      String(params.jobId || ""),
      typeof params.input === "string" ? params.input : "",
      {
        appendNewline: typeof params.appendNewline === "boolean" ? params.appendNewline : undefined,
        closeStdin: typeof params.closeStdin === "boolean" ? params.closeStdin : undefined
      }
    );
  }

  if (method === "job.list") {
    return { jobs: jobManager.listJobs(), lastAction: jobManager.getLastAction() };
  }

  const start = Date.now();
  const params =
    request.params && typeof request.params === "object"
      ? (request.params as Record<string, unknown>)
      : {};
  try {
    const result = await executeAction(method, request.params);
    jobManager.recordAction(method, extractSafeActionDetail(params), Date.now() - start, "completed");
    return result;
  } catch (error) {
    jobManager.recordAction(method, extractSafeActionDetail(params), Date.now() - start, "failed");
    throw error;
  }
}

function buildSupportDescriptor(): SupportDeviceDescriptor {
  const hostname = os.hostname();
  return {
    deviceId: sessionId || "support_pending",
    displayName: hostname,
    hostname,
    platform: process.platform,
    arch: process.arch,
    version,
    capabilities: [
      "system.info",
      "fs.list",
      "fs.read",
      "fs.read_range",
      "fs.search",
      "fs.patch",
      "fs.write",
      "shell.exec",
      "jobs.async",
      "visual.image",
      "visual.screenshot",
      "browser.cdp",
      "desktop.automation",
      "text.utf8-strict",
      "support.guest"
    ],
    isSupportGuest: true,
    supportMode: persistent ? "persistent" : "ephemeral",
    ...(sessionId ? { supportSessionId: sessionId } : {}),
    expiresAtMs,
    sessionType
  };
}

function scheduleReconnect(): void {
  if (stopping || selfDestructStarted) return;
  if (reconnectTimer) return;
  const delayMs = Math.min(MAX_RECONNECT_MS, INITIAL_RECONNECT_MS * 2 ** Math.min(reconnectAttempts, 6));
  reconnectAttempts += 1;
  console.warn(`[support-agent] reconnecting to ${wsUrl} in ${delayMs}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, delayMs);
}

function connect(): void {
  if (stopping || selfDestructStarted) return;

  const ws = new WebSocket(wsUrl, {
    handshakeTimeout: 15_000,
    perMessageDeflate: false,
    lookup: resilientLookup as unknown as import("node:net").LookupFunction
  });
  activeSocket = ws;

  const liveness = new ConnectionLiveness(staleMs);
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let staleTimer: NodeJS.Timeout | undefined;

  const send = (message: SupportAgentToGateway) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  };

  const cleanupTimers = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (staleTimer) clearInterval(staleTimer);
  };

  ws.on("open", () => {
    liveness.received();
    const netSocket = (ws as unknown as { _socket?: import("node:net").Socket })._socket;
    if (netSocket && typeof netSocket.setKeepAlive === "function") {
      try {
        netSocket.setKeepAlive(true, 10_000);
      } catch {}
    }

    const hello: SupportAgentHello = {
      type: "hello",
      device: buildSupportDescriptor(),
      ...(supportToken ? { supportToken } : redeemToken ? { supportRedeemToken: redeemToken } : {})
    };
    send(hello);

    heartbeatTimer = setInterval(() => {
      send({ type: "heartbeat", at: Date.now() });
    }, heartbeatMs);

    staleTimer = setInterval(() => {
      if (liveness.isStale()) {
        console.warn(`[support-agent] connection stale (${wsUrl}); forcing reconnect`);
        ws.terminate();
      }
    }, Math.max(5_000, Math.floor(heartbeatMs / 2)));
  });

  ws.on("message", async raw => {
    liveness.received();

    let message: SupportGatewayMessage;
    try {
      message = JSON.parse(raw.toString()) as SupportGatewayMessage;
    } catch {
      return;
    }

    if (message.type === "heartbeat" || message.type === "hub") {
      return;
    }

    if (message.type === "paired") {
      const paired = message as SupportGatewayPaired;
      const incomingToken =
        (typeof paired.supportToken === "string" && paired.supportToken.trim()) ||
        (typeof paired.deviceToken === "string" && paired.deviceToken.trim()) ||
        "";
      if (incomingToken) {
        supportToken = incomingToken;
        redeemToken = undefined;
      }
      if (typeof paired.supportSessionId === "string" && paired.supportSessionId.trim()) {
        sessionId = paired.supportSessionId.trim();
      } else if (typeof paired.deviceId === "string" && paired.deviceId.trim()) {
        sessionId = paired.deviceId.trim();
      }
      if (typeof paired.persistent === "boolean") {
        persistent = paired.persistent;
      }
      if (typeof paired.expiresAtMs === "number" && Number.isFinite(paired.expiresAtMs)) {
        expiresAtMs = paired.expiresAtMs;
        scheduleExpiryTimer();
      } else if (paired.expiresAtMs === null) {
        expiresAtMs = null;
        scheduleExpiryTimer();
      }

      if (persistent) {
        try {
          await saveStateAtomic();
        } catch (err) {
          console.warn(
            "[support-agent] failed to persist support state:",
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      return;
    }

    if (message.type === "ready") {
      const ready = message as SupportGatewayReady;
      reconnectAttempts = 0;
      if (typeof ready.deviceId === "string" && ready.deviceId.trim() && !sessionId) {
        sessionId = ready.deviceId.trim();
      }
      writeSupportStatus("Online");
      console.log(
        `[support-agent] connected and ready: ${wsUrl} (session=${sessionId || "unknown"}, mode=${persistent ? "persistent" : "ephemeral"})`
      );
      return;
    }

    if (message.type === "request") {
      const request = message as SupportGatewayRequest;
      activeRequests += 1;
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
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
      }
    }
  });

  ws.on("ping", data => {
    liveness.received();
    try {
      ws.pong(data);
    } catch {}
  });

  ws.on("pong", () => liveness.received());

  ws.on("error", error => {
    console.warn(`[support-agent] websocket error (${wsUrl}):`, error.message);
  });

  ws.on("close", (code, reason) => {
    cleanupTimers();
    if (activeSocket === ws) {
      activeSocket = null;
    }

    const reasonText = reason ? reason.toString() : "-";
    console.warn(`[support-agent] disconnected (${wsUrl}) code=${code} reason=${reasonText}`);

    if (code === 4000) {
      stopping = true;
      void Promise.allSettled([jobManager.cancelAll(), shutdownActions()]).finally(() => {
        process.exit(0);
      });
      return;
    }

    if (code === 4010) {
      void selfDestruct("support_session_revoked");
      return;
    }

    if (!stopping && !selfDestructStarted) {
      writeSupportStatus("Reconnecting...");
      scheduleReconnect();
    }
  });
}

async function shutdownGracefully(): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (expiryTimer) clearTimeout(expiryTimer);
  if (updateInitialTimer) clearTimeout(updateInitialTimer);
  if (updateIntervalTimer) clearInterval(updateIntervalTimer);
  if (activeSocket) {
    try {
      activeSocket.close(1001, "support agent shutdown");
    } catch {}
    activeSocket = null;
  }
  await Promise.allSettled([jobManager.cancelAll(), shutdownActions()]);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdownGracefully().finally(() => process.exit(0));
  });
}

async function run(): Promise<void> {
  await loadSavedState();

  if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
    await selfDestruct("support_session_expired");
    return;
  }

  scheduleExpiryTimer();
  startSupportAutoUpdater();
  connect();
}

run().catch(error => {
  console.error("[support-agent] fatal:", error);
  process.exitCode = 1;
});

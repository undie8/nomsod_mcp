import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { URL } from "node:url";
import type { WebSocket, WebSocketServer } from "ws";
import {
  MINI_WS_CLOSE_CODES,
  computeEffectiveClusterStatus
} from "../shared/mini-types.js";
import { constantTimeStringEqual } from "./mini-policy.js";
import {
  AgentHelloSchema,
  type FixedWindowRateLimiter,
  getClientIp,
  parseRequestHostname,
  rawDataByteLength,
  rawDataToString,
  writeRawUpgradeReject
} from "./server-helpers.js";
import type { MiniServerContext } from "./server-types.js";
import { sha256Hex } from "./tenant-registry-store.js";

const PRE_AUTH_WS_CAP = 64;
const MAX_HELLO_BYTES = 65_536;
const DEFAULT_HELLO_TIMEOUT_MS = 10_000;

export interface MiniWsUpgradeDeps {
  context: MiniServerContext;
  miniHostname: string;
  adminHostname: string;
  miniOrigin: string;
  helloTimeoutMs?: number;
  now: () => number;
  isClosed: () => boolean;
  wss: WebSocketServer;
  preAuthSockets: Set<WebSocket>;
  aliveSockets: WeakSet<WebSocket>;
  wsIpLimiter: FixedWindowRateLimiter;
  wsTokenLimiter: FixedWindowRateLimiter;
}

export function evaluateDeviceTokenPreCheck(
  context: MiniServerContext,
  now: () => number,
  rawToken: string
):
  | { ok: true }
  | {
      ok: false;
      httpStatus: 401 | 403;
      closeCode: number;
      retryAfterSec: number;
      reason: string;
    } {
  const device = context.registry.findDeviceByToken(rawToken);
  if (!device) {
    return {
      ok: false,
      httpStatus: 401,
      closeCode: MINI_WS_CLOSE_CODES.DEVICE_REVOKED,
      retryAfterSec: 60,
      reason: "unknown_device_token"
    };
  }
  const cluster = context.registry.findClusterById(device.clusterId);
  const owner = cluster ? context.registry.findUserById(cluster.ownerUserId) : null;
  if (!cluster || !owner) {
    return {
      ok: false,
      httpStatus: 403,
      closeCode: MINI_WS_CLOSE_CODES.CLUSTER_REVOKED,
      retryAfterSec: 300,
      reason: "cluster_revoked"
    };
  }
  const effective = computeEffectiveClusterStatus(cluster, owner, now());
  if (effective === "revoked") {
    return {
      ok: false,
      httpStatus: 403,
      closeCode: MINI_WS_CLOSE_CODES.CLUSTER_REVOKED,
      retryAfterSec: 300,
      reason: "cluster_revoked"
    };
  }
  if (device.status === "revoked") {
    return {
      ok: false,
      httpStatus: 403,
      closeCode: MINI_WS_CLOSE_CODES.DEVICE_REVOKED,
      retryAfterSec: 300,
      reason: "device_revoked"
    };
  }
  if (effective !== "active") {
    return {
      ok: false,
      httpStatus: 403,
      closeCode: MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED,
      retryAfterSec: 30,
      reason: `cluster_${effective}`
    };
  }
  return { ok: true };
}

export function handleMiniAgentUpgrade(
  deps: MiniWsUpgradeDeps,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer
): void {
  const hostname = parseRequestHostname(req.headers.host);
  if (hostname !== deps.miniHostname) {
    writeRawUpgradeReject(socket, hostname === deps.adminHostname ? 404 : 421, "Rejected");
    return;
  }
  let url: URL;
  try {
    url = new URL(req.url ?? "/", deps.miniOrigin);
  } catch {
    writeRawUpgradeReject(socket, 400, "Bad Request");
    return;
  }
  if (url.pathname !== "/agent") {
    writeRawUpgradeReject(socket, 404, "Not Found");
    return;
  }
  const nowMs = deps.now();
  if (!deps.wsIpLimiter.allow(getClientIp(req), nowMs)) {
    writeRawUpgradeReject(socket, 429, "Too Many Requests", { "Retry-After": "60" });
    return;
  }
  const authHeader = req.headers.authorization;
  const headerToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
  if (headerToken !== undefined) {
    if (!deps.wsTokenLimiter.allow(sha256Hex(headerToken), nowMs)) {
      writeRawUpgradeReject(socket, 429, "Too Many Requests", { "Retry-After": "60" });
      return;
    }
    const check = evaluateDeviceTokenPreCheck(deps.context, deps.now, headerToken);
    if (!check.ok) {
      writeRawUpgradeReject(socket, check.httpStatus, check.httpStatus === 401 ? "Unauthorized" : "Forbidden", {
        "X-Nomsod-Close-Code": String(check.closeCode),
        "Retry-After": String(check.retryAfterSec)
      });
      return;
    }
  }
  if (deps.preAuthSockets.size >= PRE_AUTH_WS_CAP) {
    writeRawUpgradeReject(socket, 503, "Service Unavailable", { "Retry-After": "10" });
    return;
  }

  deps.wss.handleUpgrade(req, socket, head, ws => {
    attachMiniPreAuthSocket(deps, ws, headerToken);
  });
}

function attachMiniPreAuthSocket(
  deps: MiniWsUpgradeDeps,
  ws: WebSocket,
  headerToken?: string
): void {
  ws.on("error", () => {
    // Prevent uncaught socket errors from crashing the server process.
  });
  deps.preAuthSockets.add(ws);
  const timeoutMs = deps.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const helloTimer = setTimeout(() => {
    deps.preAuthSockets.delete(ws);
    ws.close(MINI_WS_CLOSE_CODES.SESSION_REVOKED, "hello_timeout");
  }, timeoutMs);
  helloTimer.unref();

  ws.once("close", () => {
    clearTimeout(helloTimer);
    deps.preAuthSockets.delete(ws);
  });

  ws.once("message", raw => {
    clearTimeout(helloTimer);
    deps.preAuthSockets.delete(ws);
    if (rawDataByteLength(raw) > MAX_HELLO_BYTES) {
      ws.close(1009, "hello_too_large");
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToString(raw));
    } catch {
      ws.close(1008, "invalid_hello");
      return;
    }
    const parsed = AgentHelloSchema.safeParse(parsedJson);
    if (!parsed.success) {
      ws.close(1008, "invalid_hello");
      return;
    }
    const token = parsed.data.token ?? headerToken ?? "";
    if (!token || (headerToken && parsed.data.token && !constantTimeStringEqual(headerToken, parsed.data.token))) {
      ws.close(MINI_WS_CLOSE_CODES.DEVICE_REVOKED, "invalid_device_token");
      return;
    }
    const check = evaluateDeviceTokenPreCheck(deps.context, deps.now, token);
    if (!check.ok) {
      ws.close(check.closeCode, check.reason);
      return;
    }
    const device = deps.context.registry.findDeviceByToken(token);
    if (!device) {
      ws.close(MINI_WS_CLOSE_CODES.DEVICE_REVOKED, "unknown_device_token");
      return;
    }

    void deps.context.tenantManager
      .acquire(device.clusterId)
      .then(lease => {
        if (deps.isClosed() || ws.readyState !== 1) {
          lease.release();
          return;
        }
        const postAcquireCheck = evaluateDeviceTokenPreCheck(deps.context, deps.now, token);
        if (!postAcquireCheck.ok) {
          lease.release();
          ws.close(postAcquireCheck.closeCode, postAcquireCheck.reason);
          return;
        }
        const liveDevice = deps.context.registry.findDeviceByToken(token);
        if (
          !liveDevice ||
          liveDevice.status !== "active" ||
          liveDevice.clusterId !== device.clusterId ||
          liveDevice.innerDeviceId !== device.innerDeviceId
        ) {
          lease.release();
          ws.close(MINI_WS_CLOSE_CODES.DEVICE_REVOKED, "device_revoked");
          return;
        }
        const regResult = deps.context.hub.registerDeviceSocket({
          clusterId: device.clusterId,
          innerDeviceId: device.innerDeviceId,
          socket: ws,
          agentVersion: parsed.data.agentVersion,
          protocolVersion: parsed.data.protocolVersion,
          onRelease: () => {
            lease.release();
          }
        });
        if (!regResult.ok) {
          lease.release();
          return;
        }

        deps.aliveSockets.add(ws);
        ws.on("pong", () => {
          deps.aliveSockets.add(ws);
          deps.context.registry.touchDeviceSeen(regResult.wireDeviceId);
        });
        ws.on("message", frame => {
          deps.aliveSockets.add(ws);
          deps.context.registry.touchDeviceSeen(regResult.wireDeviceId);
          deps.context.hub.handleDeviceMessage(
            device.clusterId,
            device.innerDeviceId,
            rawDataToString(frame)
          );
        });
        ws.once("close", () => {
          deps.context.hub.unregisterDeviceSocket(regResult.wireDeviceId, ws);
        });

        deps.context.registry.touchDeviceSeen(regResult.wireDeviceId);
        ws.send(
          JSON.stringify({
            type: "welcome",
            wireDeviceId: regResult.wireDeviceId,
            clusterId: device.clusterId,
            innerDeviceId: device.innerDeviceId,
            outdated: regResult.outdated,
            serverVersion: deps.context.serverVersion,
            protocolVersion: 1
          })
        );
      })
      .catch(() => {
        if (ws.readyState === 1) {
          ws.close(1011, "tenant_load_failed");
        }
      });
  });
}

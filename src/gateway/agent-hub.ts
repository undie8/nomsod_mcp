import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentHello, AgentResponse, DeviceDescriptor, GatewayToAgent } from "../shared/protocol.js";
import type { SshMeshNodeRecord } from "../shared/ssh-mesh-types.js";
import type { SupportRedeemResult, SupportSessionRecord, SupportVerifyResult } from "../shared/support-types.js";
import type { SupportSessionStore } from "../supervisor/support-sessions.js";
import { DeviceRegistry } from "./registry.js";

export interface AgentHubSshMeshHooks {
  onPublish: (deviceId: string, node: unknown) => Promise<void>;
  getSnapshot: () => SshMeshNodeRecord[];
}

export interface AgentHubOptions {
  supportSessions?: SupportSessionStore;
  onRedeemSupportToken?: (rawToken: string) => Promise<SupportRedeemResult>;
  onVerifySupportToken?: (rawToken: string) => Promise<SupportVerifyResult>;
  onSupportSessionExpired?: (sessionId: string, deviceId: string) => void;
}

interface ConnectedDevice {
  descriptor: DeviceDescriptor;
  ws: WebSocket;
  connectedAt: number;
  lastSeen: number;
  expiryTimer?: NodeJS.Timeout;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
  deviceId: string;
  ws: WebSocket;
  cleanup?: () => void;
}

function safeTokenEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
}

const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PRE_AUTH_HELLO_BYTES = 64 * 1024;
const MAX_UNAUTHENTICATED_WS = 32;
const MAX_PENDING_PER_DEVICE = 32;
const MAX_PENDING_GLOBAL = 512;
const MAX_WS_BUFFERED_AMOUNT_BYTES = 4 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const BLOCKED_SUPPORT_GUEST_METHODS = new Set([
  "agent.reload_runtime",
  "agent.rollback_runtime",
  "agent.runtime_status",
  "windows.autologon"
]);

function sanitizeSupportDisplayName(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120);
  return cleaned || "Support Guest";
}

export class AgentHub {
  private readonly hubId = "hub_" + randomUUID();
  private readonly wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_WS_PAYLOAD_BYTES
  });
  private readonly unauthenticatedSockets = new Set<WebSocket>();
  private readonly devices = new Map<string, ConnectedDevice>();
  private readonly pending = new Map<string, PendingRequest>();
  private heartbeatTimer?: NodeJS.Timeout;
  private sshMeshHooks?: AgentHubSshMeshHooks;
  private readonly supportSessions?: SupportSessionStore;
  private readonly onRedeemSupportToken?: (rawToken: string) => Promise<SupportRedeemResult>;
  private readonly onVerifySupportToken?: (rawToken: string) => Promise<SupportVerifyResult>;
  private readonly onSupportSessionExpired?: (sessionId: string, deviceId: string) => void;

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly pairingToken: string,
    private readonly clusterId: string,
    private readonly requestTimeoutMs = 120_000,
    options?: AgentHubOptions
  ) {
    this.supportSessions = options?.supportSessions;
    this.onRedeemSupportToken = options?.onRedeemSupportToken;
    this.onVerifySupportToken = options?.onVerifySupportToken;
    this.onSupportSessionExpired = options?.onSupportSessionExpired;
    this.wss.on("error", err => {
      console.error("[agent-hub] WebSocketServer error:", err instanceof Error ? err.message : String(err));
    });
    this.wss.on("connection", ws => this.onConnection(ws));
    this.heartbeatTimer = setInterval(() => this.sweep(), 15_000);
    this.heartbeatTimer.unref();
  }

  get id(): string {
    return this.hubId;
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      this.pending.delete(requestId);
      pending.reject(new Error("AgentHub shutting down"));
    }
    for (const ws of this.unauthenticatedSockets) {
      try { ws.terminate(); } catch {}
    }
    this.unauthenticatedSockets.clear();
    for (const device of this.devices.values()) {
      if (device.expiryTimer) {
        clearTimeout(device.expiryTimer);
        device.expiryTimer = undefined;
      }
      try { device.ws.close(1001, "shutting down"); } catch {}
    }
    this.devices.clear();
    try { this.wss.close(); } catch {}
  }

  setSshMeshHooks(hooks: AgentHubSshMeshHooks): void {
    this.sshMeshHooks = hooks;
  }

  broadcastSshMeshState(nodes: SshMeshNodeRecord[]): void {
    const payload = JSON.stringify({ type: "ssh_mesh_state", nodes } satisfies GatewayToAgent);
    for (const device of this.devices.values()) {
      if (device.descriptor.isSupportGuest) continue;
      if (device.ws.readyState !== WebSocket.OPEN) continue;
      try { device.ws.send(payload); } catch {}
    }
  }

  handleUpgrade(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    if (this.unauthenticatedSockets.size >= MAX_UNAUTHENTICATED_WS) {
      try {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      } catch {}
      try { socket.destroy(); } catch {}
      return;
    }
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit("connection", ws, req));
  }

  hasDevice(deviceId: string): boolean {
    const device = this.devices.get(deviceId);
    return Boolean(device && device.ws.readyState === WebSocket.OPEN);
  }

  isSupportGuestDevice(deviceId: string): boolean {
    return Boolean(this.devices.get(deviceId)?.descriptor.isSupportGuest);
  }

  listDevices() {
    return [...this.devices.values()].map(item => ({
      ...item.descriptor,
      ...(item.descriptor.isSupportGuest
        ? {
            expiresAt:
              item.descriptor.expiresAtMs !== undefined && item.descriptor.expiresAtMs !== null
                ? new Date(item.descriptor.expiresAtMs).toISOString()
                : null
          }
        : {}),
      online: item.ws.readyState === WebSocket.OPEN,
      connectedAt: new Date(item.connectedAt).toISOString(),
      lastSeenAt: new Date(item.lastSeen).toISOString()
    }));
  }

  updateSupportDeviceLabel(deviceId: string, label: string): boolean {
    const device = this.devices.get(deviceId);
    const nextLabel = (label || "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120);
    if (!device || !device.descriptor.isSupportGuest || !nextLabel) {
      return false;
    }
    device.descriptor.displayName = nextLabel;
    return true;
  }

  async endSupportDevice(deviceId: string, reason = "support_session_revoked"): Promise<boolean> {
    const device = this.devices.get(deviceId);
    if (!device || !device.descriptor.isSupportGuest) {
      return false;
    }

    if (device.expiryTimer) {
      clearTimeout(device.expiryTimer);
      device.expiryTimer = undefined;
    }

    const targetWs = device.ws;
    if (targetWs.readyState === WebSocket.OPEN) {
      try {
        await this.request(deviceId, "support.self_destruct", { reason }, 3_000);
      } catch {
        // Best-effort self-destruct RPC before closing with 4010
      }
      try {
        targetWs.close(4010, "support_session_revoked");
      } catch {}
      const terminateTimer = setTimeout(() => {
        if (targetWs.readyState !== WebSocket.CLOSED) {
          try { targetWs.terminate(); } catch {}
        }
      }, 1_000);
      terminateTimer.unref();
    }

    if (this.devices.get(deviceId)?.ws === targetWs) {
      this.devices.delete(deviceId);
    }
    for (const [requestId, pending] of this.pending) {
      if (pending.deviceId !== deviceId || pending.ws !== targetWs) continue;
      clearTimeout(pending.timer);
      pending.cleanup?.();
      this.pending.delete(requestId);
      pending.reject(new Error(`Support guest session ended: ${deviceId}`));
    }
    return true;
  }

  private scheduleSupportExpiry(
    deviceId: string,
    sessionId: string,
    expiresAtMs: number,
    ws: WebSocket
  ): void {
    const connected = this.devices.get(deviceId);
    if (!connected || connected.ws !== ws) return;
    if (connected.expiryTimer) {
      clearTimeout(connected.expiryTimer);
      connected.expiryTimer = undefined;
    }

    const remaining = expiresAtMs - Date.now();
    if (remaining <= 0) {
      void (async () => {
        try {
          await this.supportSessions?.revokeSession(sessionId);
        } catch {}
        try {
          this.onSupportSessionExpired?.(sessionId, deviceId);
        } catch {}
        await this.endSupportDevice(deviceId, "session_expired");
      })();
      return;
    }

    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      if (this.devices.get(deviceId)?.ws !== ws) return;
      if (Date.now() < expiresAtMs) {
        this.scheduleSupportExpiry(deviceId, sessionId, expiresAtMs, ws);
        return;
      }
      void (async () => {
        try {
          await this.supportSessions?.revokeSession(sessionId);
        } catch {}
        try {
          this.onSupportSessionExpired?.(sessionId, deviceId);
        } catch {}
        await this.endSupportDevice(deviceId, "session_expired");
      })();
    }, delay);
    timer.unref();
    connected.expiryTimer = timer;
  }

  async request(
    deviceId: string,
    method: string,
    params?: unknown,
    timeoutMs = this.requestTimeoutMs,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Agent request aborted");
    }
    const device = this.devices.get(deviceId);
    if (!device || device.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Device is offline or unknown: ${deviceId}`);
    }
    if (
      device.descriptor.isSupportGuest &&
      (BLOCKED_SUPPORT_GUEST_METHODS.has(method) ||
        method.startsWith("upstream_mcp.") ||
        method.startsWith("ssh_target."))
    ) {
      throw new Error(`Method "${method}" is not permitted on support guest device: ${deviceId}`);
    }
    if (this.pending.size >= MAX_PENDING_GLOBAL) {
      throw new Error(`AgentHub global pending RPC limit (${MAX_PENDING_GLOBAL}) exceeded`);
    }
    let devicePending = 0;
    for (const entry of this.pending.values()) {
      if (entry.deviceId === deviceId) devicePending += 1;
    }
    if (devicePending >= MAX_PENDING_PER_DEVICE) {
      throw new Error(`Device pending RPC limit (${MAX_PENDING_PER_DEVICE}) exceeded for ${deviceId}`);
    }
    if (device.ws.bufferedAmount > MAX_WS_BUFFERED_AMOUNT_BYTES) {
      throw new Error(`Device WebSocket backpressure limit (${MAX_WS_BUFFERED_AMOUNT_BYTES} bytes) exceeded for ${deviceId}`);
    }

    const requestId = randomUUID();
    const message: GatewayToAgent = { type: "request", requestId, method, params };

    return new Promise((resolve, reject) => {
      const cleanup = signal
        ? () => {
            signal.removeEventListener("abort", onAbort);
          }
        : undefined;

      const onAbort = () => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        cleanup?.();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Agent request aborted"));
      };

      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        cleanup?.();
        reject(new Error(`Agent request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(requestId, { resolve, reject, timer, deviceId, ws: device.ws, cleanup });
      try {
        device.ws.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timer);
        cleanup?.();
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  private onConnection(ws: WebSocket): void {
    let authenticatedDeviceId: string | undefined;
    let authenticatedIsSupportGuest = false;
    let helloInFlight = false;
    this.unauthenticatedSockets.add(ws);
    let helloDeadline: NodeJS.Timeout | undefined = setTimeout(() => {
      this.unauthenticatedSockets.delete(ws);
      try { ws.close(4001, "hello timeout"); } catch {}
      const terminateTimer = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) {
          try { ws.terminate(); } catch {}
        }
      }, 1_000);
      terminateTimer.unref();
    }, 10_000);
    helloDeadline.unref();
    // Ephemeral per-process id; lets an agent decline a route that reaches a hub it already holds.
    try { ws.send(JSON.stringify({ type: "hub", hubId: this.hubId } satisfies GatewayToAgent)); } catch {}

    ws.on("error", err => {
      this.unauthenticatedSockets.delete(ws);
      console.warn(
        `[agent-hub] WebSocket error (${authenticatedDeviceId || "unauthenticated"}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      try { ws.terminate(); } catch {}
    });

    ws.on("message", async raw => {
      try {
      if (!authenticatedDeviceId) {
        const rawBytes = Array.isArray(raw)
          ? raw.reduce((acc, buf) => acc + buf.byteLength, 0)
          : raw instanceof ArrayBuffer
            ? raw.byteLength
            : ArrayBuffer.isView(raw)
              ? raw.byteLength
              : Buffer.byteLength(String(raw), "utf8");
        if (rawBytes > MAX_PRE_AUTH_HELLO_BYTES) {
          ws.close(1009, "hello too large");
          return;
        }
      }
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          ws.close(4002, "invalid json");
          return;
        }
        message = parsed as Record<string, unknown>;
      }
      catch { ws.close(4002, "invalid json"); return; }

      if (!authenticatedDeviceId) {
        if (helloInFlight) {
          ws.close(4003, "hello already in progress");
          return;
        }
        if (message?.type !== "hello") {
          ws.close(4003, "hello required");
          return;
        }
        helloInFlight = true;

        const hello = message as unknown as AgentHello;
        const device = hello.device;
        if (
          !device ||
          typeof device.deviceId !== "string" ||
          device.deviceId.length === 0 ||
          device.deviceId.length > 256 ||
          typeof device.displayName !== "string" ||
          device.displayName.length === 0 ||
          device.displayName.length > 256 ||
          typeof device.platform !== "string" ||
          device.platform.length === 0 ||
          device.platform.length > 64
        ) {
          ws.close(4004, "invalid device descriptor");
          return;
        }

        if (device.clusterId !== undefined && typeof device.clusterId !== "string") {
          ws.close(4004, "invalid device descriptor");
          return;
        }

        if (device.clusterId && device.clusterId !== this.clusterId) {
          ws.close(4006, "cluster mismatch");
          return;
        }

        const hasSupportRedeem =
          typeof hello.supportRedeemToken === "string" && hello.supportRedeemToken.length > 0;
        const hasSupportToken =
          typeof hello.supportToken === "string" && hello.supportToken.length > 0;

        if (hasSupportRedeem || hasSupportToken) {
          if (!this.supportSessions) {
            ws.close(4005, "unauthorized");
            return;
          }

          let supportSession: SupportSessionRecord | undefined;
          if (hasSupportRedeem) {
            if (hello.supportRedeemToken!.length > 4096) {
              ws.close(4005, "unauthorized");
              return;
            }
            const redeemRes = this.onRedeemSupportToken
              ? await this.onRedeemSupportToken(hello.supportRedeemToken!)
              : await this.supportSessions.redeemSession(hello.supportRedeemToken!);
            if (!redeemRes.ok) {
              if (ws.readyState === WebSocket.OPEN) {
                if (redeemRes.reason === "revoked" || redeemRes.reason === "expired") {
                  ws.close(4010, "support_session_revoked");
                } else {
                  ws.close(4005, "unauthorized");
                }
              }
              return;
            }
            if (ws.readyState !== WebSocket.OPEN) return;
            supportSession = redeemRes.session;
            ws.send(
              JSON.stringify({
                type: "paired",
                deviceId: supportSession.deviceId,
                supportToken: redeemRes.supportToken,
                supportSessionId: supportSession.sessionId,
                persistent: supportSession.persistent,
                expiresAtMs: supportSession.expiresAtMs
              })
            );
          } else {
            if (hello.supportToken!.length > 4096) {
              ws.close(4005, "unauthorized");
              return;
            }
            const verifyRes = this.onVerifySupportToken
              ? await this.onVerifySupportToken(hello.supportToken!)
              : this.supportSessions.verifySupportToken(hello.supportToken!);
            if (!verifyRes.ok) {
              if (ws.readyState === WebSocket.OPEN) {
                if (verifyRes.reason === "revoked" || verifyRes.reason === "expired") {
                  ws.close(4010, "support_session_revoked");
                } else {
                  ws.close(4005, "unauthorized");
                }
              }
              return;
            }
            supportSession = verifyRes.session;
          }

          if (ws.readyState !== WebSocket.OPEN || !supportSession) return;

          const effectiveDevice: DeviceDescriptor = {
            ...device,
            deviceId: supportSession.deviceId,
            displayName: supportSession.label || sanitizeSupportDisplayName(device.displayName),
            isSupportGuest: true,
            supportMode: supportSession.persistent ? "persistent" : "ephemeral",
            supportSessionId: supportSession.sessionId,
            expiresAtMs: supportSession.expiresAtMs,
            sessionType:
              device.sessionType === "interactive" || device.sessionType === "service_session0"
                ? device.sessionType
                : undefined
          };

          authenticatedDeviceId = effectiveDevice.deviceId;
          authenticatedIsSupportGuest = true;
          this.unauthenticatedSockets.delete(ws);
          if (helloDeadline) clearTimeout(helloDeadline);
          helloDeadline = undefined;

          const old = this.devices.get(effectiveDevice.deviceId);
          if (old && old.ws !== ws) {
            if (old.expiryTimer) {
              clearTimeout(old.expiryTimer);
              old.expiryTimer = undefined;
            }
            for (const [requestId, pending] of this.pending) {
              if (pending.deviceId !== effectiveDevice.deviceId || pending.ws !== old.ws) continue;
              clearTimeout(pending.timer);
              pending.cleanup?.();
              this.pending.delete(requestId);
              pending.reject(
                new Error(`Device disconnected (superseded by reconnect): ${effectiveDevice.deviceId}`)
              );
            }
            try { old.ws.close(4000, "superseded by reconnect"); } catch {}
            const oldWs = old.ws;
            const terminateTimer = setTimeout(() => {
              if (oldWs.readyState !== WebSocket.CLOSED) {
                try { oldWs.terminate(); } catch {}
              }
            }, 1_000);
            terminateTimer.unref();
          }

          this.devices.set(effectiveDevice.deviceId, {
            descriptor: effectiveDevice,
            ws,
            connectedAt: Date.now(),
            lastSeen: Date.now()
          });

          if (supportSession.expiresAtMs !== null) {
            this.scheduleSupportExpiry(
              effectiveDevice.deviceId,
              supportSession.sessionId,
              supportSession.expiresAtMs,
              ws
            );
          }

          if (ws.readyState !== WebSocket.OPEN || this.devices.get(effectiveDevice.deviceId)?.ws !== ws) {
            return;
          }
          ws.send(JSON.stringify({ type: "ready", deviceId: effectiveDevice.deviceId, hubId: this.hubId }));
          return;
        }

        let accepted = false;
        if (
          typeof hello.deviceToken === "string" &&
          hello.deviceToken.length > 0 &&
          hello.deviceToken.length <= 4096
        ) {
          accepted = await this.registry.verify(device.deviceId, hello.deviceToken);
        }

        if (
          !accepted &&
          this.pairingToken &&
          typeof hello.pairingToken === "string" &&
          hello.pairingToken.length > 0 &&
          safeTokenEqual(hello.pairingToken, this.pairingToken)
        ) {
          const token = await this.registry.pair(device);
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ type: "paired", deviceId: device.deviceId, deviceToken: token }));
          accepted = true;
        }

        if (!accepted) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(4005, "authentication failed");
          }
          return;
        }

        if (ws.readyState !== WebSocket.OPEN) return;

        authenticatedDeviceId = device.deviceId;
        this.unauthenticatedSockets.delete(ws);
        if (helloDeadline) clearTimeout(helloDeadline);
        helloDeadline = undefined;

        const old = this.devices.get(device.deviceId);
        if (old && old.ws !== ws) {
          for (const [requestId, pending] of this.pending) {
            if (pending.deviceId !== device.deviceId || pending.ws !== old.ws) continue;
            clearTimeout(pending.timer);
            pending.cleanup?.();
            this.pending.delete(requestId);
            pending.reject(new Error(`Device disconnected (superseded by reconnect): ${device.deviceId}`));
          }
          try { old.ws.close(4000, "superseded by reconnect"); } catch {}
          const oldWs = old.ws;
          const terminateTimer = setTimeout(() => {
            if (oldWs.readyState !== WebSocket.CLOSED) {
              try { oldWs.terminate(); } catch {}
            }
          }, 1_000);
          terminateTimer.unref();
        }

        this.devices.set(device.deviceId, {
          descriptor: device,
          ws,
          connectedAt: Date.now(),
          lastSeen: Date.now()
        });
        await this.registry.seen(device);
        if (ws.readyState !== WebSocket.OPEN || this.devices.get(device.deviceId)?.ws !== ws) {
          return;
        }
        ws.send(JSON.stringify({ type: "ready", deviceId: device.deviceId, hubId: this.hubId }));
        if (this.sshMeshHooks) {
          try {
            const nodes = this.sshMeshHooks.getSnapshot();
            if (
              nodes.length > 0 &&
              ws.readyState === WebSocket.OPEN &&
              this.devices.get(device.deviceId)?.ws === ws
            ) {
              ws.send(JSON.stringify({ type: "ssh_mesh_state", nodes } satisfies GatewayToAgent));
            }
          } catch {}
        }
        return;
      }

      const connected = this.devices.get(authenticatedDeviceId);
      if (connected?.ws === ws) connected.lastSeen = Date.now();

      if (authenticatedIsSupportGuest) {
        if (message?.type === "heartbeat") {
          ws.send(JSON.stringify({ type: "heartbeat", at: Date.now() }));
          return;
        }
        if (message?.type === "response") {
          const response = message as unknown as AgentResponse;
          const pending =
            typeof response.requestId === "string" ? this.pending.get(response.requestId) : undefined;
          if (!pending || pending.deviceId !== authenticatedDeviceId || pending.ws !== ws) {
            ws.close(4003, "forbidden frame");
            return;
          }
          clearTimeout(pending.timer);
          pending.cleanup?.();
          this.pending.delete(response.requestId);
          if (response.error) pending.reject(new Error(response.error.message));
          else pending.resolve(response.result);
          return;
        }
        ws.close(4003, "forbidden frame");
        return;
      }

      if (message?.type === "heartbeat") {
        ws.send(JSON.stringify({ type: "heartbeat", at: Date.now() }));
        return;
      }

      if (message?.type === "ssh_mesh_publish" && this.sshMeshHooks) {
        const candidate = message.node;
        if (
          candidate &&
          typeof candidate === "object" &&
          !Array.isArray(candidate) &&
          (candidate as Record<string, unknown>).deviceId === authenticatedDeviceId
        ) {
          try {
            await this.sshMeshHooks.onPublish(authenticatedDeviceId, candidate as Parameters<NonNullable<AgentHubSshMeshHooks["onPublish"]>>[1]);
          } catch (error) {
            console.warn(
              `[agent-hub] ignored invalid ssh_mesh_publish from ${authenticatedDeviceId}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
        return;
      }

      if (message?.type === "response") {
        const response = message as AgentResponse;
        const pending = this.pending.get(response.requestId);
        if (!pending || pending.deviceId !== authenticatedDeviceId) return;
        clearTimeout(pending.timer);
        pending.cleanup?.();
        this.pending.delete(response.requestId);
        if (response.error) pending.reject(new Error(response.error.message));
        else pending.resolve(response.result);
      }
      } catch (err) {
        console.error(
          `[agent-hub] unhandled error processing message (${authenticatedDeviceId || "unauthenticated"}):`,
          err instanceof Error ? err.message : String(err)
        );
        try { ws.close(1011, "internal error"); } catch {}
      }
    });

    ws.on("pong", () => {
      if (!authenticatedDeviceId) return;
      const connected = this.devices.get(authenticatedDeviceId);
      if (connected?.ws === ws) connected.lastSeen = Date.now();
    });

    ws.on("close", () => {
      this.unauthenticatedSockets.delete(ws);
      if (helloDeadline) clearTimeout(helloDeadline);
      if (!authenticatedDeviceId) return;

      const connected = this.devices.get(authenticatedDeviceId);
      if (connected?.ws === ws) {
        if (connected.expiryTimer) {
          clearTimeout(connected.expiryTimer);
          connected.expiryTimer = undefined;
        }
        this.devices.delete(authenticatedDeviceId);
      }

      for (const [requestId, pending] of this.pending) {
        if (pending.deviceId !== authenticatedDeviceId || pending.ws !== ws) continue;
        clearTimeout(pending.timer);
        pending.cleanup?.();
        this.pending.delete(requestId);
        pending.reject(new Error(`Device disconnected during request: ${authenticatedDeviceId}`));
      }
    });
  }

  private evictDevice(deviceId: string, device: ConnectedDevice, reason: string): void {
    if (device.expiryTimer) {
      clearTimeout(device.expiryTimer);
      device.expiryTimer = undefined;
    }
    try { device.ws.terminate(); } catch {}
    if (this.devices.get(deviceId)?.ws === device.ws) {
      this.devices.delete(deviceId);
    }
    for (const [requestId, pending] of this.pending) {
      if (pending.deviceId !== deviceId || pending.ws !== device.ws) continue;
      clearTimeout(pending.timer);
      pending.cleanup?.();
      this.pending.delete(requestId);
      pending.reject(new Error(reason));
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [deviceId, device] of this.devices) {
      if (device.ws.readyState === WebSocket.CLOSING || device.ws.readyState === WebSocket.CLOSED) {
        this.evictDevice(deviceId, device, `Device socket stuck closing: ${deviceId}`);
        continue;
      }
      if (device.ws.readyState !== WebSocket.OPEN) continue;
      if (now - device.lastSeen > 45_000) {
        this.evictDevice(deviceId, device, `Device heartbeat timed out: ${deviceId}`);
        continue;
      }
      try { device.ws.ping(); } catch {}
    }
  }
}

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentHello, AgentResponse, DeviceDescriptor, GatewayToAgent } from "../shared/protocol.js";
import type { SshMeshNodeRecord } from "../shared/ssh-mesh-types.js";
import { DeviceRegistry } from "./registry.js";

export interface AgentHubSshMeshHooks {
  onPublish: (deviceId: string, node: unknown) => Promise<void>;
  getSnapshot: () => SshMeshNodeRecord[];
}

interface ConnectedDevice {
  descriptor: DeviceDescriptor;
  ws: WebSocket;
  connectedAt: number;
  lastSeen: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
  deviceId: string;
  ws: WebSocket;
}

function safeTokenEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a).digest();
  const bh = createHash("sha256").update(b).digest();
  return timingSafeEqual(ah, bh);
}

const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PRE_AUTH_HELLO_BYTES = 64 * 1024;
const MAX_UNAUTHENTICATED_WS = 32;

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

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly pairingToken: string,
    private readonly clusterId: string,
    private readonly requestTimeoutMs = 120_000
  ) {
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
      this.pending.delete(requestId);
      pending.reject(new Error("AgentHub shutting down"));
    }
    for (const ws of this.unauthenticatedSockets) {
      try { ws.terminate(); } catch {}
    }
    this.unauthenticatedSockets.clear();
    for (const device of this.devices.values()) {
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

  listDevices() {
    return [...this.devices.values()].map(item => ({
      ...item.descriptor,
      online: item.ws.readyState === WebSocket.OPEN,
      connectedAt: new Date(item.connectedAt).toISOString(),
      lastSeenAt: new Date(item.lastSeen).toISOString()
    }));
  }

  async request(deviceId: string, method: string, params?: unknown, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    const device = this.devices.get(deviceId);
    if (!device || device.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Device is offline or unknown: ${deviceId}`);
    }

    const requestId = randomUUID();
    const message: GatewayToAgent = { type: "request", requestId, method, params };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Agent request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer, deviceId, ws: device.ws });
      try {
        device.ws.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  private onConnection(ws: WebSocket): void {
    let authenticatedDeviceId: string | undefined;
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
      let message: any;
      try { message = JSON.parse(raw.toString()); }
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

        const hello = message as AgentHello;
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

      if (message?.type === "heartbeat") {
        ws.send(JSON.stringify({ type: "heartbeat", at: Date.now() }));
        return;
      }

      if (message?.type === "ssh_mesh_publish" && this.sshMeshHooks) {
        const candidate = message.node;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && candidate.deviceId === authenticatedDeviceId) {
          try {
            await this.sshMeshHooks.onPublish(authenticatedDeviceId, candidate);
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
      if (connected?.ws === ws) this.devices.delete(authenticatedDeviceId);

      for (const [requestId, pending] of this.pending) {
        if (pending.deviceId !== authenticatedDeviceId || pending.ws !== ws) continue;
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        pending.reject(new Error(`Device disconnected during request: ${authenticatedDeviceId}`));
      }
    });
  }

  private sweep(): void {
    const now = Date.now();
    for (const [deviceId, device] of this.devices) {
      if (device.ws.readyState !== WebSocket.OPEN) continue;
      if (now - device.lastSeen > 45_000) {
        device.ws.terminate();
        this.devices.delete(deviceId);
        continue;
      }
      try { device.ws.ping(); } catch {}
    }
  }
}

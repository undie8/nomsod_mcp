import { randomUUID } from "node:crypto";
import { formatMiniDeviceId } from "../shared/device-visibility.js";
import {
  MINI_CLUSTER_ID_HEX_RE,
  MINI_DEFAULT_MAX_SOCKETS,
  MINI_WS_CLOSE_CODES,
  MINI_WS_MAX_BUFFERED_BYTES,
  isSemverAtLeast,
  isValidMiniInnerDeviceId,
  type MiniRevocationEvent,
  type MiniWsCloseCode
} from "../shared/mini-types.js";
import { isAllowedMiniAgentMethod } from "./mini-policy.js";

export interface MiniSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code: number, reason: string): void;
}

const WS_OPEN_READY_STATE = 1;
const DEFAULT_MAX_PENDING_RPCS_PER_DEVICE = 32;
const DEFAULT_MAX_PENDING_RPCS_GLOBAL = 512;

export interface ConnectedMiniDevice {
  wireDeviceId: string;
  clusterId: string;
  innerDeviceId: string;
  socket: MiniSocketLike;
  agentVersion: string;
  protocolVersion: number;
  outdated: boolean;
  connectedAtMs: number;
  onRelease?: () => void;
}

export interface RegisteredSseStream {
  streamId: string;
  userId: string;
  clusterId: string;
  controller: AbortController;
  onRelease?: () => void;
}

export interface RegisteredPendingRpc {
  rpcId: string;
  clusterId: string;
  innerDeviceId: string;
  callerUserId?: string;
  tokenId?: string;
  controller: AbortController;
  onRelease?: () => void;
}

export interface TenantHubOptions {
  maxSockets?: number;
  maxBufferedBytes?: number;
  maxPendingRpcsPerDevice?: number;
  maxPendingRpcsGlobal?: number;
  minAgentVersion?: string;
  recommendedAgentVersion?: string;
  now?: () => number;
}

export interface RegisterDeviceResult {
  ok: true;
  wireDeviceId: string;
  outdated: boolean;
}

export interface RegisterDeviceRejected {
  ok: false;
  code: string;
  closeCode?: MiniWsCloseCode;
}

export class MiniHubError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MiniHubError";
    this.code = code;
  }
}

/**
 * Always-resident lightweight registry of connected Mini Agent WebSockets, active
 * MCP SSE streams, and pending RPC abort controllers. Intentionally separated from
 * `TenantManager`'s LRU store cache so eviction can never orphan a socket or miss a kill-switch.
 */
export class TenantHub {
  private readonly maxSockets: number;
  private readonly maxBufferedBytes: number;
  private readonly maxPendingRpcsPerDevice: number;
  private readonly maxPendingRpcsGlobal: number;
  private readonly minAgentVersion?: string;
  private readonly recommendedAgentVersion?: string;
  private readonly now: () => number;

  private readonly devicesByWireId = new Map<string, ConnectedMiniDevice>();
  private readonly wireIdsByCluster = new Map<string, Set<string>>();
  private readonly sseStreams = new Map<string, RegisteredSseStream>();
  private readonly pendingRpcs = new Map<string, RegisteredPendingRpc>();
  private readonly rpcWaiters = new Map<
    string,
    {
      clusterId: string;
      innerDeviceId: string;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
    }
  >();

  constructor(options: TenantHubOptions = {}) {
    this.maxSockets = options.maxSockets ?? MINI_DEFAULT_MAX_SOCKETS;
    this.maxBufferedBytes = options.maxBufferedBytes ?? MINI_WS_MAX_BUFFERED_BYTES;
    this.maxPendingRpcsPerDevice = options.maxPendingRpcsPerDevice ?? DEFAULT_MAX_PENDING_RPCS_PER_DEVICE;
    this.maxPendingRpcsGlobal = options.maxPendingRpcsGlobal ?? DEFAULT_MAX_PENDING_RPCS_GLOBAL;
    this.minAgentVersion = options.minAgentVersion;
    this.recommendedAgentVersion = options.recommendedAgentVersion;
    this.now = options.now ?? (() => Date.now());
  }

  registerDeviceSocket(params: {
    clusterId: string;
    innerDeviceId: string;
    socket: MiniSocketLike;
    agentVersion: string;
    protocolVersion: number;
    onRelease?: () => void;
  }): RegisterDeviceResult | RegisterDeviceRejected {
    const { clusterId, innerDeviceId, socket, agentVersion, protocolVersion, onRelease } = params;
    if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId) || !isValidMiniInnerDeviceId(innerDeviceId)) {
      socket.close(MINI_WS_CLOSE_CODES.DEVICE_REVOKED, "invalid_device_identifier");
      return { ok: false, code: "invalid_device_identifier" };
    }
    if (this.minAgentVersion && !isSemverAtLeast(agentVersion, this.minAgentVersion)) {
      socket.close(
        MINI_WS_CLOSE_CODES.AGENT_VERSION_UNSUPPORTED,
        "agent_version_unsupported"
      );
      return {
        ok: false,
        code: "agent_version_unsupported",
        closeCode: MINI_WS_CLOSE_CODES.AGENT_VERSION_UNSUPPORTED
      };
    }

    const wireDeviceId = formatMiniDeviceId(clusterId, innerDeviceId);
    const existing = this.devicesByWireId.get(wireDeviceId);
    if (!existing && this.devicesByWireId.size >= this.maxSockets) {
      socket.close(1013, "server_socket_capacity_reached");
      return { ok: false, code: "max_sockets_reached" };
    }

    if (existing && existing.socket !== socket) {
      this.removeDeviceEntry(wireDeviceId, existing);
      safeCloseSocket(existing.socket, 4000, "replaced_by_new_connection");
      this.abortDeviceRpcs(existing.clusterId, existing.innerDeviceId, "replaced_by_new_connection");
    }

    const outdated =
      this.recommendedAgentVersion !== undefined &&
      !isSemverAtLeast(agentVersion, this.recommendedAgentVersion);

    const record: ConnectedMiniDevice = {
      wireDeviceId,
      clusterId,
      innerDeviceId,
      socket,
      agentVersion,
      protocolVersion,
      outdated,
      connectedAtMs: this.now(),
      onRelease
    };
    this.devicesByWireId.set(wireDeviceId, record);
    let clusterSet = this.wireIdsByCluster.get(clusterId);
    if (!clusterSet) {
      clusterSet = new Set();
      this.wireIdsByCluster.set(clusterId, clusterSet);
    }
    clusterSet.add(wireDeviceId);
    return { ok: true, wireDeviceId, outdated };
  }

  unregisterDeviceSocket(wireDeviceId: string, socket?: MiniSocketLike): boolean {
    const existing = this.devicesByWireId.get(wireDeviceId);
    if (!existing) return false;
    if (socket && existing.socket !== socket) return false;
    this.removeDeviceEntry(wireDeviceId, existing);
    this.abortDeviceRpcs(existing.clusterId, existing.innerDeviceId, "device_disconnected");
    return true;
  }

  getDevice(clusterId: string, innerDeviceId: string): ConnectedMiniDevice | null {
    if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId) || !isValidMiniInnerDeviceId(innerDeviceId)) {
      return null;
    }
    const wireDeviceId = formatMiniDeviceId(clusterId, innerDeviceId);
    const entry = this.devicesByWireId.get(wireDeviceId);
    if (!entry || entry.clusterId !== clusterId) return null;
    return entry;
  }

  listClusterDevices(clusterId: string): ConnectedMiniDevice[] {
    const wireIds = this.wireIdsByCluster.get(clusterId);
    if (!wireIds) return [];
    const list: ConnectedMiniDevice[] = [];
    for (const wireId of wireIds) {
      const entry = this.devicesByWireId.get(wireId);
      if (entry && entry.clusterId === clusterId) {
        list.push(entry);
      }
    }
    return list;
  }

  sendToDevice(clusterId: string, innerDeviceId: string, method: string, serializedFrame: string): void {
    if (!isAllowedMiniAgentMethod(method)) {
      throw new MiniHubError("agent_method_denied", `Agent method "${method}" is forbidden in Mini mode`);
    }
    const entry = this.getDevice(clusterId, innerDeviceId);
    if (!entry || entry.socket.readyState !== WS_OPEN_READY_STATE) {
      throw new MiniHubError("device_offline", `Device ${innerDeviceId} is not connected`);
    }
    if (entry.socket.bufferedAmount > this.maxBufferedBytes) {
      this.removeDeviceEntry(entry.wireDeviceId, entry);
      safeCloseSocket(entry.socket, 1008, "backpressure_limit_exceeded");
      this.abortDeviceRpcs(clusterId, innerDeviceId, "backpressure_limit_exceeded");
      throw new MiniHubError("device_backpressure", `Device ${innerDeviceId} exceeded send buffer cap`);
    }
    entry.socket.send(serializedFrame);
  }

  registerSseStream(stream: RegisteredSseStream): void {
    this.sseStreams.set(stream.streamId, stream);
  }

  unregisterSseStream(streamId: string): void {
    const existing = this.sseStreams.get(streamId);
    if (!existing) return;
    this.sseStreams.delete(streamId);
    existing.onRelease?.();
  }

  registerPendingRpc(rpc: RegisteredPendingRpc): void {
    this.pendingRpcs.set(rpc.rpcId, rpc);
  }

  unregisterPendingRpc(rpcId: string): void {
    const existing = this.pendingRpcs.get(rpcId);
    if (!existing) return;
    this.pendingRpcs.delete(rpcId);
    existing.onRelease?.();
  }

  handleDeviceMessage(clusterId: string, innerDeviceId: string, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const frame = parsed as {
      type?: unknown;
      requestId?: unknown;
      result?: unknown;
      error?: { message?: unknown; code?: unknown };
    };
    if (frame.type !== "response" || typeof frame.requestId !== "string" || !frame.requestId) {
      return;
    }
    const waiter = this.rpcWaiters.get(frame.requestId);
    if (!waiter || waiter.clusterId !== clusterId || waiter.innerDeviceId !== innerDeviceId) {
      return;
    }
    this.rpcWaiters.delete(frame.requestId);
    this.unregisterPendingRpc(frame.requestId);
    if (frame.error && typeof frame.error === "object") {
      const code = typeof frame.error.code === "string" ? frame.error.code : "agent_rpc_error";
      const message =
        typeof frame.error.message === "string" && frame.error.message.trim()
          ? frame.error.message
          : "Agent RPC failed";
      waiter.reject(new MiniHubError(code, message));
      return;
    }
    waiter.resolve(frame.result);
  }

  invokeDevice(params: {
    clusterId: string;
    innerDeviceId: string;
    method: string;
    params?: unknown;
    timeoutMs?: number;
    callerUserId?: string;
    tokenId?: string;
    signal?: AbortSignal;
  }): Promise<unknown> {
    const { clusterId, innerDeviceId, method, callerUserId, tokenId, signal } = params;
    if (signal?.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason.message : "rpc_aborted";
      return Promise.reject(new MiniHubError("rpc_aborted", `Device RPC "${method}" aborted: ${reason}`));
    }
    if (this.pendingRpcs.size >= this.maxPendingRpcsGlobal) {
      return Promise.reject(new MiniHubError("rpc_capacity_exceeded", "Server pending RPC capacity exceeded"));
    }
    let devicePending = 0;
    for (const rpc of this.pendingRpcs.values()) {
      if (rpc.clusterId === clusterId && rpc.innerDeviceId === innerDeviceId) {
        devicePending += 1;
        if (devicePending >= this.maxPendingRpcsPerDevice) {
          return Promise.reject(
            new MiniHubError("rpc_capacity_exceeded", `Device ${innerDeviceId} pending RPC capacity exceeded`)
          );
        }
      }
    }
    const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 120_000, 1_000), 330_000);
    const requestId = randomUUID();
    const controller = new AbortController();

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const onCallerAbort = () => {
        const reason = signal?.reason instanceof Error ? signal.reason.message : "caller_aborted";
        safeAbort(controller, reason);
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onCallerAbort);
        this.rpcWaiters.delete(requestId);
        this.unregisterPendingRpc(requestId);
      };
      const finishResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        finishReject(new MiniHubError("rpc_timeout", `Device RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      controller.signal.addEventListener(
        "abort",
        () => {
          const reason =
            controller.signal.reason instanceof Error
              ? controller.signal.reason.message
              : "rpc_aborted";
          finishReject(new MiniHubError("rpc_aborted", `Device RPC "${method}" aborted: ${reason}`));
        },
        { once: true }
      );
      if (signal) {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      this.rpcWaiters.set(requestId, {
        clusterId,
        innerDeviceId,
        resolve: finishResolve,
        reject: finishReject
      });
      this.registerPendingRpc({
        rpcId: requestId,
        clusterId,
        innerDeviceId,
        callerUserId,
        tokenId,
        controller
      });

      try {
        this.sendToDevice(
          clusterId,
          innerDeviceId,
          method,
          JSON.stringify({
            type: "request",
            requestId,
            method,
            params: params.params
          })
        );
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  disconnectCluster(
    clusterId: string,
    code: MiniWsCloseCode,
    reason: string
  ): { closedSockets: number; abortedStreams: number; abortedRpcs: number } {
    let closedSockets = 0;
    const wireIds = Array.from(this.wireIdsByCluster.get(clusterId) ?? []);
    for (const wireId of wireIds) {
      const entry = this.devicesByWireId.get(wireId);
      if (!entry) continue;
      this.removeDeviceEntry(wireId, entry);
      safeCloseSocket(entry.socket, code, reason);
      closedSockets += 1;
    }

    let abortedStreams = 0;
    for (const [streamId, stream] of Array.from(this.sseStreams.entries())) {
      if (stream.clusterId !== clusterId) continue;
      this.sseStreams.delete(streamId);
      safeAbort(stream.controller, reason);
      stream.onRelease?.();
      abortedStreams += 1;
    }

    let abortedRpcs = 0;
    for (const [rpcId, rpc] of Array.from(this.pendingRpcs.entries())) {
      if (rpc.clusterId !== clusterId) continue;
      this.pendingRpcs.delete(rpcId);
      safeAbort(rpc.controller, reason);
      rpc.onRelease?.();
      abortedRpcs += 1;
    }

    return { closedSockets, abortedStreams, abortedRpcs };
  }

  disconnectDevice(
    clusterId: string,
    innerDeviceId: string,
    code: MiniWsCloseCode = MINI_WS_CLOSE_CODES.DEVICE_REVOKED,
    reason = "device_revoked"
  ): { closedSockets: number; abortedRpcs: number } {
    let closedSockets = 0;
    const entry = this.getDevice(clusterId, innerDeviceId);
    if (entry) {
      this.removeDeviceEntry(entry.wireDeviceId, entry);
      safeCloseSocket(entry.socket, code, reason);
      closedSockets = 1;
    }
    const abortedRpcs = this.abortDeviceRpcs(clusterId, innerDeviceId, reason);
    return { closedSockets, abortedRpcs };
  }

  /**
   * Aborts SSE streams and pending RPCs for `userId` (optionally scoped to `clusterId`)
   * without dropping cluster-level device WebSockets.
   */
  abortUserSessions(
    userId: string,
    clusterId?: string,
    reason = "session_revoked"
  ): { abortedStreams: number; abortedRpcs: number } {
    let abortedStreams = 0;
    for (const [streamId, stream] of Array.from(this.sseStreams.entries())) {
      if (stream.userId !== userId) continue;
      if (clusterId !== undefined && stream.clusterId !== clusterId) continue;
      this.sseStreams.delete(streamId);
      safeAbort(stream.controller, reason);
      stream.onRelease?.();
      abortedStreams += 1;
    }

    let abortedRpcs = 0;
    for (const [rpcId, rpc] of Array.from(this.pendingRpcs.entries())) {
      if (rpc.callerUserId !== userId) continue;
      if (clusterId !== undefined && rpc.clusterId !== clusterId) continue;
      this.pendingRpcs.delete(rpcId);
      safeAbort(rpc.controller, reason);
      rpc.onRelease?.();
      abortedRpcs += 1;
    }

    return { abortedStreams, abortedRpcs };
  }

  applyRevocationEvent(event: MiniRevocationEvent): {
    closedSockets: number;
    abortedStreams: number;
    abortedRpcs: number;
  } {
    let closedSockets = 0;
    let abortedStreams = 0;
    let abortedRpcs = 0;

    if (event.kind === "device_revoked" && event.clusterIds.length === 1 && event.innerDeviceId) {
      const res = this.disconnectDevice(
        event.clusterIds[0],
        event.innerDeviceId,
        event.closeCode,
        event.reason
      );
      return { closedSockets: res.closedSockets, abortedStreams: 0, abortedRpcs: res.abortedRpcs };
    }

    if (event.disconnectDevices) {
      for (const clusterId of event.clusterIds) {
        const res = this.disconnectCluster(clusterId, event.closeCode, event.reason);
        closedSockets += res.closedSockets;
        abortedStreams += res.abortedStreams;
        abortedRpcs += res.abortedRpcs;
      }
    }

    if (event.userId) {
      const res = this.abortUserSessions(event.userId, undefined, event.reason);
      abortedStreams += res.abortedStreams;
      abortedRpcs += res.abortedRpcs;
    }

    return { closedSockets, abortedStreams, abortedRpcs };
  }

  getStats(): { sockets: number; sseStreams: number; pendingRpcs: number } {
    return {
      sockets: this.devicesByWireId.size,
      sseStreams: this.sseStreams.size,
      pendingRpcs: this.pendingRpcs.size
    };
  }

  closeAll(reason = "server_shutting_down"): void {
    for (const [wireId, entry] of Array.from(this.devicesByWireId.entries())) {
      this.removeDeviceEntry(wireId, entry);
      safeCloseSocket(entry.socket, 1001, reason);
    }
    for (const [streamId, stream] of Array.from(this.sseStreams.entries())) {
      this.sseStreams.delete(streamId);
      safeAbort(stream.controller, reason);
      stream.onRelease?.();
    }
    for (const [rpcId, rpc] of Array.from(this.pendingRpcs.entries())) {
      this.pendingRpcs.delete(rpcId);
      safeAbort(rpc.controller, reason);
      rpc.onRelease?.();
    }
  }

  private removeDeviceEntry(wireDeviceId: string, entry: ConnectedMiniDevice): void {
    this.devicesByWireId.delete(wireDeviceId);
    const clusterSet = this.wireIdsByCluster.get(entry.clusterId);
    if (clusterSet) {
      clusterSet.delete(wireDeviceId);
      if (clusterSet.size === 0) {
        this.wireIdsByCluster.delete(entry.clusterId);
      }
    }
    entry.onRelease?.();
  }

  private abortDeviceRpcs(clusterId: string, innerDeviceId: string, reason: string): number {
    let aborted = 0;
    for (const [rpcId, rpc] of Array.from(this.pendingRpcs.entries())) {
      if (rpc.clusterId !== clusterId || rpc.innerDeviceId !== innerDeviceId) continue;
      this.pendingRpcs.delete(rpcId);
      safeAbort(rpc.controller, reason);
      rpc.onRelease?.();
      aborted += 1;
    }
    return aborted;
  }
}

function safeCloseSocket(socket: MiniSocketLike, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Socket may already be closing or destroyed.
  }
}

function safeAbort(controller: AbortController, reason: string): void {
  try {
    if (!controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
  } catch {
    // Ignore listener throw during teardown.
  }
}

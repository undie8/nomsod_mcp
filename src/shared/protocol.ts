import type { DeviceCategory } from "./device-visibility.js";
import type { SshMeshNodeRecord } from "./ssh-mesh-types.js";

export type DevicePlatform = "win32" | "darwin" | "linux" | string;

export interface DeviceDescriptor {
  deviceId: string;
  clusterId?: string;
  displayName: string;
  hostname: string;
  platform: DevicePlatform;
  arch: string;
  version: string;
  capabilities: string[];
  isSupportGuest?: boolean;
  supportMode?: "persistent" | "ephemeral";
  supportSessionId?: string;
  expiresAtMs?: number | null;
  sessionType?: "interactive" | "service_session0";
  deviceKind?: DeviceCategory;
  isSshTarget?: boolean;
  isMiniNode?: boolean;
  miniClusterId?: string;
  miniClusterSlug?: string;
  miniAccessMode?: "managed" | "on-demand" | "disabled";
  nodeRole?: "both" | "agent";
}

export type AgentHello = {
  type: "hello";
  device: DeviceDescriptor;
  deviceToken?: string;
  pairingToken?: string;
  supportRedeemToken?: string;
  supportToken?: string;
  agentVersion?: string;
  protocolVersion?: number;
};

/** Strict initial WS frame accepted by Nomsod Mini `WS /agent`. */
export type MiniAgentHello = {
  type: "hello";
  token?: string;
  agentVersion: string;
  protocolVersion: number;
};

/** Handshake acknowledgment frame emitted by Nomsod Mini `WS /agent`. */
export type GatewayWelcome = {
  type: "welcome";
  wireDeviceId: string;
  clusterId?: string;
  innerDeviceId?: string;
  outdated?: boolean;
  serverVersion?: string;
  protocolVersion?: number;
};

export type GatewayPaired = {
  type: "paired";
  deviceId: string;
  deviceToken: string;
  supportToken?: string;
  supportSessionId?: string;
  persistent?: boolean;
  expiresAtMs?: number | null;
};

export type GatewayReady = {
  type: "ready";
  deviceId: string;
  hubId?: string;
};

/** Sent by the hub before authentication so an agent can avoid superseding itself. */
export type GatewayHub = {
  type: "hub";
  hubId: string;
};

export type Heartbeat = {
  type: "heartbeat";
  at: number;
};

export type AgentRequest = {
  type: "request";
  requestId: string;
  method: string;
  params?: unknown;
};

export type AgentResponse = {
  type: "response";
  requestId: string;
  result?: unknown;
  error?: { message: string; code?: string };
};

export type AgentSshMeshPublish = {
  type: "ssh_mesh_publish";
  node: SshMeshNodeRecord;
};

export type GatewaySshMeshState = {
  type: "ssh_mesh_state";
  nodes: SshMeshNodeRecord[];
};

export type AgentToGateway = AgentHello | MiniAgentHello | Heartbeat | AgentResponse | AgentSshMeshPublish;
export type GatewayToAgent =
  | GatewayHub
  | GatewayPaired
  | GatewayReady
  | GatewayWelcome
  | Heartbeat
  | AgentRequest
  | GatewaySshMeshState;

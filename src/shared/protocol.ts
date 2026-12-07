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
}

export type AgentHello = {
  type: "hello";
  device: DeviceDescriptor;
  deviceToken?: string;
  pairingToken?: string;
};

export type GatewayPaired = {
  type: "paired";
  deviceId: string;
  deviceToken: string;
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

export type AgentToGateway = AgentHello | Heartbeat | AgentResponse | AgentSshMeshPublish;
export type GatewayToAgent =
  | GatewayHub
  | GatewayPaired
  | GatewayReady
  | Heartbeat
  | AgentRequest
  | GatewaySshMeshState;

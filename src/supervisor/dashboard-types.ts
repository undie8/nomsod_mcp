import type { OAuthService } from "../gateway/oauth.js";
import type { DeviceCategory } from "../shared/device-visibility.js";
import type {
  SshTargetKeySyncSummary,
  SshTargetProbeResult,
  SshTargetRecord,
  SshTargetSaveParams,
  SshTargetSetupCommands
} from "../shared/ssh-target-types.js";
import type { ClusterSecretsStore } from "./cluster-secrets-store.js";
import type { WorkersHealthProbeFn } from "./dashboard-launcher.js";
import type { MiniFederationService } from "./mini-federation.js";
import type { ClusterMemoryStore } from "./memory-store.js";
import type { ClusterProfileStore } from "./profile-store.js";
import type { ClusterRelayStore } from "./relay-store.js";
import type { ClusterSessionStore } from "./session-store.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import type { ClusterSshTargetStore } from "./ssh-target-store.js";
import type { ClusterUpstreamMcpStore } from "./upstream-mcp-store.js";

export interface DashboardDeviceJobs {
  deviceId: string;
  displayName: string;
  jobs: Array<{
    jobId?: string;
    id?: string;
    status?: string;
    command?: string;
    startedAt?: string;
    exitCode?: number | null;
  }>;
}

export interface DashboardBackupEntry {
  deviceId: string;
  displayName: string;
  backupId: string;
  path: string;
  sha256: string;
  bytes: number;
  reason: string;
  createdAtMs: number;
}

export interface DashboardInstallInvite {
  platform: "windows" | "macos" | "any";
  expiresIn: number;
  windowsCommand: string;
  macosCommand: string;
}

export interface DashboardSupportCreateResult {
  sessionId: string;
  deviceId: string;
  label?: string;
  persistent: boolean;
  supportMode: "ephemeral" | "persistent";
  status: string;
  redeemExpiresAt: string;
  expiresAt: string | null;
  cmdUrl: string;
  ps1Url: string;
  oneLiner: string;
}

export interface DashboardSupportSessionSummary {
  sessionId: string;
  deviceId: string;
  label?: string;
  persistent: boolean;
  supportMode: "ephemeral" | "persistent";
  status: string;
  originNode: string;
  redeemExpiresAt: string;
  expiresAt: string | null;
  online: boolean;
}

export interface DashboardDeviceInventoryItem {
  deviceId: string;
  displayName: string;
  hostname?: string;
  category: "cluster" | "agent" | "support" | "ssh";
  platform: string;
  arch: string;
  version?: string;
  online: boolean;
  lastSeenAt?: string;
  firstPairedAt?: string;
  capabilities?: string[];
  hostNode?: string;
  supportSessionId?: string;
  supportMode?: "ephemeral" | "persistent";
  supportStatus?: string;
  expiresAt?: string | null;
  sshTargetId?: string;
  sshHost?: string;
  sshPort?: number;
  sshUsername?: string;
  sshPlatform?: string;
  sshViaNode?: string;
  sshLastError?: string;
  sshSyncedKeyCount?: number;
  sshLastKeySyncAt?: string;
  sshLastKeySyncError?: string;
  sshMeshDeviceId?: string;
  sshMeshIp?: string;
  sshMeshUser?: string;
  sshMeshPort?: number;
  sshMeshRevoked?: boolean;
}

export interface DashboardReleaseCockpit {
  activeReleaseId?: string | null;
  runtimeAlive: boolean;
  tunnelReady: boolean;
  drainRecommended: boolean;
  consistent: boolean;
  missingDevices: number;
  checkedAt?: string;
  peers: Array<{
    gatewayNode?: string;
    hubId?: string;
    version?: string;
    reachable: boolean;
    devices: number;
    tunnelReady: boolean;
  }>;
}

export interface DashboardRepoSyncResult {
  ok: boolean;
  results: Array<{ node: string; status: string; detail?: string }>;
}

export interface DashboardDeviceRoleResult {
  ok: boolean;
  status: number;
  error?: string;
  message: string;
  deviceId?: string;
  displayName?: string;
  currentRole?: "both" | "agent";
  targetRole?: "both" | "agent";
  dryRun?: boolean;
  changed?: boolean;
  scheduled?: boolean;
  installRoot?: string | null;
  missingPrerequisites?: string[];
  warnings?: string[];
}

export interface DashboardDeps {
  oauth: OAuthService;
  nodeName: string;
  clusterId: string;
  version: string;
  publicBaseUrl?: string;
  auditLogPath?: string;
  logDir?: string;
  createInstallCommand?: (platform: "windows" | "macos") => DashboardInstallInvite;
  createSupportSession?: (input: {
    label?: string;
    persistent?: boolean;
    ttlMinutes?: number | null;
  }) => Promise<DashboardSupportCreateResult>;
  listSupportSessions?: () => Promise<DashboardSupportSessionSummary[]>;
  revokeSupportSession?: (
    sessionIdOrDeviceId: string,
    reason?: string
  ) => Promise<{ ok: boolean; status?: string; disconnected?: boolean }>;
  renameSupportSession?: (
    sessionIdOrDeviceId: string,
    label: string
  ) => Promise<{ ok: boolean; sessionId?: string; deviceId?: string; label?: string; error?: string }>;
  listSshTargets?: () => { targets: SshTargetRecord[]; setupCommands: SshTargetSetupCommands };
  saveSshTarget?: (
    params: SshTargetSaveParams
  ) => Promise<{ ok: boolean; target: SshTargetRecord; setupCommands: SshTargetSetupCommands }>;
  testSshTarget?: (idOrDeviceId: string, viaNode?: string) => Promise<SshTargetProbeResult>;
  deleteSshTarget?: (idOrDeviceId: string) => Promise<{ ok: boolean; id: string; deviceId: string }>;
  syncSshTargetKeys?: (params?: { idOrDeviceId?: string; force?: boolean }) => Promise<SshTargetKeySyncSummary>;
  listJobs?: () => Promise<DashboardDeviceJobs[]>;
  listBackups?: () => Promise<DashboardBackupEntry[]>;
  listDevices: () => Array<{
    deviceId: string;
    displayName: string;
    platform: string;
    arch: string;
    version?: string;
    online: boolean;
    capabilities?: string[];
    lastSeenAt?: string;
    deviceKind?: DeviceCategory;
    isMiniNode?: boolean;
  }>;
  miniFederation?: MiniFederationService;
  adminMiniPublicUrl?: string;
  workersTargets?: () => string[];
  workersProbeFn?: WorkersHealthProbeFn;
  workersProbeTimeoutMs?: number;
  listDeviceInventory?: () => Promise<DashboardDeviceInventoryItem[]>;
  switchDeviceRole?: (params: {
    deviceId: string;
    targetRole: "both" | "agent";
    dryRun?: boolean;
    actorEmail: string;
  }) => Promise<DashboardDeviceRoleResult>;
  isTunnelReady: () => boolean;
  isRuntimeAlive: () => boolean;
  getClusterReleaseStatus?: () => DashboardReleaseCockpit;
  syncClusterRepos?: () => Promise<DashboardRepoSyncResult>;
  profileStore: ClusterProfileStore;
  sessionStore: ClusterSessionStore;
  memoryStore: ClusterMemoryStore;
  sshMeshStore: ClusterSshMeshStore;
  sshTargetStore?: ClusterSshTargetStore;
  upstreamMcpStore?: ClusterUpstreamMcpStore;
  relayStore?: ClusterRelayStore;
  clusterSecretsStore?: ClusterSecretsStore;
}

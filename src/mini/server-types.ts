import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import type { ToolAuditLogger } from "../gateway/audit-log.js";
import type { CoordinationStore } from "../supervisor/coordination-store.js";
import type { ClusterMemoryStore } from "../supervisor/memory-store.js";
import type { ClusterProfileStore } from "../supervisor/profile-store.js";
import type { ClusterSessionStore } from "../supervisor/session-store.js";
import type { ClusterUpstreamMcpStore } from "../supervisor/upstream-mcp-store.js";
import type { MiniAuditHub } from "./audit-log.js";
import type { MiniAgentBundleManifest } from "./install-handler.js";
import type { JwksKeySource } from "./jwt-jwks.js";
import type { BearerAuthResult, MiniOAuthService } from "./mini-oauth.js";
import type { MiniOAuthStore } from "./mini-oauth-store.js";
import type { StorageQuotaLedger } from "./storage-quota.js";
import type { ExportTicketStore } from "./streaming-export.js";
import type { TenantHub } from "./tenant-hub.js";
import type { TenantManager } from "./tenant-manager.js";
import type { TenantRegistry } from "./tenant-registry.js";

export interface MiniTenantBundle {
  clusterId: string;
  rootDir: string;
  profileStore: ClusterProfileStore;
  sessionStore: ClusterSessionStore;
  memoryStore: ClusterMemoryStore;
  upstreamMcpStore: ClusterUpstreamMcpStore;
  coordinationStore: CoordinationStore;
  auditLogger: ToolAuditLogger;
}

export interface MiniServerOptions {
  dataDir: string;
  bindHost?: string;
  port?: number;
  miniPublicUrl: string;
  adminMiniPublicUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  googleJwks: JwksKeySource;
  cfTeamDomain: string;
  cfAccessAud: string;
  cfAccessJwks: JwksKeySource;
  adminEmails: Iterable<string>;
  adminSessionSecret: string;
  blockedEmails?: Iterable<string>;
  minAgentVersion?: string;
  recommendedAgentVersion?: string;
  serverVersion?: string;
  agentBundleDir?: string;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  maxMcpSessions?: number;
  mcpSessionIdleTtlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  onPortalRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ) => Promise<void> | void;
  onAdminRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    cfEmail: string,
    ctx: MiniServerContext
  ) => Promise<void> | void;
  onAdminRpcRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ) => Promise<void> | void;
  onInstallRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: MiniServerContext
  ) => Promise<void> | void;
  onMcpRequest?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    auth: Extract<BearerAuthResult, { ok: true }>,
    sessionId: string,
    ctx: MiniServerContext
  ) => Promise<void> | void;
}

export interface MiniServerContext {
  readonly dataDir: string;
  readonly tenantsRoot: string;
  readonly registry: TenantRegistry;
  readonly hub: TenantHub;
  readonly tenantManager: TenantManager<MiniTenantBundle>;
  readonly quotaLedger: StorageQuotaLedger;
  readonly audit: MiniAuditHub;
  readonly oauth: MiniOAuthService;
  readonly oauthStore: MiniOAuthStore;
  readonly exportTickets: ExportTicketStore;
  readonly miniPublicUrl: string;
  readonly adminMiniPublicUrl: string;
  readonly serverVersion: string;
  readonly minAgentVersion: string;
  readonly agentBundleDir?: string;
  readonly agentDownloadReady: boolean;
  getAgentBundleManifest(): MiniAgentBundleManifest | null;
}

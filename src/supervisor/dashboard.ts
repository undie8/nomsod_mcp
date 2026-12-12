import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import type { OAuthService } from "../gateway/oauth.js";
import type { ClusterProfileStore } from "./profile-store.js";
import { validateSessionId, type ClusterSessionStore } from "./session-store.js";
import type { ClusterMemoryStore } from "./memory-store.js";
import type { ClusterSshMeshStore } from "./ssh-mesh-store.js";
import type { ClusterSshTargetStore } from "./ssh-target-store.js";
import type { ClusterUpstreamMcpStore } from "./upstream-mcp-store.js";
import type { ClusterRelayStore } from "./relay-store.js";
import type { ClusterSecretsStore } from "./cluster-secrets-store.js";
import { readRecentAuditEntries } from "../gateway/audit-log.js";
import type {
  SshTargetKeySyncSummary,
  SshTargetProbeResult,
  SshTargetRecord,
  SshTargetSaveParams,
  SshTargetSetupCommands
} from "../shared/ssh-target-types.js";
import {
  isSameOriginAction,
  renderDashboardPage,
  renderLoginPage,
  resolveRequestBaseUrl,
  sendHtml,
  sendJson
} from "./dashboard-html.js";
import { handleDashboardActionRoute } from "./dashboard-actions.js";

export { isSameOriginAction } from "./dashboard-html.js";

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
    reachable: boolean;
    devices: number;
    tunnelReady: boolean;
  }>;
}

export interface DashboardRepoSyncResult {
  ok: boolean;
  results: Array<{ node: string; status: string; detail?: string }>;
}

export interface DashboardDeps {
  oauth: OAuthService;
  nodeName: string;
  clusterId: string;
  version: string;
  publicBaseUrl?: string;
  auditLogPath?: string;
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
  }>;
  listDeviceInventory?: () => Promise<DashboardDeviceInventoryItem[]>;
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

export class ClusterDashboard {
  constructor(private readonly deps: DashboardDeps) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendHtml(res, 200, renderLoginPage(this.deps.version, this.deps.oauth.isGoogleAuthEnabled()));
        return true;
      }
      sendHtml(res, 200, renderDashboardPage(this.deps.version, session.email));
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/login") {
      this.deps.oauth.startDashboardGoogleLogin(res);
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/logout") {
      if (!isSameOriginAction(req, url, false, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "cross_origin_forbidden" });
        return true;
      }
      res.writeHead(302, {
        location: "/",
        "cache-control": "no-store",
        "set-cookie": this.deps.oauth.clearDashboardCookieHeader()
      });
      res.end();
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/overview") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }

      const query = (url.searchParams.get("q") || "").trim() || undefined;
      const devices = this.deps.listDevices();
      const onlineDevices = devices.filter(d => d.online);
      const profileSt = this.deps.profileStore.status();
      const sessionsSt = this.deps.sessionStore.status();
      const memoriesSt = this.deps.memoryStore.status();
      const sshMeshSt = this.deps.sshMeshStore.status();
      const sshTargetsSt = this.deps.sshTargetStore?.status();
      const upstreamSt = this.deps.upstreamMcpStore?.status();
      const relaysSt = this.deps.relayStore?.status();
      const secretsSt = this.deps.clusterSecretsStore?.status();
      const tunnelReady = this.deps.isTunnelReady();
      const runtimeAlive = this.deps.isRuntimeAlive();

      const alerts: string[] = [];
      if (!tunnelReady) alerts.push("Cloudflare tunnel is not ready");
      if (!runtimeAlive) alerts.push("Gateway runtime is not alive");
      if (profileSt.lastSyncError) alerts.push(`Profile sync: ${profileSt.lastSyncError}`);
      if (sessionsSt.lastSyncError) alerts.push(`Session sync: ${sessionsSt.lastSyncError}`);
      if (memoriesSt.lastSyncError) alerts.push(`Memory sync: ${memoriesSt.lastSyncError}`);
      if (sshMeshSt.lastSyncError) alerts.push(`SSH Mesh sync: ${sshMeshSt.lastSyncError}`);
      if (sshTargetsSt?.lastSyncError) alerts.push(`SSH Targets sync: ${sshTargetsSt.lastSyncError}`);
      if (upstreamSt?.lastSyncError) alerts.push(`Upstream MCP sync: ${upstreamSt.lastSyncError}`);
      if (relaysSt?.lastSyncError) alerts.push(`Relays sync: ${relaysSt.lastSyncError}`);
      if (secretsSt?.lastSyncError) alerts.push(`Secrets sync: ${secretsSt.lastSyncError}`);
      const onlineVersions = Array.from(new Set(onlineDevices.map(d => d.version).filter(Boolean)));
      if (onlineVersions.length > 1) {
        alerts.push(`Version mismatch: ${onlineVersions.join(", ")}`);
      }
      const offline = devices.filter(d => !d.online);
      if (offline.length > 0) {
        alerts.push(`Offline: ${offline.map(d => d.displayName).join(", ")}`);
      }

      const [ctx, sessRes, memRes, upstreamMcps, relays, supportSessions, deviceInventory] = await Promise.all([
        this.deps.profileStore.getGlobalContext({ maxPolicyBytes: 1024, maxSkills: 200 }),
        this.deps.sessionStore.listSessions({ status: "all", query, limit: 30 }),
        this.deps.memoryStore.searchMemories({ query, limit: 30 }),
        this.deps.upstreamMcpStore ? this.deps.upstreamMcpStore.list() : Promise.resolve([]),
        this.deps.relayStore ? this.deps.relayStore.list() : Promise.resolve([]),
        this.deps.listSupportSessions ? this.deps.listSupportSessions() : Promise.resolve([]),
        this.deps.listDeviceInventory ? this.deps.listDeviceInventory() : Promise.resolve(null)
      ]);

      const fallbackInventory: DashboardDeviceInventoryItem[] = deviceInventory ?? [
        ...devices.map(d => ({
          deviceId: d.deviceId,
          displayName: d.displayName,
          category: (d.displayName.toLowerCase() === this.deps.nodeName.toLowerCase() ? "cluster" : "agent") as "cluster" | "agent",
          platform: d.platform,
          arch: d.arch,
          version: d.version,
          online: d.online,
          lastSeenAt: d.lastSeenAt,
          capabilities: d.capabilities ?? []
        })),
        ...supportSessions
          .filter(s => s.status !== "revoked")
          .map(s => ({
            deviceId: s.deviceId,
            displayName: s.label || "Support Guest",
            category: "support" as const,
            platform: "win32",
            arch: "x64",
            online: s.online,
            supportSessionId: s.sessionId,
            supportMode: s.supportMode,
            supportStatus: s.status,
            expiresAt: s.expiresAt
          }))
      ];

      sendJson(res, 200, {
        ok: alerts.length === 0,
        email: session.email,
        nodeName: this.deps.nodeName,
        clusterId: this.deps.clusterId,
        version: this.deps.version,
        publicBaseUrl: resolveRequestBaseUrl(req, url, this.deps.publicBaseUrl),
        installEnabled: typeof this.deps.createInstallCommand === "function",
        supportEnabled: typeof this.deps.createSupportSession === "function",
        supportSessions,
        sshTargetsEnabled: typeof this.deps.saveSshTarget === "function",
        ...(this.deps.listSshTargets
          ? (() => {
              const s = this.deps.listSshTargets();
              return { sshTargets: s.targets, sshSetupCommands: s.setupCommands };
            })()
          : {}),
        deviceInventory: fallbackInventory,
        tunnelReady,
        alerts,
        devices: devices.map(d => ({
          deviceId: d.deviceId,
          displayName: d.displayName,
          platform: d.platform,
          arch: d.arch,
          version: d.version,
          online: d.online,
          capabilities: d.capabilities ?? [],
          capabilitiesCount: d.capabilities?.length ?? 0,
          lastSeenAt: d.lastSeenAt
        })),
        stores: {
          profile: {
            skillCount: profileSt.skillCount,
            policyExists: profileSt.policyExists,
            lastSyncError: profileSt.lastSyncError
          },
          sessions: {
            activeSessions: sessionsSt.activeSessions,
            totalSessions: sessionsSt.totalSessions,
            lastSyncError: sessionsSt.lastSyncError
          },
          memories: { totalMemories: memoriesSt.totalMemories, lastSyncError: memoriesSt.lastSyncError },
          sshMesh: { activeNodes: this.deps.sshMeshStore.listDedupedNodes(false).length, lastSyncError: sshMeshSt.lastSyncError }
        },
        skills: ctx.skills.map(s => ({
          name: s.name,
          description: s.description,
          files: s.files
        })),
        sessions: sessRes.sessions,
        memories: memRes.memories,
        upstreamMcps,
        relays
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/session") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const rawId = (url.searchParams.get("id") || "").trim();
      let sessionId: string;
      try {
        sessionId = validateSessionId(rawId);
      } catch {
        sendJson(res, 400, { error: "invalid_session_id" });
        return true;
      }
      const mode = url.searchParams.get("mode") === "full" ? "full" : "compact";
      const detail = await this.deps.sessionStore.getSession({
        sessionId,
        mode,
        checkpointLimit: mode === "full" ? 100 : 20
      });
      if (!detail.found) {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      sendJson(res, 200, detail);
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/memory") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const memoryId = (url.searchParams.get("id") || "").trim();
      if (!memoryId) {
        sendJson(res, 400, { error: "invalid_memory_id" });
        return true;
      }
      try {
        const detail = await this.deps.memoryStore.getMemory({ memoryId, includeHistory: true });
        if (!detail.found) {
          sendJson(res, 404, { error: "not_found" });
          return true;
        }
        sendJson(res, 200, detail);
      } catch {
        sendJson(res, 400, { error: "invalid_memory_id" });
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/policy") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const ctx = await this.deps.profileStore.getGlobalContext({
        maxPolicyBytes: 256 * 1024,
        maxSkills: 0
      });
      const content = ctx.policy?.content ?? "";
      sendJson(res, 200, {
        exists: Boolean(ctx.policy?.exists),
        file: "AGENTS.md",
        content,
        sha256: ctx.policy?.sha256 ?? null,
        bytes: Buffer.byteLength(content, "utf8")
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/skill") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const name = (url.searchParams.get("name") || "").trim();
      const file = (url.searchParams.get("file") || "").trim() || undefined;
      if (!name) {
        sendJson(res, 400, { error: "invalid_skill_name" });
        return true;
      }
      try {
        const detail = await this.deps.profileStore.readGlobalSkill(name, file);
        sendJson(res, 200, { exists: true, ...detail });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        const isNotFound = /not found/i.test(msg);
        sendJson(res, isNotFound ? 404 : 400, { error: isNotFound ? "not_found" : "invalid_skill_name" });
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/backups") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const backups = this.deps.listBackups ? await this.deps.listBackups().catch(() => []) : [];
      backups.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      sendJson(res, 200, { backups: backups.slice(0, 60) });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/activity") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const limitRaw = Number(url.searchParams.get("limit") || "50");
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw))) : 50;
      const errorsOnly = url.searchParams.get("errorsOnly") === "1";
      const deviceNames = new Map(this.deps.listDevices().map(d => [d.deviceId, d.displayName]));
      const [rawEntries, jobs] = await Promise.all([
        this.deps.auditLogPath
          ? readRecentAuditEntries(this.deps.auditLogPath, { limit, errorsOnly })
          : Promise.resolve([]),
        this.deps.listJobs ? this.deps.listJobs().catch(() => []) : Promise.resolve([])
      ]);
      sendJson(res, 200, {
        entries: rawEntries.map(e => ({
          ...e,
          deviceName: e.deviceId ? deviceNames.get(e.deviceId) || e.deviceId : undefined
        })),
        jobs
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/ssh-mesh") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const profileSt = this.deps.profileStore.status();
      const sessionsSt = this.deps.sessionStore.status();
      const memoriesSt = this.deps.memoryStore.status();
      const sshMeshSt = this.deps.sshMeshStore.status();
      const sshTargetsSt = this.deps.sshTargetStore?.status();
      const upstreamSt = this.deps.upstreamMcpStore?.status();
      const relaysSt = this.deps.relayStore?.status();
      const secretsSt = this.deps.clusterSecretsStore?.status();

      // Deduplicate active SSH Mesh entries that share the same hostname + key body (keep newest)
      const nodes = this.deps.sshMeshStore.listDedupedNodes(true).map(n => ({
        deviceId: n.deviceId,
        hostname: n.hostname,
        platform: n.platform,
        tailscaleIp: n.tailscaleIp,
        lanIps: n.lanIps,
        sshUser: n.sshUser,
        sshPort: n.sshPort,
        revoked: n.revoked,
        updatedAtMs: n.updatedAtMs
      }));
      const storeList = [
        { name: "Profile", ...profileSt },
        { name: "Sessions", ...sessionsSt },
        { name: "Memories", ...memoriesSt },
        { name: "SSH Mesh", ...sshMeshSt },
        ...(sshTargetsSt ? [{ name: "SSH Targets", ...sshTargetsSt }] : []),
        ...(upstreamSt ? [{ name: "Upstream MCPs", ...upstreamSt }] : []),
        ...(relaysSt ? [{ name: "Relays", ...relaysSt }] : []),
        ...(secretsSt ? [{ name: "Secrets", ...secretsSt }] : [])
      ];
      const releaseCockpit = this.deps.getClusterReleaseStatus
        ? this.deps.getClusterReleaseStatus()
        : {
            activeReleaseId: null,
            runtimeAlive: this.deps.isRuntimeAlive(),
            tunnelReady: this.deps.isTunnelReady(),
            drainRecommended: false,
            consistent: true,
            missingDevices: 0,
            peers: []
          };
      sendJson(res, 200, {
        enabled: sshMeshSt.enabled,
        activeNodes: nodes.filter(n => !n.revoked).length,
        revokedNodes: nodes.filter(n => n.revoked).length,
        nodes,
        releaseCockpit,
        syncReposEnabled: typeof this.deps.syncClusterRepos === "function",
        stores: storeList.map(s => ({
          name: s.name,
          lastSyncAt: s.lastSyncAt,
          lastSyncPeersReached: s.lastSyncPeersReached,
          lastSyncApplied: s.lastSyncApplied,
          lastSyncError: s.lastSyncError
        }))
      });
      return true;
    }

    return handleDashboardActionRoute(req, res, url, method, this.deps);
  }
}

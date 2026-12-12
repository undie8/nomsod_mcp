import type { IncomingMessage, ServerResponse } from "node:http";
import { DASHBOARD_CLIENT_SCRIPT } from "./dashboard-client.js";
import { DASHBOARD_STYLES } from "./dashboard-styles.js";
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

const DASHBOARD_CSP =
  "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendHtml(res: ServerResponse, status: number, html: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": DASHBOARD_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    ...(extraHeaders || {})
  });
  res.end(html);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(value));
}

export function isSameOriginAction(
  req: IncomingMessage,
  url: URL,
  requireActionHeader = true,
  configuredPublicBaseUrl?: string
): boolean {
  if (requireActionHeader && String(req.headers["x-nomsod-action"] || "") !== "1") return false;
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const originHeader = String(req.headers.origin || "").trim();
  if (!originHeader) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") return false;
  const remote = req.socket?.remoteAddress || "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const directHost = String(req.headers.host || url.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const originHost = originUrl.host.toLowerCase();
  if (directHost && originHost === directHost) {
    const rawProto = String((isLoopback ? req.headers["x-forwarded-proto"] : undefined) || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    if (rawProto === "https" && originUrl.protocol !== "https:") return false;
    return true;
  }
  if (isLoopback && configuredPublicBaseUrl) {
    try {
      const publicUrl = new URL(configuredPublicBaseUrl.trim());
      if (
        (publicUrl.protocol === "https:" || publicUrl.protocol === "http:") &&
        originUrl.origin.toLowerCase() === publicUrl.origin.toLowerCase()
      ) {
        return true;
      }
    } catch {
      // Ignore malformed configuredPublicBaseUrl
    }
  }
  return false;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_json_object");
  }
  return parsed as Record<string, unknown>;
}

function resolveRequestBaseUrl(req: IncomingMessage, url: URL, configured?: string): string {
  if (configured && /^https?:\/\//i.test(configured.trim())) {
    return configured.trim().replace(/\/$/, "");
  }
  const remote = req.socket?.remoteAddress || "";
  const trustForwarded = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const rawHost = trustForwarded
    ? (req.headers["x-forwarded-host"] || req.headers.host || url.host || "")
    : (req.headers.host || url.host || "");
  const rawProto = trustForwarded
    ? (req.headers["x-forwarded-proto"] || url.protocol.replace(":", "") || "http")
    : (url.protocol.replace(":", "") || "http");
  const host = String(rawHost).split(",")[0].trim();
  const proto = String(rawProto).split(",")[0].trim();
  return `${proto}://${host}`.replace(/\/$/, "");
}

function renderLoginPage(version: string, googleEnabled: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nomsod MCP — Sign In</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #fafafa; --surface: #ffffff; --border: #e4e4e7;
    --text: #09090b; --text-2: #52525b; --btn-bg: #18181b; --btn-fg: #fafafa; --btn-hover: #27272a;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #09090b; --surface: #111113; --border: #27272a;
      --text: #fafafa; --text-2: #a1a1aa; --btn-bg: #fafafa; --btn-fg: #09090b; --btn-hover: #e4e4e7;
    }
  }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); }
  .card { width: 100%; max-width: 340px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 10px; padding: 24px 20px; }
  h1 { margin: 0 0 4px; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
  .sub { color: var(--text-2); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 0 0 18px; }
  .btn { display:block; width:100%; text-align:center; padding: 9px 14px; border-radius: 7px;
    background: var(--btn-bg); color: var(--btn-fg); text-decoration:none; font-weight: 500; font-size: 13px; }
  .btn:hover { background: var(--btn-hover); }
  .note { margin: 14px 0 0; font-size: 12px; color: var(--text-2); line-height: 1.45; }
</style>
</head>
<body>
  <div class="card">
    <h1>Nomsod MCP</h1>
    <p class="sub">v${escapeHtml(version)} &middot; Cluster Console</p>
    ${
      googleEnabled
        ? `<a class="btn" href="/dashboard/login">Sign in with Google</a>
           <p class="note">Owner email allowlist required. No static secrets exposed.</p>`
        : `<p class="note">Google Email Sign-In is not configured on this node.</p>`
    }
  </div>
</body>
</html>`;
}

function renderDashboardPage(version: string, email: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nomsod MCP</title>
<style>
${DASHBOARD_STYLES}
</style>
</head>
<body>
<header>
  <div class="head-inner">
    <div class="brand">
      <h1>Nomsod MCP</h1>
      <span class="ver">v${escapeHtml(version)}</span>
      <button id="statusChip" type="button" class="status-chip" aria-haspopup="dialog" aria-label="Cluster sync status" title="Cluster Sync Status"><span class="dot"></span><span>Loading</span></button>
    </div>
    <div class="head-right">
      <span class="email">${escapeHtml(email)}</span>
      <button id="cmdPaletteBtn" type="button" class="btn-ghost cmd-trigger" title="Command Palette (Ctrl/Cmd+K or /)" aria-label="Open Command Palette"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg><span class="cmd-kbd">⌘K</span></button>
      <button id="refreshBtn" type="button" class="btn-ghost">Refresh</button>
      <form method="POST" action="/dashboard/logout" style="margin:0">
        <button type="submit">Sign out</button>
      </form>
    </div>
  </div>
</header>

<main>
  <div id="alertBar" class="alert-bar"></div>

  <section class="overview-bar">
    <div id="nodesRow" class="nodes-row"></div>
    <div id="statsRow" class="stats-row"></div>
  </section>

  <section class="mcp-bar">
    <div class="mcp-left">
      <span class="mcp-label">MCP</span>
      <span id="mcpUrlText" class="mcp-url">...</span>
    </div>
    <div class="mcp-actions">
      <button id="copyMcpBtn" type="button">Copy</button>
      <button id="openInstallTabBtn" type="button" class="btn-ghost">Install</button>
    </div>
  </section>

  <section class="panel">
    <div class="toolbar">
      <div class="tabs">
        <button class="tab active" data-tab="sessions" type="button">Sessions</button>
        <button class="tab" data-tab="devices" type="button">Devices</button>
        <button class="tab" data-tab="memories" type="button">Memories</button>
        <button class="tab" data-tab="skills" type="button">Profile</button>
        <button class="tab" data-tab="integrations" type="button">Integrations</button>
        <button class="tab" data-tab="activity" type="button">Activity</button>
        <button class="tab" data-tab="install" type="button">Install</button>
      </div>
      <input id="searchBox" class="search" type="search" placeholder="Filter..." />
    </div>
    <div id="listContainer"></div>
  </section>
</main>

<div id="modalBackdrop" class="modal-backdrop" role="dialog" aria-modal="true">
  <div class="modal">
    <div class="modal-head">
      <div style="min-width:0;flex:1">
        <h2 id="modalTitle" class="modal-title"></h2>
        <div id="modalSub" class="modal-sub"></div>
      </div>
      <div id="modalActions" class="modal-actions"></div>
    </div>
    <div id="modalBody" class="modal-body"></div>
  </div>
</div>

<div id="cmdBackdrop" class="cmd-backdrop" role="dialog" aria-modal="true" aria-label="Command Palette">
  <div class="cmd-card">
    <div class="cmd-head">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="cmdInput" class="cmd-input" type="search" placeholder="Jump to tab, device, session, memory, or action..." autocomplete="off" />
      <span class="cmd-kbd">Esc</span>
    </div>
    <div id="cmdList" class="cmd-list"></div>
    <div class="cmd-foot">
      <span>↑↓ Navigate · ↵ Select · Esc Close</span>
      <span>Nomsod Command Palette</span>
    </div>
  </div>
</div>

<div id="dialogBackdrop" class="dialog-backdrop" role="alertdialog" aria-modal="true">
  <div class="dialog-card">
    <div class="dialog-head">
      <h3 id="dialogTitle" class="dialog-title"></h3>
      <p id="dialogMsg" class="dialog-msg"></p>
    </div>
    <div id="dialogInputWrap" class="dialog-input-wrap" style="display:none">
      <input id="dialogInput" class="dialog-input" type="text" />
    </div>
    <div class="dialog-foot">
      <button id="dialogCancelBtn" type="button" class="btn-ghost">Cancel</button>
      <button id="dialogConfirmBtn" type="button" class="btn-primary">Confirm</button>
    </div>
  </div>
</div>

<div id="toast" class="toast" role="status" aria-live="polite"></div>

<script>
${DASHBOARD_CLIENT_SCRIPT}
</script>
</body>
</html>`;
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

    if (method === "POST" && url.pathname === "/dashboard/api/session/status") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const nextStatus = body.status;
      if (nextStatus !== "active" && nextStatus !== "done") {
        sendJson(res, 400, { error: "invalid_status" });
        return true;
      }
      let sessionId: string;
      try {
        sessionId = validateSessionId(typeof body.sessionId === "string" ? body.sessionId : "");
      } catch {
        sendJson(res, 400, { error: "invalid_session_id" });
        return true;
      }
      const current = await this.deps.sessionStore.getSession({ sessionId, checkpointLimit: 0 });
      if (!current.found || !current.session) {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      if (current.session.status === nextStatus) {
        sendJson(res, 200, { ok: true, sessionId, status: nextStatus, changed: false, syncedPeers: 0 });
        return true;
      }
      if (nextStatus === "done") {
        const closed = await this.deps.sessionStore.closeSession({ sessionId });
        sendJson(res, 200, {
          ok: true,
          sessionId: closed.sessionId,
          status: "done",
          changed: true,
          syncedPeers: closed.syncedPeers
        });
        if (this.deps.relayStore) {
          void (async () => {
            try {
              const detail = await this.deps.sessionStore.getSession({ sessionId: closed.sessionId, mode: "compact" });
              if (detail.session) {
                const fallbackEnv = this.deps.clusterSecretsStore
                  ? await this.deps.clusterSecretsStore.getDecryptedMap()
                  : undefined;
                await this.deps.relayStore!.notifySessionEvent("session.close", detail.session, undefined, fallbackEnv);
              }
            } catch {}
          })();
        }
        return true;
      }
      const reopened = await this.deps.sessionStore.saveSessionCheckpoint({
        sessionId,
        reopen: true
      });
      sendJson(res, 200, {
        ok: true,
        sessionId: reopened.sessionId,
        status: "active",
        changed: true,
        syncedPeers: reopened.syncedPeers
      });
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

    if (method === "POST" && url.pathname === "/dashboard/api/ssh-mesh/revoke") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
      if (!deviceId) {
        sendJson(res, 400, { error: "missing_device_id" });
        return true;
      }
      try {
        const result = await this.deps.sshMeshStore.revokeNode(deviceId);
        sendJson(res, 200, { ok: true, changed: result.changed, deviceId, revoked: true });
      } catch (err) {
        sendJson(res, 404, { error: err instanceof Error ? err.message : "not_found" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/upstream-mcp/toggle") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.upstreamMcpStore) {
        sendJson(res, 501, { error: "upstream_mcp_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || typeof body.enabled !== "boolean") {
        sendJson(res, 400, { error: "invalid_params" });
        return true;
      }
      try {
        const result = await this.deps.upstreamMcpStore.setEnabled(id, body.enabled);
        sendJson(res, 200, { ok: true, id: result.record.id, enabled: result.record.enabled, syncedPeers: result.syncedPeers });
      } catch (err) {
        sendJson(res, 404, { error: err instanceof Error ? err.message : "not_found" });
      }
      return true;
    }

    if (method === "POST" && (url.pathname === "/dashboard/api/relay/toggle" || url.pathname === "/dashboard/api/relay/test")) {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.relayStore) {
        sendJson(res, 501, { error: "relay_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendJson(res, 400, { error: "invalid_params" });
        return true;
      }
      if (url.pathname === "/dashboard/api/relay/toggle") {
        if (typeof body.enabled !== "boolean") {
          sendJson(res, 400, { error: "invalid_params" });
          return true;
        }
        try {
          const result = await this.deps.relayStore.setEnabled(id, body.enabled);
          sendJson(res, 200, { ok: true, id: result.record.id, enabled: result.record.enabled, syncedPeers: result.syncedPeers });
        } catch (err) {
          sendJson(res, 404, { error: err instanceof Error ? err.message : "not_found" });
        }
        return true;
      }
      try {
        const fallbackEnv = this.deps.clusterSecretsStore
          ? await this.deps.clusterSecretsStore.getDecryptedMap()
          : undefined;
        const result = await this.deps.relayStore.testRelay(id, fallbackEnv, session.email);
        sendJson(res, result.ok ? 200 : 502, result);
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : "not_found" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/enroll") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.createInstallCommand) {
        sendJson(res, 501, { error: "enrollment_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const platform = body.platform === "macos" ? "macos" : body.platform === "windows" ? "windows" : null;
      if (!platform) {
        sendJson(res, 400, { error: "invalid_platform" });
        return true;
      }
      const invite = this.deps.createInstallCommand(platform);
      sendJson(res, 200, {
        ok: true,
        platform,
        expiresIn: invite.expiresIn,
        command: platform === "macos" ? invite.macosCommand : invite.windowsCommand
      });
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/support/create") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.createSupportSession) {
        sendJson(res, 501, { error: "support_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 120) : undefined;
      const persistent = typeof body.persistent === "boolean" ? body.persistent : true;
      const ttlMinutes =
        body.ttlMinutes === null
          ? null
          : typeof body.ttlMinutes === "number" && Number.isFinite(body.ttlMinutes)
            ? body.ttlMinutes
            : undefined;
      try {
        const created = await this.deps.createSupportSession({ label, persistent, ttlMinutes });
        sendJson(res, 200, { ok: true, ...created });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "support_create_failed" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/support/rename") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.renameSupportSession) {
        sendJson(res, 501, { error: "support_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const target = typeof body.sessionIdOrDeviceId === "string" ? body.sessionIdOrDeviceId.trim() : "";
      const label = typeof body.label === "string" ? body.label.trim().slice(0, 120) : "";
      if (!target || !label) {
        sendJson(res, 400, { error: "invalid_target_or_label" });
        return true;
      }
      try {
        const result = await this.deps.renameSupportSession(target, label);
        sendJson(res, result.ok ? 200 : 404, result);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "support_rename_failed" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/support/revoke") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.revokeSupportSession) {
        sendJson(res, 501, { error: "support_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const target = typeof body.sessionIdOrDeviceId === "string" ? body.sessionIdOrDeviceId.trim() : "";
      if (!target) {
        sendJson(res, 400, { error: "invalid_target" });
        return true;
      }
      try {
        const result = await this.deps.revokeSupportSession(target, "revoked_from_dashboard");
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "support_revoke_failed" });
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/dashboard/api/ssh-targets") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!this.deps.listSshTargets) {
        sendJson(res, 501, { error: "ssh_targets_unavailable" });
        return true;
      }
      sendJson(res, 200, this.deps.listSshTargets());
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.saveSshTarget) {
        sendJson(res, 501, { error: "ssh_targets_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      try {
        const result = await this.deps.saveSshTarget(body as unknown as SshTargetSaveParams);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_target_save_failed" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets/test") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.testSshTarget) {
        sendJson(res, 501, { error: "ssh_targets_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const target = typeof body.idOrDeviceId === "string" ? body.idOrDeviceId.trim() : "";
      if (!target) {
        sendJson(res, 400, { error: "invalid_target" });
        return true;
      }
      const viaNode = typeof body.viaNode === "string" && body.viaNode.trim() ? body.viaNode.trim() : undefined;
      try {
        const result = await this.deps.testSshTarget(target, viaNode);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_target_test_failed" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets/delete") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.deleteSshTarget) {
        sendJson(res, 501, { error: "ssh_targets_unavailable" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invalid_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, { error: msg });
        return true;
      }
      const target = typeof body.idOrDeviceId === "string" ? body.idOrDeviceId.trim() : "";
      if (!target) {
        sendJson(res, 400, { error: "invalid_target" });
        return true;
      }
      try {
        const result = await this.deps.deleteSshTarget(target);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_target_delete_failed" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/ssh-targets/sync-keys") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.syncSshTargetKeys) {
        sendJson(res, 501, { error: "ssh_targets_unavailable" });
        return true;
      }
      let body: Record<string, unknown> = {};
      try {
        body = await readJsonBody(req);
      } catch {}
      const idOrDeviceId =
        typeof body.idOrDeviceId === "string" && body.idOrDeviceId.trim()
          ? body.idOrDeviceId.trim()
          : undefined;
      const force = Boolean(body.force);
      try {
        const result = await this.deps.syncSshTargetKeys({ idOrDeviceId, force });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "ssh_key_sync_failed" });
      }
      return true;
    }

    if (method === "POST" && url.pathname === "/dashboard/api/cluster/sync-repos") {
      const session = this.deps.oauth.verifyDashboardSession(req);
      if (!session) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      if (!isSameOriginAction(req, url, true, this.deps.publicBaseUrl)) {
        sendJson(res, 403, { error: "csrf_rejected" });
        return true;
      }
      if (!this.deps.syncClusterRepos) {
        sendJson(res, 501, { error: "repo_sync_unavailable" });
        return true;
      }
      try {
        const result = await this.deps.syncClusterRepos();
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "repo_sync_failed" });
      }
      return true;
    }

    return false;
  }
}

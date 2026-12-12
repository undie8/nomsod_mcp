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
  :root {
    color-scheme: light dark;
    --bg: #fafafa;
    --surface: #ffffff;
    --subtle: #f4f4f5;
    --hover: #f4f4f5;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --text: #09090b;
    --text-2: #52525b;
    --text-3: #71717a;
    --ok: #16a34a;
    --warn: #d97706;
    --err: #dc2626;
    --done-bg: #f0fdf4;
    --done-border: #bbf7d0;
    --done-fg: #15803d;
    --done-hover: #dcfce7;
    --inv-bg: #18181b;
    --inv-fg: #fafafa;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #09090b;
      --surface: #111113;
      --subtle: #18181b;
      --hover: #18181b;
      --border: #27272a;
      --border-strong: #3f3f46;
      --text: #fafafa;
      --text-2: #a1a1aa;
      --text-3: #71717a;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #f87171;
      --done-bg: #0b2417;
      --done-border: #194d33;
      --done-fg: #86efac;
      --done-hover: #103321;
      --inv-bg: #fafafa;
      --inv-fg: #09090b;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    background: var(--bg);
    color: var(--text);
    line-height: 1.4;
    -webkit-font-smoothing: antialiased;
  }
  button, input { font: inherit; color: inherit; }
  button {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 9px;
    font-size: 12px;
    cursor: pointer;
    line-height: 1.2;
    transition: background .12s ease, border-color .12s ease;
  }
  button:hover { background: var(--hover); border-color: var(--border-strong); }
  button:disabled { opacity: 0.5; cursor: wait; }
  .btn-primary { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); font-weight: 500; }
  .btn-primary:hover { opacity: 0.88; background: var(--inv-bg); border-color: var(--inv-bg); }
  .btn-ghost { background: transparent; border-color: transparent; color: var(--text-2); }
  .btn-ghost:hover { background: var(--subtle); color: var(--text); border-color: transparent; }

  /* Sticky compact header */
  header {
    position: sticky; top: 0; z-index: 20;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }
  .head-inner {
    max-width: 980px; margin: 0 auto; padding: 0 14px; height: 44px;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .brand h1 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; }
  .ver { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
  .status-chip {
    display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--text-2); white-space: nowrap;
    background: transparent; border: 1px solid transparent; padding: 2px 7px; border-radius: 999px; cursor: pointer;
  }
  .status-chip:hover { border-color: var(--border); background: var(--subtle); color: var(--text); }
  .status-chip:focus-visible { outline: 2px solid var(--border-strong); outline-offset: 1px; }
  .status-chip.warn { border-color: var(--warn); color: var(--warn); }
  .dot { width: 6px; height: 6px; border-radius: 999px; background: var(--text-3); flex-shrink: 0; }
  .dot.ok { background: var(--ok); }
  .dot.warn { background: var(--warn); }
  .dot.err { background: var(--err); }
  .head-right { display: flex; align-items: center; gap: 6px; }
  .email { font-size: 12px; color: var(--text-3); max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @media (max-width: 560px) { .email { display: none; } }
  @media (max-width: 480px) { .ver { display: none; } }

  main { max-width: 980px; margin: 0 auto; padding: 12px 14px 40px; display: grid; gap: 10px; }

  /* Alert strip (hidden when healthy) */
  .alert-bar {
    display: none; padding: 7px 10px; border-radius: 7px; font-size: 12px;
    border: 1px solid var(--warn); color: var(--warn); background: var(--surface);
  }
  .alert-bar.show { display: block; }

  /* Compact overview bar: 2 cols on PC, stacked on mobile */
  .overview-bar {
    display: grid; grid-template-columns: 1fr auto; gap: 8px; align-items: center;
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
  }
  @media (max-width: 720px) { .overview-bar { grid-template-columns: 1fr; } }
  .nodes-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .node-chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px;
    border-radius: 6px; border: 1px solid var(--border); background: var(--bg);
    font-size: 12px; cursor: pointer;
  }
  .node-chip:hover { border-color: var(--border-strong); background: var(--subtle); }
  .node-chip .mono { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
  .stats-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  .stat-btn {
    display: inline-flex; align-items: baseline; gap: 5px; padding: 4px 8px;
    border-radius: 6px; border: 1px solid transparent; background: transparent; font-size: 12px;
  }
  .stat-btn:hover { background: var(--subtle); border-color: var(--border); }
  .stat-btn .k { color: var(--text-3); font-size: 11.5px; }
  .stat-btn .v { font-family: var(--mono); font-weight: 600; font-size: 12px; color: var(--text); }

  /* Quick MCP copy strip */
  .mcp-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px;
  }
  .mcp-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
  .mcp-label { font-size: 11px; font-weight: 600; color: var(--text-3); text-transform: uppercase; letter-spacing: 0.04em; flex-shrink: 0; }
  .mcp-url { font-family: var(--mono); font-size: 12px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mcp-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

  /* Workspace panel */
  .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
  .toolbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; border-bottom: 1px solid var(--border);
  }
  .tabs { display: flex; align-items: center; gap: 2px; background: var(--subtle); padding: 2px; border-radius: 7px; }
  .tab {
    background: transparent; border: 0; border-radius: 5px; padding: 4px 9px;
    font-size: 12px; color: var(--text-2); font-weight: 500;
  }
  .tab:hover { color: var(--text); background: transparent; }
  .tab.active { background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.06); }
  .search {
    background: var(--bg); border: 1px solid var(--border); border-radius: 6px;
    padding: 5px 9px; font-size: 12px; width: 220px; outline: none;
  }
  .search:focus { border-color: var(--border-strong); }
  @media (max-width: 640px) {
    .toolbar { flex-direction: column; align-items: stretch; }
    .tabs { width: 100%; display: flex; flex-wrap: wrap; gap: 2px; }
    .tab { flex: 1 1 auto; text-align: center; padding: 5px 6px; font-size: 11px; }
    .search { width: 100%; }
  }
  .act-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg);
  }
  .act-pills { display: flex; gap: 4px; }
  .act-pill { padding: 3px 8px; font-size: 11px; border-radius: 5px; }
  .act-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }
  .sync-grid { display: grid; gap: 6px; }
  .sync-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px;
    padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg); font-size: 12px;
  }
  .sync-err { color: var(--err); word-break: break-word; }
  .activity-bar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
    padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg);
  }
  .filter-pill {
    padding: 3px 9px; font-size: 11px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--surface); color: var(--text-2);
  }
  .filter-pill:hover { border-color: var(--border-strong); color: var(--text); }
  .filter-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }
  .install-wrap { padding: 12px; display: grid; gap: 14px; min-width: 0; }
  .install-group { display: grid; gap: 8px; min-width: 0; }
  .install-group-title { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .install-card { padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); }
  .install-desc { font-size: 12px; color: var(--text-3); }
  .btn-danger { background: transparent; border-color: var(--err); color: var(--err); padding: 3px 8px; font-size: 11px; }
  .btn-danger:hover { background: var(--subtle); }

  /* Compact list rows */
  .list { display: grid; }
  .item {
    padding: 9px 12px; border-bottom: 1px solid var(--border); cursor: pointer;
    transition: background .1s ease;
  }
  .item:last-child { border-bottom: 0; }
  .item:hover { background: var(--hover); }
  .item-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .item-title-wrap { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
  .item-title { font-weight: 500; font-size: 13px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .item-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  @media (max-width: 640px) {
    .item-top { flex-wrap: wrap; }
    .item-title { white-space: normal; line-height: 1.3; }
    .item-right { flex-wrap: wrap; }
  }
  .item-desc {
    font-size: 12px; color: var(--text-2); margin-top: 3px;
    display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden;
  }
  @media (max-width: 640px) { .item-desc { -webkit-line-clamp: 2; } }
  .item-foot {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px;
    margin-top: 5px; font-size: 11px; color: var(--text-3);
  }
  .mono-meta { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
  .tags { display: flex; flex-wrap: wrap; gap: 4px; }
  .tag {
    font-size: 10.5px; padding: 1px 6px; border-radius: 4px;
    background: var(--subtle); color: var(--text-2); border: 1px solid var(--border);
  }
  .status-btn { padding: 3px 8px; font-size: 11px; border-radius: 5px; font-weight: 500; }
  .status-btn-done { background: var(--done-bg); border-color: var(--done-border); color: var(--done-fg); }
  .status-btn-done:hover { background: var(--done-hover); border-color: var(--done-border); }
  .status-btn-reopen { background: transparent; border-color: var(--border); color: var(--text-3); }
  .status-btn-reopen:hover { background: var(--subtle); border-color: var(--border-strong); color: var(--text); }
  .empty { padding: 20px 12px; text-align: center; color: var(--text-3); font-size: 12px; }

  /* Install & Links view */
  .links-wrap { padding: 12px; display: grid; gap: 14px; min-width: 0; }
  .link-group { min-width: 0; }
  .link-group h3 { margin: 0 0 6px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .link-rows { display: grid; gap: 6px; min-width: 0; }
  .link-rows > * { min-width: 0; }
  .link-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;
    padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg);
  }
  .link-row button { flex-shrink: 0; white-space: nowrap; }
  .link-info { min-width: 0; flex: 1; overflow: hidden; }
  .link-name { font-size: 12px; font-weight: 500; color: var(--text); }
  .link-val { font-family: var(--mono); font-size: 11px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @media (max-width: 520px) {
    .link-row.stack-mobile { flex-direction: column; align-items: stretch; }
    .link-row.stack-mobile button { width: 100%; }
  }
  .enroll-box {
    margin-top: 6px; padding: 8px 10px; border-radius: 7px;
    border: 1px solid var(--border); background: var(--subtle);
    font-family: var(--mono); font-size: 11.5px; color: var(--text);
    word-break: break-all; white-space: pre-wrap; display: none;
  }
  .enroll-box.show { display: block; }

  /* Detail Modal (centered on PC, bottom sheet on mobile) */
  .modal-backdrop {
    position: fixed; inset: 0; z-index: 50; background: rgba(0,0,0,0.48);
    display: none; align-items: center; justify-content: center; padding: 16px;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    width: 100%; max-width: 660px; max-height: 85vh;
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    display: flex; flex-direction: column; overflow: hidden;
  }
  @media (max-width: 640px) {
    .modal-backdrop { align-items: flex-end; padding: 0; }
    .modal { max-width: 100%; max-height: 88vh; border-radius: 12px 12px 0 0; border-bottom: 0; }
    .modal-head { flex-wrap: wrap; }
    .modal-actions { flex-wrap: wrap; }
  }
  .modal-head {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    padding: 12px 14px; border-bottom: 1px solid var(--border);
  }
  .modal-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; }
  .modal-sub { font-size: 11.5px; color: var(--text-3); font-family: var(--mono); margin-top: 3px; }
  .modal-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .modal-body { padding: 14px; overflow-y: auto; display: grid; gap: 12px; }
  .sec-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); margin-bottom: 4px; }
  .sec-text { font-size: 12.5px; color: var(--text); white-space: pre-wrap; word-break: break-word; }
  .sec-pre {
    margin: 0; padding: 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg);
    font-family: var(--mono); font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word;
    overflow-x: auto; color: var(--text);
  }
  .sec-list { margin: 0; padding-left: 16px; display: grid; gap: 3px; font-size: 12.5px; color: var(--text); }
  .cp-list { display: grid; gap: 6px; }
  .cp-item { padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); }
  .cp-meta { font-family: var(--mono); font-size: 11px; color: var(--text-3); margin-bottom: 3px; }
  .file-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
  .file-pill { font-family: var(--mono); font-size: 11px; padding: 3px 8px; }
  .file-pill.active { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }

  /* Minimal Toast */
  .toast {
    position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%) translateY(12px);
    opacity: 0; pointer-events: none; transition: opacity .15s ease, transform .15s ease; z-index: 80;
    display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-radius: 8px;
    background: var(--inv-bg); color: var(--inv-fg); font-size: 12px; max-width: calc(100vw - 24px);
  }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); pointer-events: auto; }
  .toast button { background: transparent; color: var(--inv-fg); border: 1px solid currentColor; padding: 2px 8px; font-size: 11px; opacity: 0.9; }

  /* Monochrome Confirm / Prompt Dialog (above detail modal) */
  .dialog-backdrop {
    position: fixed; inset: 0; z-index: 65; background: rgba(0,0,0,0.56);
    display: none; align-items: center; justify-content: center; padding: 16px;
  }
  .dialog-backdrop.open { display: flex; }
  .dialog-card {
    width: 100%; max-width: 420px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 10px; overflow: hidden; display: flex; flex-direction: column;
  }
  .dialog-head { padding: 12px 14px 8px; }
  .dialog-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
  .dialog-msg { margin: 6px 0 0; font-size: 12.5px; color: var(--text-2); line-height: 1.45; white-space: pre-wrap; }
  .dialog-input-wrap { padding: 4px 14px 10px; }
  .dialog-input {
    width: 100%; padding: 7px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 13px; font-family: inherit;
  }
  .dialog-input:focus { outline: none; border-color: var(--text-2); }
  .dialog-foot {
    display: flex; justify-content: flex-end; gap: 8px; padding: 10px 14px;
    border-top: 1px solid var(--border); background: var(--subtle);
  }
  .btn-primary { background: var(--inv-bg); color: var(--inv-fg); border-color: var(--inv-bg); }
  .btn-primary:hover { opacity: 0.9; }

  /* Command Palette (Cmd+K / /) */
  .cmd-trigger { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; font-size: 12px; }
  .cmd-kbd {
    font-family: var(--mono); font-size: 10.5px; padding: 1px 4px; border-radius: 4px;
    border: 1px solid var(--border); color: var(--text-3); background: var(--bg);
  }
  .cmd-backdrop {
    position: fixed; inset: 0; z-index: 60; background: rgba(0,0,0,0.48);
    display: none; align-items: flex-start; justify-content: center; padding: 12vh 16px 16px;
  }
  .cmd-backdrop.open { display: flex; }
  .cmd-card {
    width: 100%; max-width: 560px; max-height: 70vh; background: var(--surface);
    border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
    display: flex; flex-direction: column;
  }
  .cmd-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }
  .cmd-input {
    flex: 1; border: 0; background: transparent; color: var(--text); font-size: 13.5px;
    font-family: inherit; outline: none;
  }
  .cmd-list { overflow-y: auto; max-height: 52vh; padding: 6px; display: grid; gap: 2px; }
  .cmd-item {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%;
    text-align: left; padding: 7px 10px; border-radius: 6px; border: 1px solid transparent;
    background: transparent; color: var(--text); font-size: 12.5px; cursor: pointer;
  }
  .cmd-item:hover, .cmd-item.active { background: var(--subtle); border-color: var(--border); }
  .cmd-item-sub { font-size: 11px; color: var(--text-3); font-family: var(--mono); white-space: nowrap; }
  .cmd-foot {
    display: flex; align-items: center; justify-content: space-between; padding: 6px 12px;
    border-top: 1px solid var(--border); font-size: 11px; color: var(--text-3); background: var(--subtle);
  }
  .cockpit-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 6px; }
  .cockpit-stat { padding: 7px 9px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); }
  .cockpit-stat .k { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
  .cockpit-stat .v { font-family: var(--mono); font-size: 12px; color: var(--text); margin-top: 2px; }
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
let currentTab = "sessions";
let lastData = null;
let activityData = null;
let backupsData = null;
let activityMode = "all"; // "all" | "errors" | "backups"
let deviceFilter = "all"; // "all" | "online" | "offline"
let integrationFilter = "all"; // "all" | "mcp" | "relay"
const busySessions = new Set();
let activeModalSessionId = null;
let toastTimer = null;
let lastEnroll = { windows: null, macos: null };
let lastSupportInvite = null;
let sshFormState = { label: "", host: "", username: "", port: "22", platform: "linux", viaNode: "" };
let lastSshRegistered = null;
let lastSupportLabel = "";
let lastSupportMode = "permanent";
let deferredListRender = false;
let overviewSeq = 0;
let overviewInFlight = false;
let lastOverviewOkAt = 0;
let focusoutTimer = null;
let dialogResolve = null;
let dialogIsPrompt = false;
let cmdItems = [];
let cmdActiveIdx = 0;

function isFormControlFocusedInList() {
  const box = document.getElementById("listContainer");
  const active = document.activeElement;
  if (!box || !active || !box.contains(active)) return false;
  const tag = (active.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(active.isContentEditable);
}

function closeDialog(result) {
  const bd = document.getElementById("dialogBackdrop");
  bd.classList.remove("open");
  const resolve = dialogResolve;
  dialogResolve = null;
  dialogIsPrompt = false;
  if (resolve) resolve(result);
}

function showConfirmDialog(opts) {
  if (dialogResolve) closeDialog(dialogIsPrompt ? null : false);
  return new Promise((resolve) => {
    dialogResolve = resolve;
    dialogIsPrompt = false;
    document.getElementById("dialogTitle").textContent = opts.title || "Confirm";
    document.getElementById("dialogMsg").textContent = opts.message || "";
    document.getElementById("dialogInputWrap").style.display = "none";
    const okBtn = document.getElementById("dialogConfirmBtn");
    okBtn.textContent = opts.confirmLabel || "Confirm";
    document.getElementById("dialogBackdrop").classList.add("open");
    okBtn.focus();
  });
}

function showPromptDialog(opts) {
  if (dialogResolve) closeDialog(dialogIsPrompt ? null : false);
  return new Promise((resolve) => {
    dialogResolve = resolve;
    dialogIsPrompt = true;
    document.getElementById("dialogTitle").textContent = opts.title || "Input";
    document.getElementById("dialogMsg").textContent = opts.message || "";
    const wrap = document.getElementById("dialogInputWrap");
    const inp = document.getElementById("dialogInput");
    wrap.style.display = "block";
    inp.value = opts.defaultValue || "";
    inp.placeholder = opts.placeholder || "";
    document.getElementById("dialogConfirmBtn").textContent = opts.confirmLabel || "Save";
    document.getElementById("dialogBackdrop").classList.add("open");
    inp.focus();
    inp.select();
  });
}

function buildCommandItems() {
  const items = [
    { label: "Switch to Sessions", sub: "Tab", run: () => switchTab("sessions") },
    { label: "Switch to Devices", sub: "Tab", run: () => switchTab("devices") },
    { label: "Switch to Memories", sub: "Tab", run: () => switchTab("memories") },
    { label: "Switch to Profile & Skills", sub: "Tab", run: () => switchTab("skills") },
    { label: "Switch to Integrations", sub: "Tab", run: () => switchTab("integrations") },
    { label: "Switch to Activity & Backups", sub: "Tab", run: () => switchTab("activity") },
    { label: "Switch to Install & MCP URLs", sub: "Tab", run: () => switchTab("install") },
    { label: "Cluster Sync & Release Cockpit", sub: "Action", run: () => { void openClusterSyncModal(); } },
    { label: "Refresh Cluster Overview", sub: "Action", run: () => { void loadOverview(); } },
    { label: "Copy MCP Endpoint URL", sub: "Action", run: () => { const base = (lastData && lastData.publicBaseUrl) || location.origin; void copyText(base + "/mcp", "MCP URL"); } },
    { label: "Open Global Policy (AGENTS.md)", sub: "Profile", run: () => { void openPolicyModal(); } }
  ];
  if (lastData) {
    for (const d of (lastData.deviceInventory || lastData.devices || []).slice(0, 20)) {
      items.push({
        label: d.displayName || d.deviceId,
        sub: "Device · " + (d.online ? "ONLINE" : "OFFLINE"),
        run: () => openDeviceModal(d)
      });
    }
    for (const s of (lastData.sessions || []).slice(0, 20)) {
      items.push({
        label: s.title || s.sessionId,
        sub: "Session · " + (s.status || "active"),
        run: () => { void openSessionModal(s.sessionId); }
      });
    }
    for (const m of (lastData.memories || []).slice(0, 20)) {
      items.push({
        label: m.title || m.memoryId,
        sub: "Memory · " + (m.category || "note"),
        run: () => { void openMemoryModal(m.memoryId); }
      });
    }
    for (const sk of (lastData.skills || []).slice(0, 20)) {
      items.push({
        label: sk.name,
        sub: "Skill",
        run: () => { void openSkillModal(sk.name); }
      });
    }
  }
  return items;
}

function renderCommandList() {
  const q = (document.getElementById("cmdInput").value || "").trim().toLowerCase();
  const all = buildCommandItems();
  cmdItems = q
    ? all.filter(it => it.label.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q))
    : all.slice(0, 14);
  if (cmdActiveIdx >= cmdItems.length) cmdActiveIdx = 0;
  const listEl = document.getElementById("cmdList");
  listEl.innerHTML = "";
  if (cmdItems.length === 0) {
    listEl.appendChild(el("div", "empty", "No matching commands or items."));
    return;
  }
  cmdItems.forEach((it, idx) => {
    const btn = el("button", "cmd-item" + (idx === cmdActiveIdx ? " active" : ""));
    btn.type = "button";
    btn.appendChild(el("span", "", it.label));
    btn.appendChild(el("span", "cmd-item-sub", it.sub));
    btn.addEventListener("mouseenter", () => { cmdActiveIdx = idx; updateCommandHighlight(); });
    btn.addEventListener("click", () => { closeCommandPalette(); closeModal(); it.run(); });
    listEl.appendChild(btn);
  });
}

function updateCommandHighlight() {
  const btns = document.querySelectorAll("#cmdList .cmd-item");
  btns.forEach((b, i) => {
    b.classList.toggle("active", i === cmdActiveIdx);
    if (i === cmdActiveIdx) b.scrollIntoView({ block: "nearest" });
  });
}

function openCommandPalette() {
  cmdActiveIdx = 0;
  const inp = document.getElementById("cmdInput");
  inp.value = "";
  document.getElementById("cmdBackdrop").classList.add("open");
  renderCommandList();
  inp.focus();
}

function closeCommandPalette() {
  document.getElementById("cmdBackdrop").classList.remove("open");
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fmtTime(ms) {
  if (!ms) return "-";
  try { return new Date(ms).toLocaleString(); } catch { return "-"; }
}

function fmtShortTime(ms) {
  if (!ms) return "-";
  try {
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch { return "-"; }
}

function fmtRelativeTime(isoOrMs) {
  if (!isoOrMs) return "never";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return "-";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + "m ago";
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + "h ago";
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return diffDay + "d ago";
  return Math.floor(diffDay / 30) + "mo ago";
}

function showToast(message, undoFn) {
  const toast = document.getElementById("toast");
  toast.innerHTML = "";
  toast.appendChild(el("span", "", message));
  if (typeof undoFn === "function") {
    const btn = el("button", "", "Undo");
    btn.type = "button";
    btn.addEventListener("click", () => {
      toast.classList.remove("show");
      clearTimeout(toastTimer);
      undoFn();
    });
    toast.appendChild(btn);
  }
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 5500);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("Copied " + (label || "to clipboard"));
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); showToast("Copied " + (label || "to clipboard")); }
    catch { showToast("Copy failed"); }
    document.body.removeChild(ta);
  }
}

function switchTab(tab) {
  clearTimeout(focusoutTimer);
  deferredListRender = false;
  currentTab = tab;
  for (const b of document.querySelectorAll(".tab")) {
    b.classList.toggle("active", b.dataset.tab === tab);
  }
  document.getElementById("searchBox").style.display = tab === "install" ? "none" : "";
  if (tab === "activity") {
    if (activityMode === "backups") void loadBackups();
    else void loadActivity();
    return;
  }
  renderList();
}

function openModal(title, sub, actions, bodyNodes) {
  document.getElementById("modalTitle").textContent = title || "";
  document.getElementById("modalSub").textContent = sub || "";
  const actEl = document.getElementById("modalActions");
  actEl.innerHTML = "";
  for (const a of actions || []) actEl.appendChild(a);
  const closeBtn = el("button", "btn-ghost", "Close");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", closeModal);
  actEl.appendChild(closeBtn);
  const bodyEl = document.getElementById("modalBody");
  bodyEl.innerHTML = "";
  for (const n of bodyNodes || []) bodyEl.appendChild(n);
  document.getElementById("modalBackdrop").classList.add("open");
}

function closeModal() {
  activeModalSessionId = null;
  document.getElementById("modalBackdrop").classList.remove("open");
}

async function setSessionStatus(sessionId, title, nextStatus, isUndo) {
  if (busySessions.has(sessionId)) return;
  busySessions.add(sessionId);
  renderList();
  try {
    const res = await fetch("/dashboard/api/session/status", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionId, status: nextStatus })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Error: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    if (activeModalSessionId === sessionId) {
      void openSessionModal(sessionId);
    }
    const shortTitle = title.length > 32 ? title.slice(0, 32) + "..." : title;
    const prevStatus = nextStatus === "done" ? "active" : "done";
    showToast(
      (nextStatus === "done" ? "Done: " : "Active: ") + shortTitle,
      isUndo ? undefined : () => { void setSessionStatus(sessionId, title, prevStatus, true); }
    );
  } catch {
    showToast("Network error");
  } finally {
    busySessions.delete(sessionId);
    renderList();
  }
}

async function openSessionModal(sessionId) {
  activeModalSessionId = sessionId;
  openModal("Loading...", sessionId, [], [el("div", "empty", "Loading session...")]);
  try {
    const res = await fetch("/dashboard/api/session?id=" + encodeURIComponent(sessionId) + "&mode=full", {
      credentials: "same-origin"
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.found || !data.session) {
      openModal("Not found", sessionId, [], [el("div", "empty", "Session not found.")]);
      return;
    }
    const s = data.session;
    const toggleBtn = el(
      "button",
      s.status === "active" ? "status-btn-done" : "status-btn-reopen",
      s.status === "active" ? "Mark Done" : "Reopen"
    );
    toggleBtn.type = "button";
    toggleBtn.addEventListener("click", () => {
      void setSessionStatus(s.sessionId, s.title, s.status === "active" ? "done" : "active", false);
    });

    const nodes = [];
    if (s.summary) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Summary"));
      sec.appendChild(el("div", "sec-text", s.summary));
      nodes.push(sec);
    }
    if (s.currentState) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Current State"));
      sec.appendChild(el("div", "sec-text", s.currentState));
      nodes.push(sec);
    }
    if (s.nextSteps && s.nextSteps.length) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Next Steps"));
      const ul = el("ul", "sec-list");
      for (const x of s.nextSteps) ul.appendChild(el("li", "", x));
      sec.appendChild(ul);
      nodes.push(sec);
    }
    if (s.decisions && s.decisions.length) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Decisions"));
      const ul = el("ul", "sec-list");
      for (const x of s.decisions) ul.appendChild(el("li", "", x));
      sec.appendChild(ul);
      nodes.push(sec);
    }
    if ((s.tags && s.tags.length) || (s.relatedRepos && s.relatedRepos.length) || (s.devices && s.devices.length)) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Metadata"));
      const tg = el("div", "tags");
      for (const t of s.tags || []) tg.appendChild(el("span", "tag", "#" + t));
      for (const d of s.devices || []) tg.appendChild(el("span", "tag", "device:" + d));
      for (const r of s.relatedRepos || []) tg.appendChild(el("span", "tag", r));
      sec.appendChild(tg);
      nodes.push(sec);
    }
    if (s.checkpoints && s.checkpoints.length) {
      const sec = el("div");
      sec.appendChild(el("div", "sec-label", "Checkpoints (" + s.checkpoints.length + ")"));
      const list = el("div", "cp-list");
      for (const cp of [...s.checkpoints].reverse()) {
        const c = el("div", "cp-item");
        c.appendChild(el("div", "cp-meta", fmtTime(cp.atMs) + " · " + cp.nodeName));
        c.appendChild(el("div", "sec-text", cp.note));
        list.appendChild(c);
      }
      sec.appendChild(list);
      nodes.push(sec);
    }
    openModal(
      s.title,
      s.status.toUpperCase() + " · " + s.originNode + " · Updated " + fmtTime(s.updatedAtMs),
      [toggleBtn],
      nodes.length ? nodes : [el("div", "empty", "No additional details.")]
    );
  } catch {
    openModal("Error", sessionId, [], [el("div", "empty", "Failed to load session.")]);
  }
}

async function openMemoryModal(memoryId) {
  activeModalSessionId = null;
  openModal("Loading...", memoryId, [], [el("div", "empty", "Loading memory...")]);
  try {
    const res = await fetch("/dashboard/api/memory?id=" + encodeURIComponent(memoryId), {
      credentials: "same-origin"
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.found || !data.memory) {
      openModal("Not found", memoryId, [], [el("div", "empty", "Memory not found.")]);
      return;
    }
    const m = data.memory;
    const rev = m.revision || "1.0";
    const copyBtn = el("button", "", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => { void copyText(m.content || "", "memory"); });
    const nodes = [];
    if (m.tags && m.tags.length) {
      const tg = el("div", "tags");
      for (const t of m.tags) tg.appendChild(el("span", "tag", t));
      nodes.push(tg);
    }
    if (m.changeNote) {
      nodes.push(el("div", "mono-meta", "Change note: " + m.changeNote));
    }
    nodes.push(el("pre", "sec-pre", m.content || ""));
    const hist = Array.isArray(m.history) ? m.history : [];
    if (hist.length > 0) {
      const details = document.createElement("details");
      details.style.marginTop = "14px";
      const summary = document.createElement("summary");
      summary.className = "mono-meta";
      summary.style.cursor = "pointer";
      summary.textContent = "Revision history (" + hist.length + " previous)";
      details.appendChild(summary);
      for (const h of hist) {
        const revBox = document.createElement("details");
        revBox.style.marginTop = "8px";
        revBox.style.padding = "8px 10px";
        revBox.style.border = "1px solid var(--border)";
        revBox.style.borderRadius = "6px";
        const revSum = document.createElement("summary");
        revSum.className = "mono-meta";
        revSum.style.cursor = "pointer";
        revSum.style.wordBreak = "break-word";
        revSum.textContent =
          "v" + (h.revision || "1.0") +
          " · " + fmtTime(h.updatedAtMs) +
          " · " + (h.originNode || "node") +
          (h.changeNote ? " · " + h.changeNote : "");
        revBox.appendChild(revSum);
        const revTop = el("div", "item-top");
        revTop.style.marginTop = "8px";
        const revTitleWrap = el("div", "item-title-wrap");
        revTitleWrap.appendChild(el("div", "item-title", h.title || m.title));
        revTop.appendChild(revTitleWrap);
        const revCopy = el("button", "", "Copy v" + (h.revision || "1.0"));
        revCopy.type = "button";
        revCopy.style.flexShrink = "0";
        revCopy.style.whiteSpace = "nowrap";
        revCopy.addEventListener("click", ev => {
          ev.stopPropagation();
          void copyText(h.content || "", "memory v" + (h.revision || "1.0"));
        });
        revTop.appendChild(revCopy);
        revBox.appendChild(revTop);
        const revTags = el("div", "tags");
        revTags.style.marginTop = "6px";
        if (h.category) revTags.appendChild(el("span", "tag", h.category));
        if (Array.isArray(h.tags)) {
          for (const ht of h.tags) revTags.appendChild(el("span", "tag", ht));
        }
        if (revTags.childNodes.length) revBox.appendChild(revTags);
        revBox.appendChild(el("pre", "sec-pre", h.content || ""));
        details.appendChild(revBox);
      }
      nodes.push(details);
    }
    openModal(
      m.title,
      "v" + rev + " · " + m.category + " · " + m.memoryId + " · " + m.originNode + " · " + fmtTime(m.updatedAtMs),
      [copyBtn],
      nodes
    );
  } catch {
    openModal("Error", memoryId, [], [el("div", "empty", "Failed to load memory.")]);
  }
}

async function openPolicyModal() {
  activeModalSessionId = null;
  openModal("AGENTS.md", "Global Policy", [], [el("div", "empty", "Loading AGENTS.md...")]);
  try {
    const res = await fetch("/dashboard/api/policy", { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.exists) {
      openModal("AGENTS.md", "Global Policy", [], [el("div", "empty", "Global AGENTS.md has not been created yet.")]);
      return;
    }
    const copyBtn = el("button", "", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => { void copyText(data.content || "", "AGENTS.md"); });
    openModal(
      "AGENTS.md",
      "Global Policy · " + (data.bytes || 0) + " bytes",
      [copyBtn],
      [el("pre", "sec-pre", data.content || "")]
    );
  } catch {
    openModal("Error", "AGENTS.md", [], [el("div", "empty", "Failed to load AGENTS.md.")]);
  }
}

function openUpstreamMcpModal(m) {
  activeModalSessionId = null;
  const toggleBtn = el(
    "button",
    m.enabled ? "status-btn-reopen" : "status-btn-done",
    m.enabled ? "Disable" : "Enable"
  );
  toggleBtn.type = "button";
  toggleBtn.addEventListener("click", () => { void toggleUpstreamMcp(m.id, !m.enabled); closeModal(); });
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Configuration"));
  const lines = [
    "ID: " + m.id,
    "Transport: " + m.transport,
    "Status: " + (m.enabled ? "ENABLED" : "DISABLED"),
    "Origin Node: " + (m.originNode || "-"),
    "Updated: " + fmtTime(m.updatedAtMs)
  ];
  if (m.transport === "stdio") {
    lines.push("Command: " + (m.command || "-") + (m.args && m.args.length ? " " + m.args.join(" ") : ""));
    if (m.idleTimeoutMs) lines.push("Idle Timeout: " + Math.round(m.idleTimeoutMs / 60000) + " min");
  } else {
    lines.push("URL: " + (m.url || "-"));
  }
  meta.appendChild(el("div", "sec-text", lines.join("\\n")));
  nodes.push(meta);
  if (m.description) {
    const ds = el("div");
    ds.appendChild(el("div", "sec-label", "Description"));
    ds.appendChild(el("div", "sec-text", m.description));
    nodes.push(ds);
  }
  const mapObj = m.transport === "stdio" ? m.env : m.headers;
  if (mapObj && Object.keys(mapObj).length) {
    const es = el("div");
    es.appendChild(el("div", "sec-label", m.transport === "stdio" ? "Env Placeholders" : "Header Placeholders"));
    es.appendChild(el("pre", "sec-pre", JSON.stringify(mapObj, null, 2)));
    nodes.push(es);
  }
  openModal(m.name || m.id, m.transport.toUpperCase() + " MCP · " + (m.enabled ? "ENABLED" : "DISABLED"), [toggleBtn], nodes);
}

async function toggleUpstreamMcp(id, enabled) {
  try {
    const res = await fetch("/dashboard/api/upstream-mcp/toggle", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id, enabled })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Toggle failed: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    showToast((enabled ? "Enabled " : "Disabled ") + id);
  } catch {
    showToast("Network error");
  }
}

function openRelayModal(r) {
  activeModalSessionId = null;
  const toggleBtn = el(
    "button",
    r.enabled ? "status-btn-reopen" : "status-btn-done",
    r.enabled ? "Disable" : "Enable"
  );
  toggleBtn.type = "button";
  toggleBtn.addEventListener("click", () => { void toggleRelay(r.id, !r.enabled); closeModal(); });
  const testBtn = el("button", "", "Test");
  testBtn.type = "button";
  testBtn.addEventListener("click", () => { void testRelayChannel(r.id); });
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Configuration"));
  const lines = [
    "ID: " + r.id,
    "Provider: " + r.provider,
    "Status: " + (r.enabled ? "ENABLED" : "DISABLED"),
    "Events: " + ((r.events && r.events.length) ? r.events.join(", ") : "manual only"),
    "Deliveries: " + (r.delivery ? r.delivery.deliveryCount : 0),
    "Last Delivered: " + (r.delivery && r.delivery.lastDeliveredAtMs ? fmtTime(r.delivery.lastDeliveredAtMs) : "-"),
    "Last Error: " + (r.delivery && r.delivery.lastError ? r.delivery.lastError : "none"),
    "Origin Node: " + (r.originNode || "-"),
    "Updated: " + fmtTime(r.updatedAtMs)
  ];
  meta.appendChild(el("div", "sec-text", lines.join("\\n")));
  nodes.push(meta);
  if (r.description) {
    const ds = el("div");
    ds.appendChild(el("div", "sec-label", "Description"));
    ds.appendChild(el("div", "sec-text", r.description));
    nodes.push(ds);
  }
  if (r.config && Object.keys(r.config).length) {
    const cs = el("div");
    cs.appendChild(el("div", "sec-label", "Channel Config (Placeholders)"));
    cs.appendChild(el("pre", "sec-pre", JSON.stringify(r.config, null, 2)));
    nodes.push(cs);
  }
  openModal(r.name || r.id, "RELAY · " + r.provider.toUpperCase() + " · " + (r.enabled ? "ENABLED" : "DISABLED"), [testBtn, toggleBtn], nodes);
}

async function toggleRelay(id, enabled) {
  try {
    const res = await fetch("/dashboard/api/relay/toggle", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id, enabled })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Toggle failed: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    showToast((enabled ? "Enabled relay " : "Disabled relay ") + id);
  } catch {
    showToast("Network error");
  }
}

async function testRelayChannel(id) {
  try {
    const res = await fetch("/dashboard/api/relay/test", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ id })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Test failed: " + (body.error || res.status));
      return;
    }
    await loadOverview();
    showToast("Test sent to " + id);
  } catch {
    showToast("Network error");
  }
}

async function openSkillModal(skillName, fileName) {
  activeModalSessionId = null;
  openModal(skillName, fileName || "SKILL.md", [], [el("div", "empty", "Loading skill...")]);
  try {
    const qs = "name=" + encodeURIComponent(skillName) + (fileName ? "&file=" + encodeURIComponent(fileName) : "");
    const res = await fetch("/dashboard/api/skill?" + qs, { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    if (!data.exists) {
      openModal("Not found", skillName, [], [el("div", "empty", "Skill not found.")]);
      return;
    }
    const copyBtn = el("button", "", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => { void copyText(data.content || "", skillName); });
    const nodes = [];
    if (data.files && data.files.length > 1) {
      const pills = el("div", "file-pills");
      for (const f of data.files) {
        const b = el("button", "file-pill" + (f === data.file ? " active" : ""), f);
        b.type = "button";
        b.addEventListener("click", () => { void openSkillModal(skillName, f); });
        pills.appendChild(b);
      }
      nodes.push(pills);
    }
    nodes.push(el("pre", "sec-pre", data.content || ""));
    openModal(skillName, (data.file || "SKILL.md") + " · " + (data.bytes || 0) + " bytes", [copyBtn], nodes);
  } catch {
    openModal("Error", skillName, [], [el("div", "empty", "Failed to load skill.")]);
  }
}

function openDeviceModal(d) {
  activeModalSessionId = null;
  const roleLabel = d.category === "cluster"
    ? "Cluster Node (Hub)"
    : d.category === "support"
      ? "Remote Support"
      : d.category === "ssh"
        ? "SSH Target (Agentless)"
        : "Agent Computer";
  const lines = [
    "Role: " + roleLabel,
    d.deviceId ? ("Device ID: " + d.deviceId) : null,
    d.hostname && d.hostname !== d.displayName ? ("Hostname: " + d.hostname) : null,
    d.sshHost ? ("SSH Endpoint: " + (d.sshUsername || "?") + "@" + d.sshHost + ":" + (d.sshPort || 22)) : null,
    d.sshViaNode ? ("Via Node: " + d.sshViaNode) : null,
    d.sshLastError ? ("Last Error: " + d.sshLastError) : null,
    d.sshMeshDeviceId
      ? ("SSH Mesh: " + (d.sshMeshRevoked ? "Revoked" : ((d.sshMeshUser ? d.sshMeshUser + "@" : "") + (d.sshMeshIp || "-") + ":" + (d.sshMeshPort || 22))))
      : null,
    "Platform: " + (d.platform || "unknown") + " / " + (d.arch || "unknown"),
    d.version && d.category !== "ssh" ? ("Version: " + (/^\d/.test(d.version) ? "v" : "") + d.version) : null,
    "Status: " + (d.online ? "ONLINE" : "OFFLINE"),
    d.hostNode ? ("Host hub: " + d.hostNode) : null,
    d.supportMode ? ("Support mode: " + (d.supportMode === "persistent" ? "Permanent" : "Temporary")) : null,
    "Last seen: " + (d.lastSeenAt ? (fmtRelativeTime(d.lastSeenAt) + " (" + fmtTime(Date.parse(d.lastSeenAt)) + ")") : "-"),
    d.firstPairedAt ? ("First connected: " + fmtTime(Date.parse(d.firstPairedAt))) : null
  ].filter(Boolean);
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Device Info"));
  meta.appendChild(el("div", "sec-text", lines.join("\\n")));
  nodes.push(meta);
  if (d.capabilities && d.capabilities.length) {
    const capSec = el("div");
    capSec.appendChild(el("div", "sec-label", "Capabilities (" + d.capabilities.length + ")"));
    const tg = el("div", "tags");
    for (const c of d.capabilities) tg.appendChild(el("span", "tag", c));
    capSec.appendChild(tg);
    nodes.push(capSec);
  }
  const actions = [];
  if (d.category === "support") {
    const renameBtn = el("button", "status-btn", "Rename");
    renameBtn.type = "button";
    renameBtn.addEventListener("click", () => {
      closeModal();
      void renameSupportSessionUi(d.supportSessionId || d.deviceId, d.displayName, null);
    });
    actions.push(renameBtn);
  }
  if (d.category === "ssh") {
    const tbtn = el("button", "status-btn", "Test SSH");
    tbtn.type = "button";
    tbtn.addEventListener("click", () => {
      void testSshTargetUi(d.sshTargetId || d.deviceId, tbtn);
    });
    actions.push(tbtn);
    const sbtn = el("button", "status-btn", "Sync Keys");
    sbtn.type = "button";
    sbtn.addEventListener("click", () => {
      void syncSshTargetKeysUi(d.sshTargetId || d.deviceId, sbtn, true);
    });
    actions.push(sbtn);
    const kbtn = el("button", "status-btn", "Key Cmd");
    kbtn.type = "button";
    kbtn.addEventListener("click", () => {
      closeModal();
      openSshKeyCmdModal(d.displayName);
    });
    actions.push(kbtn);
  }
  if ((d.category === "cluster" || d.category === "agent") && d.sshMeshDeviceId && !d.sshMeshRevoked) {
    const revBtn = el("button", "btn-danger", "Revoke SSH Key");
    revBtn.type = "button";
    revBtn.addEventListener("click", () => {
      void revokeSshNode(d.sshMeshDeviceId, d.hostname || d.displayName, revBtn);
    });
    actions.push(revBtn);
  }
  openModal(d.displayName, (d.online ? "ONLINE" : "OFFLINE") + " · " + roleLabel, actions, nodes);
}

function openAuditModal(entry) {
  activeModalSessionId = null;
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Execution"));
  meta.appendChild(el("div", "sec-text",
    "Status: " + (entry.ok ? "OK" : "ERROR") + "\\n" +
    "Duration: " + (entry.durationMs || 0) + " ms\\n" +
    "Device: " + (entry.deviceName || entry.deviceId || "cluster") + "\\n" +
    "Time: " + fmtTime(Date.parse(entry.ts))
  ));
  nodes.push(meta);
  if (entry.error) {
    const es = el("div");
    es.appendChild(el("div", "sec-label", "Error"));
    es.appendChild(el("pre", "sec-pre", entry.error));
    nodes.push(es);
  }
  if (entry.args !== undefined) {
    const as = el("div");
    as.appendChild(el("div", "sec-label", "Arguments (Redacted)"));
    as.appendChild(el("pre", "sec-pre", JSON.stringify(entry.args, null, 2)));
    nodes.push(as);
  }
  openModal(entry.tool, (entry.ok ? "OK" : "ERROR") + " · " + (entry.durationMs || 0) + "ms", [], nodes);
}

async function revokeSshNode(deviceId, hostname, btnEl) {
  const confirmed = await showConfirmDialog({
    title: "Revoke SSH Mesh Access",
    message: "Revoke SSH mesh access for " + (hostname || deviceId) + "?",
    confirmLabel: "Revoke"
  });
  if (!confirmed) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Revoking...";
  }
  try {
    const res = await fetch("/dashboard/api/ssh-mesh/revoke", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ deviceId })
    });
    if (res.status === 401) { location.reload(); return; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      showToast("Revoke failed: " + (body.error || res.status));
      return;
    }
    showToast("Revoked " + (hostname || deviceId));
    closeModal();
    await loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function openClusterSyncModal() {
  activeModalSessionId = null;
  openModal("Cluster Sync Status", "Checking stores...", [], [el("div", "empty", "Loading...")]);
  try {
    const res = await fetch("/dashboard/api/ssh-mesh", { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json();
    const stores = Array.isArray(data.stores) ? data.stores : [];
    const nodes = [];

    if (data.releaseCockpit) {
      const rc = data.releaseCockpit;
      const rcSec = el("div");
      rcSec.appendChild(el("div", "sec-label", "Release & Cluster Cockpit"));
      const grid = el("div", "cockpit-grid");
      const stats = [
        ["Release", rc.activeReleaseId || (lastData && lastData.version ? "v" + lastData.version : "-")],
        ["Runtime", rc.runtimeAlive ? "ALIVE" : "DOWN"],
        ["Tunnel", rc.tunnelReady ? "READY" : "NOT READY"],
        ["Drain", rc.drainRecommended ? "RECOMMENDED" : "NORMAL"],
        ["Consistency", rc.consistent ? "OK" : ("MISSING " + (rc.missingDevices || 0))]
      ];
      for (const [k, v] of stats) {
        const st = el("div", "cockpit-stat");
        st.appendChild(el("div", "k", k));
        st.appendChild(el("div", "v", v));
        grid.appendChild(st);
      }
      rcSec.appendChild(grid);
      if (Array.isArray(rc.peers) && rc.peers.length > 0) {
        const pg = el("div", "sync-grid");
        pg.style.marginTop = "6px";
        for (const p of rc.peers) {
          const r = el("div", "sync-row");
          const left = el("div", "item-title-wrap");
          left.appendChild(el("span", "dot " + (p.reachable ? "ok" : "warn")));
          left.appendChild(el("span", "", p.gatewayNode || p.hubId || "peer"));
          r.appendChild(left);
          const meta = p.reachable
            ? (p.devices || 0) + " dev · tunnel " + (p.tunnelReady ? "ready" : "down")
            : "unreachable";
          r.appendChild(el("span", "mono-meta" + (p.reachable ? "" : " sync-err"), meta));
          pg.appendChild(r);
        }
        rcSec.appendChild(pg);
      }
      nodes.push(rcSec);
    }

    const modalActions = [];
    if (data.syncReposEnabled) {
      const syncRepoBtn = el("button", "btn-ghost", "Sync Dev Repos");
      syncRepoBtn.type = "button";
      syncRepoBtn.addEventListener("click", async () => {
        const prev = syncRepoBtn.textContent;
        syncRepoBtn.disabled = true;
        syncRepoBtn.textContent = "Syncing...";
        try {
          const sr = await fetch("/dashboard/api/cluster/sync-repos", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json", "x-nomsod-action": "1" },
            body: "{}"
          });
          if (sr.status === 401) { location.reload(); return; }
          const sb = await sr.json().catch(() => ({}));
          if (!sr.ok || !sb.ok) {
            showToast("Repo sync failed: " + (sb.error || sr.status));
          } else {
            const summary = (sb.results || []).map(x => x.node + ": " + x.status).join(", ") || "Done";
            showToast("Repos synced — " + summary);
            void loadOverview();
            void openClusterSyncModal();
          }
        } catch {
          showToast("Network error during repo sync");
        } finally {
          syncRepoBtn.disabled = false;
          syncRepoBtn.textContent = prev;
        }
      });
      modalActions.push(syncRepoBtn);
    }

    if (lastData && Array.isArray(lastData.alerts) && lastData.alerts.length > 0) {
      const alertSec = el("div");
      alertSec.appendChild(el("div", "sec-label", "Active Alerts (" + lastData.alerts.length + ")"));
      const al = el("ul", "sec-list");
      for (const a of lastData.alerts) {
        const li = el("li", "sync-err", a);
        al.appendChild(li);
      }
      alertSec.appendChild(al);
      nodes.push(alertSec);
    }

    const syncSec = el("div");
    syncSec.appendChild(el("div", "sec-label", "Cluster Stores (" + stores.length + ")"));
    const sg = el("div", "sync-grid");
    for (const st of stores) {
      const r = el("div", "sync-row");
      const left = el("div", "item-title-wrap");
      const dotCls = st.lastSyncError ? "warn" : (st.lastSyncAt ? "ok" : "");
      left.appendChild(el("span", "dot " + dotCls));
      left.appendChild(el("span", "", st.name));
      r.appendChild(left);
      const rightText = st.lastSyncError
        ? "ERR: " + st.lastSyncError
        : (st.lastSyncPeersReached || 0) + " peer(s) · " + (st.lastSyncAt ? fmtShortTime(Date.parse(st.lastSyncAt)) : "pending");
      r.appendChild(el("span", "mono-meta" + (st.lastSyncError ? " sync-err" : ""), rightText));
      sg.appendChild(r);
    }
    syncSec.appendChild(sg);
    nodes.push(syncSec);

    const errCount = stores.filter(st => Boolean(st.lastSyncError)).length;
    const sub = errCount > 0
      ? errCount + " store error(s) · " + stores.length + " stores"
      : stores.length + " stores healthy";
    openModal("Cluster Sync Status", sub, modalActions, nodes);
  } catch {
    openModal("Error", "Cluster Sync Status", [], [el("div", "empty", "Failed to load cluster sync status.")]);
  }
}

function fmtBytes(n) {
  if (!n || n < 0) return "0 B";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(2) + " MB";
}

function baseName(p) {
  if (!p) return "-";
  const parts = String(p).split(/[\\\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

function openBackupModal(b) {
  activeModalSessionId = null;
  const copyBtn = el("button", "", "Copy ID");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => { void copyText(b.backupId, "backupId"); });
  const nodes = [];
  const meta = el("div");
  meta.appendChild(el("div", "sec-label", "Backup Info"));
  meta.appendChild(el("div", "sec-text",
    "Device: " + (b.displayName || b.deviceId) + "\\n" +
    "Reason: " + (b.reason || "-") + "\\n" +
    "Size: " + fmtBytes(b.bytes) + "\\n" +
    "Created: " + fmtTime(b.createdAtMs)
  ));
  nodes.push(meta);
  const pSec = el("div");
  pSec.appendChild(el("div", "sec-label", "Original Path"));
  pSec.appendChild(el("pre", "sec-pre", b.path || "-"));
  nodes.push(pSec);
  const idSec = el("div");
  idSec.appendChild(el("div", "sec-label", "Backup ID & SHA-256"));
  idSec.appendChild(el("pre", "sec-pre", "backupId: " + b.backupId + "\\nsha256:   " + (b.sha256 || "-")));
  nodes.push(idSec);
  openModal(baseName(b.path), (b.displayName || b.deviceId) + " · " + fmtBytes(b.bytes), [copyBtn], nodes);
}

async function loadBackups() {
  try {
    const res = await fetch("/dashboard/api/backups", { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    backupsData = await res.json();
    if (currentTab === "activity") renderList();
  } catch {
    showToast("Failed to load backups");
  }
}

async function loadActivity() {
  try {
    const qs = "?limit=60&errorsOnly=" + (activityMode === "errors" ? "1" : "0");
    const res = await fetch("/dashboard/api/activity" + qs, { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    activityData = await res.json();
    if (currentTab === "activity") renderList();
  } catch {
    showToast("Failed to load activity");
  }
}

function renderActivityView(box) {
  const bar = el("div", "act-bar");
  const pills = el("div", "act-pills");
  const allBtn = el("button", "act-pill" + (activityMode === "all" ? " active" : ""), "All");
  allBtn.type = "button";
  allBtn.addEventListener("click", () => { activityMode = "all"; void loadActivity(); });
  const errBtn = el("button", "act-pill" + (activityMode === "errors" ? " active" : ""), "Errors");
  errBtn.type = "button";
  errBtn.addEventListener("click", () => { activityMode = "errors"; void loadActivity(); });
  const bkBtn = el("button", "act-pill" + (activityMode === "backups" ? " active" : ""), "Backups");
  bkBtn.type = "button";
  bkBtn.addEventListener("click", () => { activityMode = "backups"; void loadBackups(); });
  pills.appendChild(allBtn);
  pills.appendChild(errBtn);
  pills.appendChild(bkBtn);
  bar.appendChild(pills);

  if (activityMode === "backups") {
    const bks = (backupsData && backupsData.backups) || [];
    bar.appendChild(el("span", "mono-meta", bks.length + " recent backup(s)"));
    box.appendChild(bar);
    if (!backupsData) {
      box.appendChild(el("div", "empty", "Loading backups..."));
      return;
    }
    const q = document.getElementById("searchBox").value.trim().toLowerCase();
    const filtered = bks.filter(b =>
      !q ||
      (b.path || "").toLowerCase().includes(q) ||
      (b.displayName || "").toLowerCase().includes(q) ||
      (b.reason || "").toLowerCase().includes(q)
    );
    if (!filtered.length) {
      box.appendChild(el("div", "empty", "No recent file backups found."));
      return;
    }
    const list = el("div", "list");
    for (const b of filtered) {
      const row = el("div", "item");
      row.addEventListener("click", () => openBackupModal(b));
      const top = el("div", "item-top");
      top.appendChild(el("div", "item-title", baseName(b.path)));
      top.appendChild(el("span", "tag", b.reason || "backup"));
      row.appendChild(top);
      row.appendChild(el("div", "item-desc", b.path));
      const foot = el("div", "item-foot");
      foot.appendChild(el("span", "mono-meta", (b.displayName || b.deviceId) + " · " + fmtBytes(b.bytes) + " · " + fmtShortTime(b.createdAtMs)));
      row.appendChild(foot);
      list.appendChild(row);
    }
    box.appendChild(list);
    return;
  }

  const jobs = (activityData && activityData.jobs) || [];
  const runningJobs = [];
  for (const dj of jobs) {
    for (const j of dj.jobs || []) {
      if (j.status === "running") runningJobs.push({ device: dj.displayName, ...j });
    }
  }
  bar.appendChild(el("span", "mono-meta", runningJobs.length + " running job(s)"));
  box.appendChild(bar);

  if (!activityData) {
    box.appendChild(el("div", "empty", "Loading activity..."));
    return;
  }

  const list = el("div", "list");
  for (const rj of runningJobs) {
    const row = el("div", "item");
    const top = el("div", "item-top");
    const tw = el("div", "item-title-wrap");
    tw.appendChild(el("span", "dot warn"));
    tw.appendChild(el("div", "item-title", "[JOB] " + (rj.command || rj.jobId || rj.id || "running")));
    top.appendChild(tw);
    top.appendChild(el("span", "mono-meta", rj.device + " · running"));
    row.appendChild(top);
    list.appendChild(row);
  }

  const q = document.getElementById("searchBox").value.trim().toLowerCase();
  const entries = (activityData.entries || []).filter(e =>
    !q ||
    (e.tool || "").toLowerCase().includes(q) ||
    (e.deviceName || e.deviceId || "").toLowerCase().includes(q) ||
    (e.error || "").toLowerCase().includes(q)
  );
  if (!runningJobs.length && !entries.length) {
    box.appendChild(el("div", "empty", activityMode === "errors" ? "No recent errors." : "No recent tool activity recorded on this node."));
    return;
  }
  for (const e of entries) {
    const row = el("div", "item");
    row.addEventListener("click", () => openAuditModal(e));
    const top = el("div", "item-top");
    const tw = el("div", "item-title-wrap");
    tw.appendChild(el("span", "dot " + (e.ok ? "ok" : "err")));
    tw.appendChild(el("div", "item-title", e.tool));
    top.appendChild(tw);
    top.appendChild(el("span", "mono-meta", (e.durationMs || 0) + "ms"));
    row.appendChild(top);
    if (e.error) row.appendChild(el("div", "item-desc", e.error));
    const foot = el("div", "item-foot");
    foot.appendChild(el("span", "mono-meta", (e.deviceName || "cluster") + " · " + fmtShortTime(Date.parse(e.ts))));
    row.appendChild(foot);
    list.appendChild(row);
  }
  box.appendChild(list);
}

async function generateInstallCommand(platform, boxEl, btnEl) {
  btnEl.disabled = true;
  const prevLabel = btnEl.textContent;
  btnEl.textContent = "Generating...";
  try {
    const res = await fetch("/dashboard/api/enroll", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ platform })
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.command) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    lastEnroll[platform] = data.command;
    boxEl.textContent = data.command;
    boxEl.classList.add("show");
    await copyText(data.command, (platform === "macos" ? "macOS" : "Windows") + " install command (10m)");
  } catch {
    showToast("Network error");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevLabel;
  }
}

function makeLinkRow(name, value, copyLabel, extraAction) {
  const row = el("div", "link-row");
  const info = el("div", "link-info");
  info.appendChild(el("div", "link-name", name));
  info.appendChild(el("div", "link-val", value));
  row.appendChild(info);
  const actions = el("div");
  actions.style.display = "flex";
  actions.style.gap = "6px";
  actions.style.flexShrink = "0";
  if (extraAction) actions.appendChild(extraAction);
  const btn = el("button", "", "Copy");
  btn.type = "button";
  btn.addEventListener("click", () => { void copyText(value, copyLabel || name); });
  actions.appendChild(btn);
  row.appendChild(actions);
  return row;
}

async function generateSupportLink(labelVal, modeVal, btnEl) {
  const prevLabel = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Generating...";
  try {
    const body = { label: (labelVal || "").trim() || undefined };
    if (modeVal === "temp60") {
      body.persistent = false;
      body.ttlMinutes = 60;
    } else if (modeVal === "temp240") {
      body.persistent = false;
      body.ttlMinutes = 240;
    } else {
      body.persistent = true;
      body.ttlMinutes = null;
    }
    const res = await fetch("/dashboard/api/support/create", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.cmdUrl) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    lastSupportInvite = data;
    showToast("Support link generated (valid 15m)");
    void loadOverview();
    renderList();
  } catch {
    showToast("Network error");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevLabel;
  }
}

async function renameSupportSessionUi(sessionId, currentLabel, btnEl) {
  const next = await showPromptDialog({
    title: "Rename Support Device",
    message: "Enter a new display name for this support device.",
    defaultValue: currentLabel || "",
    placeholder: "Device display name",
    confirmLabel: "Rename"
  });
  if (next === null) return;
  const trimmed = next.trim();
  if (!trimmed) {
    showToast("Name cannot be empty");
    return;
  }
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Saving...";
  }
  try {
    const res = await fetch("/dashboard/api/support/rename", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionIdOrDeviceId: sessionId, label: trimmed })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    if (lastSupportInvite && lastSupportInvite.sessionId === sessionId) {
      lastSupportInvite.label = data.label || trimmed;
    }
    showToast("Renamed to " + (data.label || trimmed));
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function revokeSupportSession(sessionId, btnEl) {
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Ending...";
  }
  try {
    const res = await fetch("/dashboard/api/support/revoke", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ sessionIdOrDeviceId: sessionId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    if (lastSupportInvite && lastSupportInvite.sessionId === sessionId) {
      lastSupportInvite = null;
    }
    showToast("Support session ended");
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

function openSshKeyCmdModal(title) {
  const cmds = (lastSshRegistered && lastSshRegistered.setupCommands) || (lastData && lastData.sshSetupCommands);
  if (!cmds) {
    showToast("No SSH key setup commands available");
    return;
  }
  const nodes = [];
  const wrap = el("div", "link-rows");
  wrap.appendChild(makeLinkRow("POSIX One-Liner (Linux / macOS / NAS)", cmds.posix, "POSIX SSH Command"));
  wrap.appendChild(makeLinkRow("Windows Admin PowerShell One-Liner (OpenSSH + Firewall + Keys)", cmds.windowsAdmin, "Windows Admin SSH Command"));
  if (cmds.windowsUser) {
    wrap.appendChild(makeLinkRow("Windows Standard User One-Liner (~/.ssh/authorized_keys)", cmds.windowsUser, "Windows User SSH Command"));
  }
  nodes.push(wrap);
  openModal("SSH Key Setup", title || "Authorize Cluster Keys", [], nodes);
}

async function saveSshTargetUi(btnEl) {
  const label = (sshFormState.label || "").trim();
  const host = (sshFormState.host || "").trim();
  const username = (sshFormState.username || "").trim();
  const port = Number(sshFormState.port || 22) || 22;
  const platform = sshFormState.platform || "linux";
  const viaNode = (sshFormState.viaNode || "").trim() || undefined;
  if (!label || !host || !username) {
    showToast("Please fill Label, Host, and SSH User");
    return;
  }
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Saving...";
  }
  try {
    const res = await fetch("/dashboard/api/ssh-targets", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ label, host, username, port, platform, viaNode })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    lastSshRegistered = data;
    showToast("Registered " + (data.target && data.target.deviceId ? data.target.deviceId : label));
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function testSshTargetUi(idOrDeviceId, btnEl) {
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Testing...";
  }
  try {
    const res = await fetch("/dashboard/api/ssh-targets/test", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ idOrDeviceId })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      showToast("SSH OK (" + (data.latencyMs || 0) + "ms via " + (data.viaNode || "hub") + ")");
    } else {
      showToast("SSH failed: " + (data.error || res.status));
    }
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function syncSshTargetKeysUi(idOrDeviceId, btnEl, force) {
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Syncing...";
  }
  try {
    const res = await fetch("/dashboard/api/ssh-targets/sync-keys", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ idOrDeviceId: idOrDeviceId || undefined, force: Boolean(force) })
    });
    if (res.status === 401) { location.reload(); return; }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && typeof data.synced === "number") {
      if (data.failed > 0) {
        const firstErr = Array.isArray(data.results) ? (data.results.find(r => !r.ok) || {}).error : "";
        showToast("Key sync: " + data.synced + " ok, " + data.failed + " failed" + (firstErr ? " (" + firstErr + ")" : ""));
      } else {
        showToast("Cluster keys synced (" + data.activeKeyCount + " keys · " + data.synced + " updated, " + data.skipped + " up-to-date)");
      }
    } else {
      showToast("Key sync failed: " + ((data && data.error) || res.status));
    }
    await loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

async function deleteSshTargetUi(idOrDeviceId, displayName, btnEl) {
  const confirmed = await showConfirmDialog({
    title: "Remove SSH Target",
    message: "Remove SSH target " + (displayName || idOrDeviceId) + "?",
    confirmLabel: "Remove"
  });
  if (!confirmed) return;
  const prev = btnEl ? btnEl.textContent : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Removing...";
  }
  try {
    const res = await fetch("/dashboard/api/ssh-targets/delete", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-nomsod-action": "1" },
      body: JSON.stringify({ idOrDeviceId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      showToast("Failed: " + (data.error || res.status));
      return;
    }
    if (lastSshRegistered && lastSshRegistered.target && (lastSshRegistered.target.id === idOrDeviceId || lastSshRegistered.target.deviceId === idOrDeviceId)) {
      lastSshRegistered = null;
    }
    showToast("Removed SSH target");
    void loadOverview();
  } catch {
    showToast("Network error");
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prev;
    }
  }
}

function renderInstallView(box) {
  const base = (lastData && lastData.publicBaseUrl) || location.origin;
  const wrap = el("div", "links-wrap");

  const g1 = el("div", "link-group");
  g1.appendChild(el("h3", "", "MCP Connection"));
  const r1 = el("div", "link-rows");
  r1.appendChild(makeLinkRow("Streamable HTTP MCP Endpoint", base + "/mcp", "MCP URL"));
  r1.appendChild(makeLinkRow("Cluster Dashboard URL", base + "/", "Dashboard URL"));
  g1.appendChild(r1);
  wrap.appendChild(g1);

  if (lastData && lastData.supportEnabled) {
    const gs = el("div", "link-group");
    gs.appendChild(el("h3", "", "Remote Support Mode (Windows Guest PC)"));
    const rs = el("div", "link-rows");

    const formRow = el("div", "link-row stack-mobile");
    formRow.style.gap = "8px";
    formRow.style.flexWrap = "wrap";

    const labelInput = el("input");
    labelInput.type = "text";
    labelInput.placeholder = "Device label (e.g. เครื่องงานธุรการ)";
    labelInput.value = lastSupportLabel;
    labelInput.style.flex = "1 1 180px";
    labelInput.style.minWidth = "160px";
    labelInput.style.padding = "7px 10px";
    labelInput.style.borderRadius = "7px";
    labelInput.style.border = "1px solid var(--border)";
    labelInput.style.background = "var(--bg)";
    labelInput.style.color = "var(--text)";
    labelInput.style.fontSize = "12.5px";
    labelInput.addEventListener("input", () => { lastSupportLabel = labelInput.value; });

    const modeSelect = el("select");
    modeSelect.style.padding = "7px 10px";
    modeSelect.style.borderRadius = "7px";
    modeSelect.style.border = "1px solid var(--border)";
    modeSelect.style.background = "var(--bg)";
    modeSelect.style.color = "var(--text)";
    modeSelect.style.fontSize = "12.5px";
    for (const [val, txt] of [
      ["permanent", "Permanent (ถาวร)"],
      ["temp60", "Temporary (60 min)"],
      ["temp240", "Temporary (4 hours)"]
    ]) {
      const opt = el("option", "", txt);
      opt.value = val;
      if (val === lastSupportMode) opt.selected = true;
      modeSelect.appendChild(opt);
    }
    modeSelect.addEventListener("change", () => { lastSupportMode = modeSelect.value; });

    const genBtn = el("button", "btn-primary", "Generate Support Link");
    genBtn.type = "button";
    genBtn.addEventListener("click", () => {
      void generateSupportLink(labelInput.value, modeSelect.value, genBtn);
    });

    formRow.appendChild(labelInput);
    formRow.appendChild(modeSelect);
    formRow.appendChild(genBtn);
    rs.appendChild(formRow);

    if (lastSupportInvite) {
      const dlLink = el("a", "btn-primary", "Download .cmd");
      dlLink.href = lastSupportInvite.cmdUrl;
      dlLink.setAttribute("download", "NomsodSupport.cmd");
      dlLink.style.textDecoration = "none";
      dlLink.style.display = "inline-flex";
      dlLink.style.alignItems = "center";
      dlLink.style.padding = "5px 10px";
      dlLink.style.borderRadius = "7px";
      dlLink.style.fontSize = "12px";

      const titleLabel = lastSupportInvite.label ? " (" + lastSupportInvite.label + ")" : "";
      const modeTag = lastSupportInvite.persistent ? "Permanent" : "Temporary";
      rs.appendChild(makeLinkRow(
        "Download Link — NomsodSupport.cmd" + titleLabel + " [" + modeTag + "]",
        lastSupportInvite.cmdUrl,
        "NomsodSupport.cmd URL",
        dlLink
      ));
      rs.appendChild(makeLinkRow(
        "PowerShell One-Liner" + titleLabel,
        lastSupportInvite.oneLiner,
        "PowerShell One-Liner"
      ));
    }

    const activeSessions = (lastData.supportSessions || []).filter(s => s.status !== "revoked");
    if (activeSessions.length > 0) {
      for (const s of activeSessions) {
        const sRow = el("div", "link-row");
        const sInfo = el("div", "link-info");
        const statusLabel = s.online ? "ONLINE" : String(s.status || "pending").toUpperCase();
        const modeLabel = s.persistent ? "Permanent" : "Temporary";
        sInfo.appendChild(el("div", "link-name", (s.label || s.deviceId) + " — " + statusLabel + " (" + modeLabel + ")"));
        sInfo.appendChild(el("div", "link-val", s.deviceId + (s.expiresAt ? " • expires " + s.expiresAt : " • no expiry")));
        sRow.appendChild(sInfo);
        const sActions = el("div");
        sActions.style.display = "flex";
        sActions.style.gap = "6px";
        sActions.style.flexShrink = "0";
        const renBtn = el("button", "", "Rename");
        renBtn.type = "button";
        renBtn.addEventListener("click", () => { void renameSupportSessionUi(s.sessionId, s.label || "", renBtn); });
        sActions.appendChild(renBtn);
        const endBtn = el("button", "", "End Support");
        endBtn.type = "button";
        endBtn.addEventListener("click", () => { void revokeSupportSession(s.sessionId, endBtn); });
        sActions.appendChild(endBtn);
        sRow.appendChild(sActions);
        rs.appendChild(sRow);
      }
    }

    gs.appendChild(rs);
    wrap.appendChild(gs);
  }

  if (lastData && lastData.sshTargetsEnabled) {
    const gssh = el("div", "link-group");
    gssh.appendChild(el("h3", "", "Add SSH Target (Linux / NAS / Windows — No Agent)"));
    const rssh = el("div", "link-rows");

    const mkIn = (placeholder, key, width) => {
      const inp = el("input");
      inp.type = "text";
      inp.placeholder = placeholder;
      inp.value = sshFormState[key] || "";
      inp.style.flex = width || "1 1 130px";
      inp.style.minWidth = "90px";
      inp.style.padding = "7px 10px";
      inp.style.borderRadius = "7px";
      inp.style.border = "1px solid var(--border)";
      inp.style.background = "var(--bg)";
      inp.style.color = "var(--text)";
      inp.style.fontSize = "12.5px";
      inp.addEventListener("input", () => { sshFormState[key] = inp.value; });
      return inp;
    };

    const fRow = el("div", "link-row stack-mobile");
    fRow.style.gap = "8px";
    fRow.style.flexWrap = "wrap";

    const inLabel = mkIn("Label (e.g. NAS-KKSM)", "label", "1 1 140px");
    const inHost = mkIn("Host / IP (e.g. 192.168.1.96)", "host", "1 1 150px");
    const inUser = mkIn("SSH User (e.g. office)", "username", "1 1 120px");
    const inPort = mkIn("Port (22)", "port", "0 1 70px");

    const platSel = el("select");
    platSel.style.padding = "7px 10px";
    platSel.style.borderRadius = "7px";
    platSel.style.border = "1px solid var(--border)";
    platSel.style.background = "var(--bg)";
    platSel.style.color = "var(--text)";
    platSel.style.fontSize = "12.5px";
    for (const [val, txt] of [["linux", "Linux / NAS"], ["windows", "Windows (OpenSSH)"], ["macos", "macOS"]]) {
      const opt = el("option", "", txt);
      opt.value = val;
      if (val === sshFormState.platform) opt.selected = true;
      platSel.appendChild(opt);
    }
    platSel.addEventListener("change", () => { sshFormState.platform = platSel.value; });

    const inVia = mkIn("Via Node (optional, e.g. Undie)", "viaNode", "1 1 140px");

    const regBtn = el("button", "btn-primary", "Register & Get Key Command");
    regBtn.type = "button";
    regBtn.addEventListener("click", () => { void saveSshTargetUi(regBtn); });

    fRow.appendChild(inLabel);
    fRow.appendChild(inHost);
    fRow.appendChild(inUser);
    fRow.appendChild(inPort);
    fRow.appendChild(platSel);
    fRow.appendChild(inVia);
    fRow.appendChild(regBtn);
    rssh.appendChild(fRow);

    const cmds = (lastSshRegistered && lastSshRegistered.setupCommands) || (lastData && lastData.sshSetupCommands);
    if (cmds) {
      const targetTag = lastSshRegistered && lastSshRegistered.target
        ? " — " + lastSshRegistered.target.label + " (" + lastSshRegistered.target.deviceId + ")"
        : "";
      let testBtn = null;
      if (lastSshRegistered && lastSshRegistered.target) {
        testBtn = el("button", "btn-primary", "Test SSH");
        testBtn.type = "button";
        testBtn.addEventListener("click", () => { void testSshTargetUi(lastSshRegistered.target.id, testBtn); });
      }
      rssh.appendChild(makeLinkRow("POSIX One-Liner (Linux / macOS / NAS)" + targetTag, cmds.posix, "POSIX SSH Key Command", testBtn));
      const syncAllBtn = el("button", "status-btn", "Sync Cluster Keys");
      syncAllBtn.type = "button";
      syncAllBtn.addEventListener("click", () => { void syncSshTargetKeysUi(null, syncAllBtn, true); });
      rssh.appendChild(makeLinkRow("Windows Admin PowerShell One-Liner (installs OpenSSH + Firewall + Keys)", cmds.windowsAdmin, "Windows Admin SSH Command", syncAllBtn));
    }

    gssh.appendChild(rssh);
    wrap.appendChild(gssh);
  }

  if (lastData && lastData.installEnabled) {
    const g2 = el("div", "link-group");
    g2.appendChild(el("h3", "", "Add New Computer (10-Min Tokenized Install)"));
    const r2 = el("div", "link-rows");
    for (const [plat, title, desc] of [
      ["windows", "Windows (PowerShell)", "Generates a 10-minute invite command for PowerShell"],
      ["macos", "macOS (Terminal)", "Generates a 10-minute invite command for zsh / sh"]
    ]) {
      const container = el("div");
      const row = el("div", "link-row stack-mobile");
      const info = el("div", "link-info");
      info.appendChild(el("div", "link-name", title));
      info.appendChild(el("div", "link-val", desc));
      row.appendChild(info);
      const out = el("div", "enroll-box" + (lastEnroll[plat] ? " show" : ""), lastEnroll[plat] || "");
      const btn = el("button", "btn-primary", "Generate & Copy");
      btn.type = "button";
      btn.addEventListener("click", () => { void generateInstallCommand(plat, out, btn); });
      row.appendChild(btn);
      container.appendChild(row);
      container.appendChild(out);
      r2.appendChild(container);
    }
    g2.appendChild(r2);
    wrap.appendChild(g2);
  }

  const g3 = el("div", "link-group");
  g3.appendChild(el("h3", "", "Direct Install Scripts & Release Feeds"));
  const r3 = el("div", "link-rows");
  r3.appendChild(makeLinkRow("Windows Installer Script", base + "/install/windows.ps1", "Windows script URL"));
  r3.appendChild(makeLinkRow("macOS Installer Script", base + "/install/macos.sh", "macOS script URL"));
  r3.appendChild(makeLinkRow("Windows Latest Release JSON", base + "/releases/latest/windows.json", "Windows feed URL"));
  r3.appendChild(makeLinkRow("Support Windows Latest Release JSON", base + "/releases/latest/support-windows.json", "Support Windows feed URL"));
  r3.appendChild(makeLinkRow("macOS Latest Release JSON", base + "/releases/latest/macos.json", "macOS feed URL"));
  g3.appendChild(r3);
  wrap.appendChild(g3);

  box.appendChild(wrap);
}

function renderDevicesView(box) {
  const allItems = Array.isArray(lastData && lastData.deviceInventory) ? lastData.deviceInventory : [];
  const q = document.getElementById("searchBox").value.trim().toLowerCase();

  const onlineTotal = allItems.filter(d => d.online).length;
  const offlineTotal = allItems.length - onlineTotal;

  const filterBar = el("div", "activity-bar");
  const filterDefs = [
    ["all", "All (" + allItems.length + ")"],
    ["online", "Online (" + onlineTotal + ")"],
    ["offline", "Offline (" + offlineTotal + ")"]
  ];
  for (const [mode, label] of filterDefs) {
    const b = el("button", "filter-pill" + (deviceFilter === mode ? " active" : ""), label);
    b.type = "button";
    b.addEventListener("click", () => {
      deviceFilter = mode;
      renderList();
    });
    filterBar.appendChild(b);
  }
  box.appendChild(filterBar);

  const filtered = allItems.filter(d => {
    if (deviceFilter === "online" && !d.online) return false;
    if (deviceFilter === "offline" && d.online) return false;
    if (!q) return true;
    const hay = [
      d.displayName,
      d.hostname,
      d.deviceId,
      d.platform,
      d.arch,
      d.version,
      d.category,
      d.hostNode,
      d.sshMeshIp,
      d.sshHost
    ].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  });

  if (!filtered.length) {
    box.appendChild(el("div", "empty", "No devices matched."));
    return;
  }

  const wrap = el("div", "install-wrap");
  const groups = [
    { key: "cluster", title: "CLUSTER NODES (HUB)", badge: "Cluster" },
    { key: "agent", title: "AGENT COMPUTERS", badge: "Agent" },
    { key: "support", title: "REMOTE SUPPORT", badge: "Remote Support" },
    { key: "ssh", title: "SSH TARGETS (AGENTLESS)", badge: "SSH Target" }
  ];

  for (const grp of groups) {
    const items = filtered.filter(d => d.category === grp.key);
    const totalInGrp = allItems.filter(d => d.category === grp.key);
    const onlineInGrp = totalInGrp.filter(d => d.online).length;
    if (!items.length && (q || deviceFilter !== "all")) continue;

    const sec = el("div", "install-group");
    if (grp.key === "ssh" && totalInGrp.length > 0) {
      const hdr = el("div", "item-top");
      hdr.appendChild(el("div", "install-group-title", grp.title + " · " + onlineInGrp + "/" + totalInGrp.length + " online"));
      const syncAllBtn = el("button", "status-btn", "Sync All Keys");
      syncAllBtn.type = "button";
      syncAllBtn.addEventListener("click", () => { void syncSshTargetKeysUi(null, syncAllBtn, true); });
      hdr.appendChild(syncAllBtn);
      sec.appendChild(hdr);
    } else {
      sec.appendChild(el("div", "install-group-title", grp.title + " · " + onlineInGrp + "/" + totalInGrp.length + " online"));
    }

    if (!items.length) {
      const emptyCard = el("div", "install-card");
      emptyCard.appendChild(el("div", "install-desc", "No devices in this category yet."));
      sec.appendChild(emptyCard);
    } else {
      for (const d of items) {
        const card = el("div", "item");
        card.style.border = "1px solid var(--border)";
        card.style.borderRadius = "8px";
        card.addEventListener("click", () => openDeviceModal(d));

        const top = el("div", "item-top");
        const tw = el("div", "item-title-wrap");
        tw.appendChild(el("span", "dot " + (d.online ? "ok" : "")));
        tw.appendChild(el("div", "item-title", d.displayName));
        const roleTag = d.category === "support"
          ? (grp.badge + (d.supportMode === "persistent" ? " · Permanent" : " · Temp"))
          : grp.badge;
        tw.appendChild(el("span", "tag", roleTag));
        top.appendChild(tw);

        const right = el("div", "item-right");
        right.appendChild(el("span", "mono-meta", d.online ? "ONLINE" : "OFFLINE"));
        if (d.category === "support") {
          const rbtn = el("button", "status-btn", "Rename");
          rbtn.type = "button";
          rbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void renameSupportSessionUi(d.supportSessionId || d.deviceId, d.displayName, rbtn);
          });
          right.appendChild(rbtn);

          const ebtn = el("button", "status-btn status-btn-reopen", "End Support");
          ebtn.type = "button";
          ebtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void revokeSupportSession(d.supportSessionId || d.deviceId, ebtn);
          });
          right.appendChild(ebtn);
        }
        if (d.category === "ssh") {
          const tbtn = el("button", "status-btn", "Test");
          tbtn.type = "button";
          tbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void testSshTargetUi(d.sshTargetId || d.deviceId, tbtn);
          });
          right.appendChild(tbtn);

          const sbtn = el("button", "status-btn", "Sync Keys");
          sbtn.type = "button";
          sbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void syncSshTargetKeysUi(d.sshTargetId || d.deviceId, sbtn, true);
          });
          right.appendChild(sbtn);

          const kbtn = el("button", "status-btn", "Key Cmd");
          kbtn.type = "button";
          kbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openSshKeyCmdModal(d.displayName);
          });
          right.appendChild(kbtn);

          const dbtn = el("button", "status-btn status-btn-reopen", "Remove");
          dbtn.type = "button";
          dbtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void deleteSshTargetUi(d.sshTargetId || d.deviceId, d.displayName, dbtn);
          });
          right.appendChild(dbtn);
        }
        top.appendChild(right);
        card.appendChild(top);

        const foot = el("div", "item-foot");
        const parts = [];
        if (d.platform || d.arch) parts.push((d.platform || "?") + "/" + (d.arch || "?"));
        if (d.version && d.category !== "ssh") parts.push((/^\d/.test(d.version) ? "v" : "") + d.version);
        if (d.hostname && d.hostname.toLowerCase() !== (d.displayName || "").toLowerCase()) {
          parts.push("host: " + d.hostname);
        }
        if ((d.category === "cluster" || d.category === "agent") && d.sshMeshIp && !d.sshMeshRevoked) {
          parts.push("ssh: " + d.sshMeshIp);
        }
        if (d.category === "support" && d.hostNode && d.online) {
          parts.push("via " + d.hostNode);
        }
        if (d.category === "ssh" && d.sshHost) {
          parts.push((d.sshUsername || "?") + "@" + d.sshHost + ":" + (d.sshPort || 22));
          if (d.hostNode) parts.push("via " + d.hostNode);
          if (typeof d.sshSyncedKeyCount === "number") parts.push(d.sshSyncedKeyCount + " keys synced");
        }
        const seenStr = d.online
          ? "Active now"
          : (d.lastSeenAt ? ("Last seen " + fmtRelativeTime(d.lastSeenAt) + " (" + fmtShortTime(Date.parse(d.lastSeenAt)) + ")") : "Never connected");
        parts.push(seenStr);
        foot.appendChild(el("span", "mono-meta", parts.join(" · ")));
        foot.appendChild(el("span", "mono-meta", d.deviceId));
        card.appendChild(foot);
        sec.appendChild(card);
      }
    }
    wrap.appendChild(sec);
  }
  box.appendChild(wrap);
}

function renderIntegrationsView(box) {
  const allMcps = Array.isArray(lastData && lastData.upstreamMcps) ? lastData.upstreamMcps : [];
  const allRelays = Array.isArray(lastData && lastData.relays) ? lastData.relays : [];
  const q = document.getElementById("searchBox").value.trim().toLowerCase();

  const filterBar = el("div", "activity-bar");
  const filterDefs = [
    ["all", "All (" + (allMcps.length + allRelays.length) + ")"],
    ["mcp", "MCP Servers (" + allMcps.length + ")"],
    ["relay", "Relays (" + allRelays.length + ")"]
  ];
  for (const [mode, label] of filterDefs) {
    const b = el("button", "filter-pill" + (integrationFilter === mode ? " active" : ""), label);
    b.type = "button";
    b.addEventListener("click", () => {
      integrationFilter = mode;
      renderList();
    });
    filterBar.appendChild(b);
  }
  box.appendChild(filterBar);

  const mcps = (integrationFilter === "relay" ? [] : allMcps).filter(m =>
    !q ||
    (m.id || "").toLowerCase().includes(q) ||
    (m.name || "").toLowerCase().includes(q) ||
    (m.description || "").toLowerCase().includes(q) ||
    (m.command || "").toLowerCase().includes(q) ||
    (m.url || "").toLowerCase().includes(q) ||
    (m.transport || "").toLowerCase().includes(q) ||
    "mcp".includes(q)
  );
  const relays = (integrationFilter === "mcp" ? [] : allRelays).filter(r =>
    !q ||
    (r.id || "").toLowerCase().includes(q) ||
    (r.name || "").toLowerCase().includes(q) ||
    (r.provider || "").toLowerCase().includes(q) ||
    (r.description || "").toLowerCase().includes(q) ||
    "relay".includes(q)
  );

  if (!mcps.length && !relays.length) {
    box.appendChild(el("div", "empty", "No integrations matched."));
    return;
  }

  const wrap = el("div", "install-wrap");

  if (integrationFilter !== "relay" && (mcps.length || (!q && integrationFilter === "all"))) {
    const enabledMcps = allMcps.filter(m => m.enabled).length;
    const sec = el("div", "install-group");
    sec.appendChild(el("div", "install-group-title", "UPSTREAM MCP SERVERS · " + enabledMcps + "/" + allMcps.length + " enabled"));
    if (!mcps.length) {
      const emptyCard = el("div", "install-card");
      emptyCard.appendChild(el("div", "install-desc", "No upstream MCP servers configured yet."));
      sec.appendChild(emptyCard);
    } else {
      for (const m of mcps) {
        const card = el("div", "item");
        card.style.border = "1px solid var(--border)";
        card.style.borderRadius = "8px";
        card.addEventListener("click", () => openUpstreamMcpModal(m));
        const mtop = el("div", "item-top");
        const tw = el("div", "item-title-wrap");
        tw.appendChild(el("span", "dot " + (m.enabled ? "ok" : "")));
        tw.appendChild(el("div", "item-title", m.name || m.id));
        tw.appendChild(el("span", "tag", "MCP · " + m.transport));
        mtop.appendChild(tw);
        const right = el("div", "item-right");
        const tbtn = el("button", "status-btn " + (m.enabled ? "status-btn-reopen" : "status-btn-done"), m.enabled ? "Disable" : "Enable");
        tbtn.type = "button";
        tbtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void toggleUpstreamMcp(m.id, !m.enabled);
        });
        right.appendChild(tbtn);
        mtop.appendChild(right);
        card.appendChild(mtop);
        if (m.description) card.appendChild(el("div", "item-desc", m.description));
        const foot = el("div", "item-foot");
        foot.appendChild(el("span", "mono-meta", m.id + " · " + (m.transport === "stdio" ? (m.command || "") : (m.url || ""))));
        card.appendChild(foot);
        sec.appendChild(card);
      }
    }
    wrap.appendChild(sec);
  }

  if (integrationFilter !== "mcp" && (relays.length || (!q && integrationFilter === "all"))) {
    const enabledRelays = allRelays.filter(r => r.enabled).length;
    const sec = el("div", "install-group");
    sec.appendChild(el("div", "install-group-title", "NOTIFICATION RELAYS · " + enabledRelays + "/" + allRelays.length + " enabled"));
    if (!relays.length) {
      const emptyCard = el("div", "install-card");
      emptyCard.appendChild(el("div", "install-desc", "No notification relays configured yet."));
      sec.appendChild(emptyCard);
    } else {
      for (const r of relays) {
        const card = el("div", "item");
        card.style.border = "1px solid var(--border)";
        card.style.borderRadius = "8px";
        card.addEventListener("click", () => openRelayModal(r));
        const rtop = el("div", "item-top");
        const tw = el("div", "item-title-wrap");
        tw.appendChild(el("span", "dot " + (r.enabled ? "ok" : "")));
        tw.appendChild(el("div", "item-title", r.name || r.id));
        tw.appendChild(el("span", "tag", "Relay · " + r.provider));
        rtop.appendChild(tw);
        const right = el("div", "item-right");
        const testBtn = el("button", "status-btn", "Test");
        testBtn.type = "button";
        testBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void testRelayChannel(r.id);
        });
        right.appendChild(testBtn);
        const tbtn = el("button", "status-btn " + (r.enabled ? "status-btn-reopen" : "status-btn-done"), r.enabled ? "Disable" : "Enable");
        tbtn.type = "button";
        tbtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void toggleRelay(r.id, !r.enabled);
        });
        right.appendChild(tbtn);
        rtop.appendChild(right);
        card.appendChild(rtop);
        if (r.description) card.appendChild(el("div", "item-desc", r.description));
        const foot = el("div", "item-foot");
        foot.appendChild(el("span", "mono-meta", r.id + " · events: " + ((r.events && r.events.length) ? r.events.join(", ") : "manual")));
        card.appendChild(foot);
        sec.appendChild(card);
      }
    }
    wrap.appendChild(sec);
  }

  box.appendChild(wrap);
}

function renderList() {
  const box = document.getElementById("listContainer");
  box.innerHTML = "";
  if (!lastData) return;

  if (currentTab === "install") {
    renderInstallView(box);
    return;
  }
  if (currentTab === "devices") {
    renderDevicesView(box);
    return;
  }
  if (currentTab === "integrations") {
    renderIntegrationsView(box);
    return;
  }
  if (currentTab === "activity") {
    renderActivityView(box);
    return;
  }

  const list = el("div", "list");
  if (currentTab === "sessions") {
    const items = lastData.sessions || [];
    if (!items.length) { box.appendChild(el("div", "empty", "No sessions matched.")); return; }
    for (const s of items) {
      const row = el("div", "item");
      row.addEventListener("click", () => { void openSessionModal(s.sessionId); });

      const top = el("div", "item-top");
      const tw = el("div", "item-title-wrap");
      tw.appendChild(el("span", "dot " + (s.status === "active" ? "ok" : "")));
      tw.appendChild(el("div", "item-title", s.title));
      top.appendChild(tw);

      const right = el("div", "item-right");
      if (s.staleDays) right.appendChild(el("span", "mono-meta", s.staleDays + "d stale"));
      const isBusy = busySessions.has(s.sessionId);
      const btn = el(
        "button",
        "status-btn " + (s.status === "active" ? "status-btn-done" : "status-btn-reopen"),
        isBusy ? "..." : (s.status === "active" ? "Done" : "Reopen")
      );
      btn.type = "button";
      btn.disabled = isBusy;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        void setSessionStatus(s.sessionId, s.title, s.status === "active" ? "done" : "active", false);
      });
      right.appendChild(btn);
      top.appendChild(right);
      row.appendChild(top);

      const desc = s.matchSnippet || s.summaryPreview || "";
      if (desc) row.appendChild(el("div", "item-desc", desc));

      const foot = el("div", "item-foot");
      foot.appendChild(el("span", "mono-meta", s.originNode + " · " + s.checkpointCount + " cp · " + fmtShortTime(s.updatedAtMs)));
      if (s.tags && s.tags.length) {
        const tg = el("div", "tags");
        for (const t of s.tags.slice(0, 5)) tg.appendChild(el("span", "tag", t));
        foot.appendChild(tg);
      }
      row.appendChild(foot);
      list.appendChild(row);
    }
  } else if (currentTab === "memories") {
    const items = lastData.memories || [];
    if (!items.length) { box.appendChild(el("div", "empty", "No long-term memories yet.")); return; }
    for (const m of items) {
      const row = el("div", "item");
      row.addEventListener("click", () => { void openMemoryModal(m.memoryId); });

      const top = el("div", "item-top");
      const tw = el("div", "item-title-wrap");
      tw.appendChild(el("div", "item-title", m.title));
      top.appendChild(tw);
      const right = el("div", "item-right tags");
      right.appendChild(el("span", "tag", "v" + (m.revision || "1.0")));
      right.appendChild(el("span", "tag", m.category));
      top.appendChild(right);
      row.appendChild(top);

      const desc = m.matchSnippet || m.preview || "";
      if (desc) row.appendChild(el("div", "item-desc", desc));

      const foot = el("div", "item-foot");
      foot.appendChild(
        el(
          "span",
          "mono-meta",
          m.originNode +
            (m.historyCount ? " · " + m.historyCount + " rev" : "") +
            " · " +
            fmtShortTime(m.updatedAtMs)
        )
      );
      if (m.tags && m.tags.length) {
        const tg = el("div", "tags");
        for (const t of m.tags.slice(0, 5)) tg.appendChild(el("span", "tag", t));
        foot.appendChild(tg);
      }
      row.appendChild(foot);
      list.appendChild(row);
    }
  } else {
    const q = document.getElementById("searchBox").value.trim().toLowerCase();
    const policyExists = Boolean(lastData.stores && lastData.stores.profile && lastData.stores.profile.policyExists);
    const showPolicy =
      policyExists &&
      (!q || "agents.md".includes(q) || "global policy".includes(q) || "policy".includes(q));
    const items = (lastData.skills || []).filter(sk =>
      !q || sk.name.toLowerCase().includes(q) || (sk.description || "").toLowerCase().includes(q)
    );
    if (!showPolicy && !items.length) { box.appendChild(el("div", "empty", "No profile entries matched.")); return; }
    if (showPolicy) {
      const prow = el("div", "item");
      prow.addEventListener("click", () => { void openPolicyModal(); });
      const ptop = el("div", "item-top");
      ptop.appendChild(el("div", "item-title", "AGENTS.md"));
      ptop.appendChild(el("span", "tag", "Global Policy"));
      prow.appendChild(ptop);
      prow.appendChild(el("div", "item-desc", "Cluster-synced global instructions & rules for all agents."));
      list.appendChild(prow);
    }
    for (const sk of items) {
      const row = el("div", "item");
      row.addEventListener("click", () => { void openSkillModal(sk.name); });

      const top = el("div", "item-top");
      top.appendChild(el("div", "item-title", sk.name));
      top.appendChild(el("span", "mono-meta", (sk.files || []).length + " file(s)"));
      row.appendChild(top);
      if (sk.description) row.appendChild(el("div", "item-desc", sk.description));
      list.appendChild(row);
    }
  }
  box.appendChild(list);
}

async function loadOverview(opts) {
  const isBg = Boolean(opts && opts.background);
  if (isBg && (document.hidden || overviewInFlight)) return;
  const seq = ++overviewSeq;
  overviewInFlight = true;
  let data;
  try {
    const q = document.getElementById("searchBox").value.trim();
    const url = "/dashboard/api/overview" + (q ? "?q=" + encodeURIComponent(q) : "");
    const res = await fetch(url, { credentials: "same-origin" });
    if (res.status === 401) { location.reload(); return; }
    if (!res.ok) throw new Error("HTTP " + res.status);
    data = await res.json();
    if (seq !== overviewSeq) return;
    lastOverviewOkAt = Date.now();
  } catch {
    if (!isBg) showToast("Failed to refresh overview");
    return;
  } finally {
    if (seq === overviewSeq) overviewInFlight = false;
  }
  lastData = data;

  const chip = document.getElementById("statusChip");
  chip.innerHTML = "";
  chip.classList.toggle("warn", !data.ok);
  chip.appendChild(el("span", "dot " + (data.ok ? "ok" : "warn")));
  chip.appendChild(el("span", "", data.ok ? "OK" : data.alerts.length + " Alert(s)"));

  const alertBar = document.getElementById("alertBar");
  if (data.alerts && data.alerts.length) {
    alertBar.textContent = "Alerts: " + data.alerts.join(" · ");
    alertBar.classList.add("show");
  } else {
    alertBar.classList.remove("show");
  }

  const base = data.publicBaseUrl || location.origin;
  document.getElementById("mcpUrlText").textContent = base + "/mcp";

  const nr = document.getElementById("nodesRow");
  nr.innerHTML = "";
  const invList = Array.isArray(data.deviceInventory) ? data.deviceInventory : [];
  for (const d of data.devices || []) {
    const chipBtn = el("button", "node-chip");
    chipBtn.type = "button";
    chipBtn.appendChild(el("span", "dot " + (d.online ? "ok" : "warn")));
    chipBtn.appendChild(el("span", "", d.displayName));
    const verText = d.version ? (/^\\d/.test(String(d.version)) ? "v" + d.version : String(d.version)) : "?";
    chipBtn.appendChild(el("span", "mono", verText));
    const fullItem =
      invList.find(x => d.deviceId && x.deviceId === d.deviceId) ||
      invList.find(x => x.displayName === d.displayName) ||
      d;
    chipBtn.addEventListener("click", () => openDeviceModal(fullItem));
    nr.appendChild(chipBtn);
  }

  const sr = document.getElementById("statsRow");
  sr.innerHTML = "";
  const inv = Array.isArray(data.deviceInventory) ? data.deviceInventory : [];
  const invOnline = inv.filter(d => d.online).length;
  const stats = [
    ["Devices", invOnline + "/" + inv.length, "devices"],
    ["Sessions", data.stores.sessions.activeSessions + "/" + data.stores.sessions.totalSessions, "sessions"],
    ["Memories", String(data.stores.memories.totalMemories), "memories"],
    ["Profile", String(data.stores.profile.skillCount + (data.stores.profile.policyExists ? 1 : 0)), "skills"],
    ["Integrations", String((data.upstreamMcps || []).length + (data.relays || []).length), "integrations"]
  ];
  for (const [k, v, tab] of stats) {
    const b = el("button", "stat-btn");
    b.type = "button";
    b.appendChild(el("span", "k", k));
    b.appendChild(el("span", "v", v));
    if (tab) b.addEventListener("click", () => switchTab(tab));
    sr.appendChild(b);
  }

  if (isBg && isFormControlFocusedInList()) {
    deferredListRender = true;
  } else {
    clearTimeout(focusoutTimer);
    deferredListRender = false;
    renderList();
  }
}

for (const btn of document.querySelectorAll(".tab")) {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}
document.getElementById("statusChip").addEventListener("click", () => { void openClusterSyncModal(); });
document.getElementById("refreshBtn").addEventListener("click", () => {
  void loadOverview();
  if (currentTab === "activity") {
    if (activityMode === "backups") void loadBackups();
    else void loadActivity();
  }
});
document.getElementById("copyMcpBtn").addEventListener("click", () => {
  const base = (lastData && lastData.publicBaseUrl) || location.origin;
  void copyText(base + "/mcp", "MCP URL");
});
document.getElementById("openInstallTabBtn").addEventListener("click", () => switchTab("install"));
document.getElementById("cmdPaletteBtn").addEventListener("click", openCommandPalette);
document.getElementById("cmdBackdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeCommandPalette();
});
document.getElementById("cmdInput").addEventListener("input", () => {
  cmdActiveIdx = 0;
  renderCommandList();
});
document.getElementById("cmdInput").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (cmdItems.length) { cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length; updateCommandHighlight(); }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (cmdItems.length) { cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length; updateCommandHighlight(); }
  } else if (e.key === "Enter") {
    e.preventDefault();
    const chosen = cmdItems[cmdActiveIdx];
    if (chosen) { closeCommandPalette(); closeModal(); chosen.run(); }
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeCommandPalette();
  }
});
document.getElementById("dialogBackdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeDialog(dialogIsPrompt ? null : false);
});
document.getElementById("dialogCancelBtn").addEventListener("click", () => {
  closeDialog(dialogIsPrompt ? null : false);
});
document.getElementById("dialogConfirmBtn").addEventListener("click", () => {
  closeDialog(dialogIsPrompt ? document.getElementById("dialogInput").value : true);
});
document.getElementById("dialogInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    closeDialog(document.getElementById("dialogInput").value);
  }
});
document.getElementById("listContainer").addEventListener("focusout", () => {
  clearTimeout(focusoutTimer);
  focusoutTimer = setTimeout(() => {
    if (deferredListRender && !isFormControlFocusedInList()) {
      deferredListRender = false;
      renderList();
    }
  }, 50);
});
document.getElementById("modalBackdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeModal();
});
document.addEventListener("keydown", (e) => {
  const dialogOpen = document.getElementById("dialogBackdrop").classList.contains("open");
  const cmdOpen = document.getElementById("cmdBackdrop").classList.contains("open");
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (cmdOpen) closeCommandPalette();
    else if (!dialogOpen) openCommandPalette();
    return;
  }
  if (e.key === "/" && !e.isComposing && !e.metaKey && !e.ctrlKey && !e.altKey && !dialogOpen && !cmdOpen) {
    const active = document.activeElement;
    const tag = active ? (active.tagName || "").toUpperCase() : "";
    const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(active && active.isContentEditable);
    if (!inField && !document.getElementById("modalBackdrop").classList.contains("open")) {
      e.preventDefault();
      openCommandPalette();
      return;
    }
  }
  if (e.key === "Escape") {
    if (dialogOpen) { closeDialog(dialogIsPrompt ? null : false); return; }
    if (cmdOpen) { closeCommandPalette(); return; }
    closeModal();
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastOverviewOkAt > 3000) {
    void loadOverview({ background: true });
  }
});

let searchTimer = null;
document.getElementById("searchBox").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if (currentTab === "skills" || currentTab === "integrations" || currentTab === "activity" || currentTab === "devices") renderList();
    else void loadOverview();
  }, 220);
});

loadOverview();
setInterval(() => { void loadOverview({ background: true }); }, 15000);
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

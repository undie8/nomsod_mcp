import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { escapeHtml, isSameOriginAction, sendHtml } from "../dashboard-ui/html.js";
import { formatMiniDeviceId } from "../shared/device-visibility.js";
import {
  computeEffectiveClusterStatus,
  type MiniClusterRecord,
  type MiniDeviceRecord,
  type MiniUserRecord
} from "../shared/mini-types.js";
import { applyMiniSecurityHeaders } from "./mini-oauth.js";
import { readBoundedText } from "./mini-oauth-helpers.js";
import { isAdminDataAccessAllowed } from "./mini-policy.js";
import { sendMiniJson } from "./server-helpers.js";

export interface MiniCspNonces {
  styleNonce: string;
  scriptNonce: string;
}

export function mintCspNonces(): MiniCspNonces {
  return {
    styleNonce: randomBytes(16).toString("base64url"),
    scriptNonce: randomBytes(16).toString("base64url")
  };
}

export function sendStrictMiniHtml(
  res: ServerResponse,
  status: number,
  html: string,
  nonces: { styleNonce: string; scriptNonce?: string },
  extraHeaders?: Record<string, string>
): void {
  applyMiniSecurityHeaders(res);
  sendHtml(res, status, html, extraHeaders, nonces.scriptNonce, nonces.styleNonce);
}

export function isJsonContentType(req: IncomingMessage): boolean {
  const raw = String(req.headers["content-type"] || "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  return raw === "application/json" || (Boolean(raw) && raw.endsWith("+json"));
}

export function hasStrictConfiguredOrigin(
  req: IncomingMessage,
  configuredPublicBaseUrl: string
): boolean {
  const originHeader = String(req.headers.origin || "").trim();
  if (!originHeader) return false;
  try {
    const reqOrigin = new URL(originHeader).origin.toLowerCase();
    const expectedOrigin = new URL(configuredPublicBaseUrl).origin.toLowerCase();
    return reqOrigin === expectedOrigin;
  } catch {
    return false;
  }
}

export function isValidFormPostOrigin(
  req: IncomingMessage,
  url: URL,
  configuredPublicBaseUrl: string
): boolean {
  if (!hasStrictConfiguredOrigin(req, configuredPublicBaseUrl)) return false;
  return isSameOriginAction(req, url, false, configuredPublicBaseUrl);
}

export function requireMiniJsonMutation(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  configuredPublicBaseUrl: string
): boolean {
  if (!hasStrictConfiguredOrigin(req, configuredPublicBaseUrl)) {
    sendMiniJson(res, 403, { error: "csrf_rejected" });
    return false;
  }
  if (!isSameOriginAction(req, url, true, configuredPublicBaseUrl)) {
    sendMiniJson(res, 403, { error: "csrf_rejected" });
    return false;
  }
  if (!isJsonContentType(req)) {
    sendMiniJson(res, 415, { error: "unsupported_media_type" });
    return false;
  }
  return true;
}

export async function readFormTicketId(req: IncomingMessage, maxBytes = 4096): Promise<string | null> {
  const rawCt = String(req.headers["content-type"] || "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (rawCt !== "application/x-www-form-urlencoded") {
    return null;
  }
  const body = await readBoundedText(req, maxBytes);
  const params = new URLSearchParams(body);
  const ticketId = params.get("ticketId")?.trim() ?? "";
  if (!ticketId || ticketId.length > 128) return null;
  return ticketId;
}

export function statusBadgeClass(status: string): string {
  if (status === "active" || status === "managed") return "mini-badge mini-badge-ok";
  if (status === "revoked" || status === "disabled") return "mini-badge mini-badge-revoked";
  return "mini-badge mini-badge-warn";
}

export function renderClusterSwitcherStrip(opts: {
  breadcrumbHtml: string;
  clusters: readonly Pick<MiniClusterRecord, "clusterId" | "slug" | "status">[];
  activeClusterId: string;
  defaultClusterId: string | null;
  buildHref: (clusterId: string) => string;
  rightHtml?: string;
}): string {
  const pills = opts.clusters
    .filter(c => c.status !== "revoked" || c.clusterId === opts.activeClusterId)
    .map(c => {
      const isActive = c.clusterId === opts.activeClusterId;
      const isDefault = c.clusterId === opts.defaultClusterId;
      const suffix = isDefault ? " ★" : "";
      const revokedNote = c.status === "revoked" ? " (revoked)" : c.status === "suspended" ? " (paused)" : "";
      const cls = `mini-cluster-pill${isActive ? " active" : ""}`;
      return `<a class="${cls}" href="${escapeHtml(opts.buildHref(c.clusterId))}">${escapeHtml(c.slug)}${escapeHtml(suffix)}${escapeHtml(revokedNote)}</a>`;
    })
    .join("");

  return `<nav class="mini-strip" aria-label="Workspace navigation">
    <div class="mini-strip-left">
      ${opts.breadcrumbHtml}
      <div class="mini-cluster-tabs">${pills}</div>
    </div>
    ${opts.rightHtml ? `<div class="mini-strip-right">${opts.rightHtml}</div>` : ""}
  </nav>`;
}

export function renderMiniAdminBarHtml(
  user: { email: string },
  cluster: {
    clusterId: string;
    slug: string;
    status: MiniClusterRecord["status"];
    accessMode: MiniClusterRecord["accessMode"];
    onDemandGrantExpiresAtMs?: number | null;
  },
  effectiveStatus: string,
  nowMs: number
): string {
  const isRevoked = cluster.status === "revoked";
  const dataAllowed = isAdminDataAccessAllowed(
    {
      accessMode: cluster.accessMode,
      onDemandGrantExpiresAtMs: cluster.onDemandGrantExpiresAtMs ?? undefined
    },
    nowMs
  );
  const accessLabel =
    cluster.accessMode === "on-demand" && cluster.onDemandGrantExpiresAtMs
      ? `on-demand until ${new Date(cluster.onDemandGrantExpiresAtMs).toISOString().slice(0, 16)}Z`
      : cluster.accessMode;

  let downgradeHtml = "";
  if (!isRevoked && cluster.accessMode !== "disabled") {
    const opts: string[] = [];
    if (cluster.accessMode === "managed") {
      opts.push(`<option value="on-demand:4">Downgrade: on-demand (4h)</option>`);
      opts.push(`<option value="on-demand:1">Downgrade: on-demand (1h)</option>`);
    } else if (cluster.onDemandGrantExpiresAtMs && cluster.onDemandGrantExpiresAtMs - nowMs > 3_600_000) {
      opts.push(`<option value="on-demand:1">Shorten: on-demand (1h)</option>`);
    }
    opts.push(`<option value="disabled">Downgrade: disabled</option>`);
    downgradeHtml = `<select id="miniAdminAccessSelect" class="mini-select" aria-label="Downgrade admin access mode">${opts.join("")}</select>
      <button id="miniAdminAccessApplyBtn" type="button" class="status-btn">Apply</button>`;
  }

  return `<section class="mini-bar" id="miniAdminBar" aria-label="Admin containment controls">
    <div class="mini-bar-meta">
      <!--email_off--><span class="mini-mono">${escapeHtml(user.email)}</span><!--/email_off-->
      <span class="${statusBadgeClass(effectiveStatus)}">${escapeHtml(effectiveStatus)}</span>
      <span class="${statusBadgeClass(dataAllowed ? cluster.accessMode : "disabled")}">access: ${escapeHtml(accessLabel)}</span>
      <span class="mini-mono">${escapeHtml(cluster.clusterId)}</span>
    </div>
    <div class="mini-bar-actions">
      <button id="miniAdminNewClusterBtn" type="button" class="status-btn">+ Workspace</button>
      <button id="miniAdminQuotasBtn" type="button" class="status-btn">Quotas</button>
      ${
        !isRevoked
          ? `<button id="miniAdminClusterStatusBtn" type="button" class="status-btn">${cluster.status === "suspended" ? "Resume" : "Suspend"}</button>
             <button id="miniAdminClusterRevokeBtn" type="button" class="status-btn status-btn-reopen">Revoke</button>`
          : ""
      }
      ${downgradeHtml}
      ${
        dataAllowed && !isRevoked
          ? `<button id="miniAdminExportBtn" type="button" class="status-btn">Export .tar.gz</button>`
          : ""
      }
    </div>
  </section>`;
}

export interface SanitizedClusterSummary {
  clusterId: string;
  ownerUserId: string;
  slug: string;
  displayName: string;
  status: MiniClusterRecord["status"];
  effectiveStatus: string;
  isDefault: boolean;
  accessMode: MiniClusterRecord["accessMode"];
  onDemandGrantExpiresAtMs: number | null;
  quotas: MiniClusterRecord["quotas"];
  createdAtMs: number;
  updatedAtMs: number;
  statusReason: string | null;
  deviceCount: number;
  activeDeviceCount: number;
  onlineDeviceCount: number;
}

export function sanitizeClusterForApi(
  cluster: MiniClusterRecord,
  owner: MiniUserRecord,
  devices: readonly MiniDeviceRecord[],
  onlineWireIds: ReadonlySet<string>,
  nowMs: number
): SanitizedClusterSummary {
  const activeDevices = devices.filter(d => d.status !== "revoked");
  const onlineCount = activeDevices.filter(d =>
    onlineWireIds.has(formatMiniDeviceId(cluster.clusterId, d.innerDeviceId))
  ).length;
  return {
    clusterId: cluster.clusterId,
    ownerUserId: cluster.ownerUserId,
    slug: cluster.slug,
    displayName: cluster.displayName,
    status: cluster.status,
    effectiveStatus: computeEffectiveClusterStatus(cluster, owner, nowMs),
    isDefault: owner.defaultClusterId === cluster.clusterId,
    accessMode: cluster.accessMode,
    onDemandGrantExpiresAtMs: cluster.onDemandGrantExpiresAtMs ?? null,
    quotas: { ...cluster.quotas },
    createdAtMs: cluster.createdAtMs,
    updatedAtMs: cluster.updatedAtMs,
    statusReason: cluster.statusReason ?? null,
    deviceCount: devices.length,
    activeDeviceCount: activeDevices.length,
    onlineDeviceCount: onlineCount
  };
}

export interface SanitizedUserSummary {
  userId: string;
  email: string;
  displayName: string;
  status: MiniUserRecord["status"];
  googleSubBound: boolean;
  rebindExpiresAtMs: number | null;
  defaultClusterId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  statusReason: string | null;
  clusters: SanitizedClusterSummary[];
}

export function sanitizeUserForApi(
  user: MiniUserRecord,
  clusters: readonly MiniClusterRecord[],
  allDevices: readonly MiniDeviceRecord[],
  onlineWireIds: ReadonlySet<string>,
  nowMs: number
): SanitizedUserSummary {
  const clusterSummaries = clusters
    .slice()
    .sort((a, b) => a.createdAtMs - b.createdAtMs)
    .map(cluster =>
      sanitizeClusterForApi(
        cluster,
        user,
        allDevices.filter(d => d.clusterId === cluster.clusterId),
        onlineWireIds,
        nowMs
      )
    );
  return {
    userId: user.userId,
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    googleSubBound: Boolean(user.googleSub),
    rebindExpiresAtMs: user.rebindExpiresAtMs ?? null,
    defaultClusterId: user.defaultClusterId,
    createdAtMs: user.createdAtMs,
    updatedAtMs: user.updatedAtMs,
    statusReason: user.statusReason ?? null,
    clusters: clusterSummaries
  };
}

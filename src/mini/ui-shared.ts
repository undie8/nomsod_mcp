import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { isSameOriginAction, sendHtml } from "../dashboard-ui/html.js";
import { formatMiniDeviceId } from "../shared/device-visibility.js";
import {
  computeEffectiveClusterStatus,
  type MiniClusterRecord,
  type MiniDeviceRecord,
  type MiniUserRecord
} from "../shared/mini-types.js";
import { applyMiniSecurityHeaders } from "./mini-oauth-helpers.js";
import { sendMiniJson } from "./server-helpers.js";

export {
  readFormTicketId,
  renderClusterSwitcherStrip,
  renderMiniAdminBarHtml,
  statusBadgeClass
} from "../dashboard-ui/mini-admin-bar.js";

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

import { timingSafeEqual } from "node:crypto";
import { parseMcpToolsets } from "../gateway/request-context.js";
import {
  MAX_ON_DEMAND_GRANT_TTL_MS,
  MINI_CLUSTER_ID_HEX_RE,
  MINI_USER_ID_RE,
  computeEffectiveClusterStatus,
  type MiniAccessMode,
  type MiniClusterRecord,
  type MiniMembershipRole,
  type MiniRegistrySnapshot,
  type MiniTokenClaims,
  type MiniUserRecord
} from "../shared/mini-types.js";

export const MINI_OWNER_TOOLSET_CEILING = [
  "cluster-context",
  "device-info",
  "filesystem",
  "browser",
  "desktop",
  "commands-runtime"
] as const;

export type MiniAllowedToolset = (typeof MINI_OWNER_TOOLSET_CEILING)[number];

const CEILING_SET = new Set<string>(MINI_OWNER_TOOLSET_CEILING);

export const MINI_DENIED_AGENT_METHODS = [
  "windows.autologon",
  "agent.reload_runtime",
  "agent.rollback_runtime",
  "ssh_target.exec_rpc",
  "upstream_mcp.call_tool",
  "upstream_mcp.list_tools",
  "upstream_mcp.describe_tool",
  "upstream_mcp.close"
] as const;

const DENIED_AGENT_METHOD_SET = new Set<string>(MINI_DENIED_AGENT_METHODS);

const ALLOWED_MINI_AGENT_METHOD_PREFIXES = new Set<string>([
  "fs",
  "filesystem",
  "shell",
  "commands",
  "system",
  "desktop",
  "cua",
  "browser",
  "project"
]);

const VALID_AGENT_METHOD_RE = /^([a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*$/;

export const MINI_DENIED_GATEWAY_TOOLS = [
  "reload_runtime",
  "rollback_runtime",
  "runtime_status"
] as const;

const DENIED_GATEWAY_TOOL_SET = new Set<string>(MINI_DENIED_GATEWAY_TOOLS);

export type MiniAccessModeCallerKind = "owner" | "admin-remote" | "kksm2-cli";

export type MiniClusterAction =
  | "containment_read"
  | "containment_write"
  | "revoke_device"
  | "downgrade_access_mode"
  | "upgrade_access_mode"
  | "data_read"
  | "data_write"
  | "invoke_device"
  | "create_enroll_token"
  | "export_cluster"
  | "add_member"
  | "set_default_cluster";

export type MiniAccessPrincipal =
  | { kind: "user"; userId: string }
  | { kind: "admin-remote"; expectedOwnerUserId: string }
  | { kind: "kksm2-cli" };

export type MiniAuthorizationResult =
  | {
      allowed: true;
      role: MiniMembershipRole | "admin" | "system";
      canonicalOwnerUserId: string;
    }
  | {
      allowed: false;
      httpStatus: 403 | 404 | 409;
      code: string;
    };

export type MiniCredentialVerifyResult =
  | {
      ok: true;
      user: MiniUserRecord;
      owner: MiniUserRecord;
      cluster: MiniClusterRecord;
      role: MiniMembershipRole;
    }
  | {
      ok: false;
      httpStatus: 401 | 403 | 404 | 409;
      code: string;
    };

export function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Computes the intersection of client-requested toolsets (including Main aliases such as
 * `core`, `slim`, `fs`, `web`, `gui`, `cmd`) with the v2.1 Mini ceiling.
 * Callers can only narrow permissions (`null`, empty, `"all"`, or `"*"` yields the ceiling).
 */
export function intersectMiniToolsets(
  requested: Iterable<string> | null | undefined
): Set<MiniAllowedToolset> {
  if (!requested) {
    return new Set(MINI_OWNER_TOOLSET_CEILING);
  }
  const tokens: string[] = [];
  for (const raw of requested) {
    for (const part of raw.split(/[,\s]+/)) {
      const token = part.trim().toLowerCase();
      if (token) tokens.push(token);
    }
  }
  if (tokens.length === 0 || tokens.includes("all") || tokens.includes("*")) {
    return new Set(MINI_OWNER_TOOLSET_CEILING);
  }
  const parsed = parseMcpToolsets(tokens);
  if (!parsed) {
    return new Set<MiniAllowedToolset>();
  }
  const result = new Set<MiniAllowedToolset>();
  for (const token of parsed) {
    if (CEILING_SET.has(token)) {
      result.add(token as MiniAllowedToolset);
    }
  }
  return result;
}

/**
 * Resolves raw `?tools=` / `?toolsets=` / `x-nomsod-toolsets` values using Main's
 * canonical alias parser (`parseMcpToolsets`) intersected with `MINI_OWNER_TOOLSET_CEILING`.
 */
export function resolveMiniToolsets(
  rawToolsets: string | string[] | null | undefined
): Set<MiniAllowedToolset> {
  if (!rawToolsets) {
    return new Set(MINI_OWNER_TOOLSET_CEILING);
  }
  const rawList = Array.isArray(rawToolsets) ? rawToolsets.join(",") : rawToolsets;
  const tokens = rawList
    .split(/[,\s]+/)
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.includes("all") || tokens.includes("*")) {
    return new Set(MINI_OWNER_TOOLSET_CEILING);
  }
  return intersectMiniToolsets(tokens);
}

export function isAllowedMiniAgentMethod(method: string): boolean {
  const trimmed = method.trim();
  if (!trimmed) return false;
  if (DENIED_AGENT_METHOD_SET.has(trimmed)) return false;
  if (trimmed === "ping") return true;
  const match = VALID_AGENT_METHOD_RE.exec(trimmed);
  if (!match || !match[1]) return false;
  return ALLOWED_MINI_AGENT_METHOD_PREFIXES.has(match[1]);
}

export function isAllowedMiniGatewayTool(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  return !DENIED_GATEWAY_TOOL_SET.has(trimmed);
}

/**
 * Only remote `https:` `streamable-http` upstream MCP servers on port 443 are permitted
 * inside the shared multi-tenant `nomsod-mini` container (`stdio` and `file://` are banned).
 */
export function isAllowedMiniUpstreamTransport(
  transport: string,
  rawUrl?: string
): { allowed: true; parsedUrl: URL } | { allowed: false; code: string } {
  if (transport.trim().toLowerCase() !== "streamable-http") {
    return { allowed: false, code: "upstream_transport_forbidden" };
  }
  if (!rawUrl || typeof rawUrl !== "string") {
    return { allowed: false, code: "upstream_url_required" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, code: "upstream_url_invalid" };
  }
  if (parsed.protocol !== "https:") {
    return { allowed: false, code: "upstream_protocol_forbidden" };
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    return { allowed: false, code: "upstream_port_forbidden" };
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, code: "upstream_userinfo_forbidden" };
  }
  return { allowed: true, parsedUrl: parsed };
}

export function isAdminDataAccessAllowed(
  cluster: Pick<MiniClusterRecord, "accessMode" | "onDemandGrantExpiresAtMs">,
  nowMs: number
): boolean {
  if (cluster.accessMode === "managed") return true;
  if (cluster.accessMode === "on-demand") {
    return (
      cluster.onDemandGrantExpiresAtMs !== undefined &&
      cluster.onDemandGrantExpiresAtMs > nowMs
    );
  }
  return false;
}

const ACCESS_MODE_RANK: Record<MiniAccessMode, number> = {
  disabled: 0,
  "on-demand": 1,
  managed: 2
};

/**
 * Enforces Decision 3a: remote Admin (`admin-mini` and `/admin-rpc`) may only downgrade
 * `accessMode` or shorten an active `on-demand` grant. Upgrading or granting `on-demand`
 * (`<= 24h`) requires the cluster owner on `/portal` or a local `kksm2-cli` override.
 */
export function validateAccessModeTransition(params: {
  callerKind: MiniAccessModeCallerKind;
  currentMode: MiniAccessMode;
  currentExpiresAtMs?: number;
  nextMode: MiniAccessMode;
  nextExpiresAtMs?: number;
  nowMs: number;
}): { ok: true; normalizedExpiresAtMs?: number } | { ok: false; httpStatus: 400 | 403; code: string } {
  const { callerKind, currentMode, currentExpiresAtMs, nextMode, nextExpiresAtMs, nowMs } = params;

  let normalizedExpiresAtMs: number | undefined;
  if (nextMode === "on-demand") {
    if (
      typeof nextExpiresAtMs !== "number" ||
      !Number.isFinite(nextExpiresAtMs) ||
      nextExpiresAtMs <= nowMs
    ) {
      return { ok: false, httpStatus: 400, code: "invalid_on_demand_expiry" };
    }
    if (callerKind === "owner" && nextExpiresAtMs > nowMs + MAX_ON_DEMAND_GRANT_TTL_MS) {
      return { ok: false, httpStatus: 400, code: "on_demand_ttl_exceeded" };
    }
    normalizedExpiresAtMs = Math.trunc(nextExpiresAtMs);
  } else if (nextExpiresAtMs !== undefined) {
    return { ok: false, httpStatus: 400, code: "unexpected_on_demand_expiry" };
  }

  if (callerKind === "admin-remote") {
    const effectiveCurrentRank =
      currentMode === "on-demand" &&
      (currentExpiresAtMs === undefined || currentExpiresAtMs <= nowMs)
        ? 0
        : ACCESS_MODE_RANK[currentMode];
    const nextRank = ACCESS_MODE_RANK[nextMode];
    if (nextRank > effectiveCurrentRank) {
      return { ok: false, httpStatus: 403, code: "access_mode_upgrade_forbidden" };
    }
    if (
      currentMode === "on-demand" &&
      nextMode === "on-demand" &&
      currentExpiresAtMs !== undefined &&
      normalizedExpiresAtMs !== undefined &&
      normalizedExpiresAtMs > currentExpiresAtMs
    ) {
      return { ok: false, httpStatus: 403, code: "access_mode_extension_forbidden" };
    }
  }

  return { ok: true, normalizedExpiresAtMs };
}

/**
 * Single shared live credential verifier used across OAuth refresh, MCP HTTP/SSE,
 * and portal endpoints. Enforces `issuedAtSeq >= max(minTokenSeq...)`, non-null
 * constant-time `googleSub`, active effective cluster status, and bound versions.
 */
export function verifyLiveCredential(
  snapshot: MiniRegistrySnapshot,
  targetClusterId: string,
  claims: MiniTokenClaims,
  nowMs: number
): MiniCredentialVerifyResult {
  if (!MINI_CLUSTER_ID_HEX_RE.test(targetClusterId) || !MINI_USER_ID_RE.test(claims.userId)) {
    return { ok: false, httpStatus: 401, code: "invalid_credential_scope" };
  }
  if (claims.boundClusterId !== undefined && claims.boundClusterId !== targetClusterId) {
    return { ok: false, httpStatus: 403, code: "token_cluster_mismatch" };
  }
  const user = snapshot.users.find(entry => entry.userId === claims.userId);
  if (!user) {
    return { ok: false, httpStatus: 401, code: "user_not_found" };
  }
  if (user.status === "revoked") {
    return { ok: false, httpStatus: 403, code: "user_revoked" };
  }
  if (user.status === "suspended") {
    return { ok: false, httpStatus: 403, code: "user_suspended" };
  }
  if (user.status !== "active" || user.googleSub === null) {
    return { ok: false, httpStatus: 403, code: "user_not_active" };
  }
  if (!constantTimeStringEqual(claims.googleSub, user.googleSub)) {
    return { ok: false, httpStatus: 403, code: "identity_mismatch" };
  }
  if (claims.userTokenVersion !== user.userTokenVersion) {
    return { ok: false, httpStatus: 401, code: "token_version_mismatch" };
  }

  const cluster = snapshot.clusters.find(entry => entry.clusterId === targetClusterId);
  if (!cluster) {
    return { ok: false, httpStatus: 404, code: "cluster_not_found" };
  }
  const owner = snapshot.users.find(entry => entry.userId === cluster.ownerUserId);
  if (!owner) {
    return { ok: false, httpStatus: 404, code: "owner_not_found" };
  }

  const effectiveStatus = computeEffectiveClusterStatus(cluster, owner, nowMs);
  if (effectiveStatus === "revoked") {
    return { ok: false, httpStatus: 403, code: "cluster_revoked" };
  }
  if (effectiveStatus === "suspended") {
    return { ok: false, httpStatus: 403, code: "cluster_suspended" };
  }
  if (effectiveStatus === "pending_activation") {
    return { ok: false, httpStatus: 403, code: "cluster_pending_activation" };
  }

  const membership = snapshot.memberships.find(
    entry => entry.userId === user.userId && entry.clusterId === cluster.clusterId
  );
  if (!membership || membership.status !== "active") {
    return { ok: false, httpStatus: 403, code: "membership_required" };
  }
  if (membership.role !== "owner" || cluster.ownerUserId !== user.userId) {
    return { ok: false, httpStatus: 403, code: "single_owner_mode_only" };
  }

  const requiredSeq = Math.max(
    user.minTokenSeq,
    owner.minTokenSeq,
    cluster.minTokenSeq,
    membership.minTokenSeq
  );
  if (claims.issuedAtSeq < requiredSeq) {
    return { ok: false, httpStatus: 401, code: "token_revoked" };
  }

  if (
    claims.clusterTokenVersion !== undefined &&
    claims.clusterTokenVersion !== cluster.clusterTokenVersion
  ) {
    return { ok: false, httpStatus: 401, code: "cluster_token_version_mismatch" };
  }
  if (
    claims.membershipTokenVersion !== undefined &&
    claims.membershipTokenVersion !== membership.membershipTokenVersion
  ) {
    return { ok: false, httpStatus: 401, code: "membership_token_version_mismatch" };
  }

  return { ok: true, user, owner, cluster, role: membership.role };
}

const ADMIN_CONTAINMENT_ACTIONS = new Set<MiniClusterAction>([
  "containment_read",
  "containment_write",
  "revoke_device",
  "downgrade_access_mode"
]);

const DATA_PLANE_ACTIONS = new Set<MiniClusterAction>([
  "data_read",
  "data_write",
  "invoke_device",
  "create_enroll_token",
  "export_cluster"
]);

/**
 * Forward-compatible authorization boundary (`Decision 2a`).
 * Enforces single-owner v2.1 lock, `(userId, clusterId)` matching (`404` on mismatch),
 * effective status checks, and `accessMode` gates.
 */
export function authorizeClusterAccess(
  snapshot: MiniRegistrySnapshot,
  principal: MiniAccessPrincipal,
  clusterId: string,
  action: MiniClusterAction,
  nowMs: number
): MiniAuthorizationResult {
  if (action === "add_member") {
    return { allowed: false, httpStatus: 403, code: "multi_user_sharing_disabled" };
  }
  if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
    return { allowed: false, httpStatus: 404, code: "cluster_not_found" };
  }
  const cluster = snapshot.clusters.find(entry => entry.clusterId === clusterId);
  if (!cluster) {
    return { allowed: false, httpStatus: 404, code: "cluster_not_found" };
  }
  const owner = snapshot.users.find(entry => entry.userId === cluster.ownerUserId);
  if (!owner) {
    return { allowed: false, httpStatus: 404, code: "owner_not_found" };
  }

  const effectiveStatus = computeEffectiveClusterStatus(cluster, owner, nowMs);

  if (principal.kind === "kksm2-cli") {
    return { allowed: true, role: "system", canonicalOwnerUserId: cluster.ownerUserId };
  }

  if (principal.kind === "admin-remote") {
    if (cluster.ownerUserId !== principal.expectedOwnerUserId) {
      return { allowed: false, httpStatus: 404, code: "cluster_owner_mismatch" };
    }
    if (action === "upgrade_access_mode") {
      return { allowed: false, httpStatus: 403, code: "access_mode_upgrade_forbidden" };
    }
    if (action === "set_default_cluster") {
      return { allowed: false, httpStatus: 403, code: "owner_only_action" };
    }
    if (ADMIN_CONTAINMENT_ACTIONS.has(action)) {
      return { allowed: true, role: "admin", canonicalOwnerUserId: cluster.ownerUserId };
    }
    if (DATA_PLANE_ACTIONS.has(action)) {
      if (!isAdminDataAccessAllowed(cluster, nowMs)) {
        return { allowed: false, httpStatus: 403, code: "access_mode_denied" };
      }
      if (
        (action === "invoke_device" || action === "create_enroll_token") &&
        effectiveStatus !== "active"
      ) {
        return { allowed: false, httpStatus: 403, code: `cluster_${effectiveStatus}` };
      }
      return { allowed: true, role: "admin", canonicalOwnerUserId: cluster.ownerUserId };
    }
    return { allowed: false, httpStatus: 403, code: "action_denied" };
  }

  const membership = snapshot.memberships.find(
    entry => entry.userId === principal.userId && entry.clusterId === cluster.clusterId
  );
  if (!membership || membership.status !== "active") {
    return { allowed: false, httpStatus: 404, code: "cluster_not_found" };
  }
  if (membership.role !== "owner" || cluster.ownerUserId !== principal.userId) {
    return { allowed: false, httpStatus: 403, code: "single_owner_mode_only" };
  }
  if (action === "containment_write") {
    return { allowed: false, httpStatus: 403, code: "admin_only_action" };
  }
  if (action === "containment_read" || action === "set_default_cluster") {
    if (cluster.status === "revoked" && action === "set_default_cluster") {
      return { allowed: false, httpStatus: 409, code: "cluster_revoked" };
    }
    return { allowed: true, role: "owner", canonicalOwnerUserId: cluster.ownerUserId };
  }
  if (effectiveStatus !== "active") {
    return { allowed: false, httpStatus: 403, code: `cluster_${effectiveStatus}` };
  }
  return { allowed: true, role: "owner", canonicalOwnerUserId: cluster.ownerUserId };
}

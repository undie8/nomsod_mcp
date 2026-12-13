import {
  MAX_ON_DEMAND_GRANT_TTL_MS,
  MINI_USER_ID_RE,
  type MiniAccessMode,
  type MiniClusterRecord
} from "../shared/mini-types.js";
import {
  appendAudit,
  dispatchMiniAdminRpcDataOp,
  errResult,
  okResult,
  optNumParam,
  optStrParam,
  resolveOwnedCluster,
  strParam,
  type AdminRpcDispatchContext,
  type AdminRpcOpOutcome,
  type MiniDeviceInvokeInput,
  type MiniDeviceInvoker
} from "./admin-rpc-data-ops.js";
import type { MiniServerContext } from "./server.js";
import { sanitizeClusterForApi, sanitizeUserForApi } from "./ui-shared.js";

export type { AdminRpcDispatchContext, AdminRpcOpOutcome, MiniDeviceInvokeInput, MiniDeviceInvoker };

const VALID_ACCESS_MODES = new Set<string>(["managed", "on-demand", "disabled"]);

function collectOnlineWireIds(ctx: MiniServerContext, clusters: readonly MiniClusterRecord[]): Set<string> {
  const set = new Set<string>();
  for (const c of clusters) {
    for (const dev of ctx.hub.listClusterDevices(c.clusterId)) {
      set.add(dev.wireDeviceId);
    }
  }
  return set;
}

function parseAccessModeParams(
  params: Record<string, unknown>,
  nowMs: number
):
  | { ok: true; accessMode: MiniAccessMode; onDemandGrantExpiresAtMs?: number }
  | { ok: false; outcome: AdminRpcOpOutcome } {
  const mode = strParam(params, "accessMode");
  if (!VALID_ACCESS_MODES.has(mode)) {
    return { ok: false, outcome: errResult(400, "invalid_access_mode", "Invalid accessMode") };
  }
  const accessMode = mode as MiniAccessMode;
  if (accessMode !== "on-demand") {
    return { ok: true, accessMode };
  }
  const ttlHours = optNumParam(params, "ttlHours");
  const explicitExp = optNumParam(params, "onDemandGrantExpiresAtMs");
  if (ttlHours !== undefined) {
    if (ttlHours <= 0) {
      return { ok: false, outcome: errResult(400, "invalid_on_demand_ttl", "ttlHours must be positive") };
    }
    const ttlMs = Math.round(ttlHours * 3_600_000);
    if (ttlMs > MAX_ON_DEMAND_GRANT_TTL_MS) {
      return {
        ok: false,
        outcome: errResult(400, "on_demand_ttl_exceeded", "on-demand grant cannot exceed 24 hours")
      };
    }
    return { ok: true, accessMode, onDemandGrantExpiresAtMs: nowMs + ttlMs };
  }
  if (explicitExp !== undefined) {
    const delta = explicitExp - nowMs;
    if (delta <= 0) {
      return {
        ok: false,
        outcome: errResult(400, "invalid_on_demand_ttl", "onDemandGrantExpiresAtMs must be in the future")
      };
    }
    if (delta > MAX_ON_DEMAND_GRANT_TTL_MS) {
      return {
        ok: false,
        outcome: errResult(400, "on_demand_ttl_exceeded", "on-demand grant cannot exceed 24 hours")
      };
    }
    return { ok: true, accessMode, onDemandGrantExpiresAtMs: Math.trunc(explicitExp) };
  }
  return {
    ok: false,
    outcome: errResult(400, "on_demand_expiry_required", "Provide ttlHours or onDemandGrantExpiresAtMs")
  };
}

export async function dispatchMiniAdminRpcOp(d: AdminRpcDispatchContext): Promise<AdminRpcOpOutcome> {
  const { ctx, op, params, actorId, nowMs } = d;

  switch (op) {
    case "mini.admin.list_users": {
      const snapshot = ctx.registry.getSnapshot();
      const onlineWireIds = collectOnlineWireIds(ctx, snapshot.clusters);
      const users = snapshot.users
        .slice()
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .map(u =>
          sanitizeUserForApi(
            u,
            snapshot.clusters.filter(c => c.ownerUserId === u.userId),
            snapshot.devices,
            onlineWireIds,
            nowMs
          )
        );
      await appendAudit(d, { outcome: "ok", detail: { count: users.length } });
      return okResult({ users });
    }

    case "mini.admin.get_user": {
      const userId = strParam(params, "userId");
      if (!MINI_USER_ID_RE.test(userId)) {
        await appendAudit(d, { outcome: "denied", reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const snapshot = ctx.registry.getSnapshot();
      const user = snapshot.users.find(u => u.userId === userId);
      if (!user) {
        await appendAudit(d, { outcome: "denied", targetUserId: userId, reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const clusters = snapshot.clusters.filter(c => c.ownerUserId === userId);
      const onlineWireIds = collectOnlineWireIds(ctx, clusters);
      const sanitized = sanitizeUserForApi(user, clusters, snapshot.devices, onlineWireIds, nowMs);
      await appendAudit(d, { outcome: "ok", targetUserId: userId });
      return okResult({ user: sanitized });
    }

    case "mini.admin.list_clusters":
    case "mini.list_clusters": {
      const filterUserId = optStrParam(params, "userId");
      if (filterUserId && !MINI_USER_ID_RE.test(filterUserId)) {
        await appendAudit(d, { outcome: "denied", reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const snapshot = ctx.registry.getSnapshot();
      const usersById = new Map(snapshot.users.map(u => [u.userId, u]));
      if (filterUserId && !usersById.has(filterUserId)) {
        await appendAudit(d, { outcome: "denied", targetUserId: filterUserId, reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const rawClusters = filterUserId
        ? snapshot.clusters.filter(c => c.ownerUserId === filterUserId)
        : snapshot.clusters;
      const onlineWireIds = collectOnlineWireIds(ctx, rawClusters);
      const clusters = rawClusters
        .slice()
        .sort((a, b) => a.createdAtMs - b.createdAtMs)
        .flatMap(c => {
          const owner = usersById.get(c.ownerUserId);
          if (!owner) return [];
          return [
            sanitizeClusterForApi(
              c,
              owner,
              snapshot.devices.filter(dev => dev.clusterId === c.clusterId),
              onlineWireIds,
              nowMs
            )
          ];
        });
      await appendAudit(d, {
        outcome: "ok",
        ...(filterUserId ? { targetUserId: filterUserId } : {}),
        detail: { count: clusters.length }
      });
      return okResult({ clusters });
    }

    case "mini.admin.create_user_invite": {
      const email = strParam(params, "email");
      const displayName = strParam(params, "displayName");
      const initialSlug = strParam(params, "initialSlug");
      const initialClusterName = optStrParam(params, "initialClusterName");
      const created = await ctx.registry.inviteUser({
        email,
        displayName,
        initialSlug,
        initialClusterName,
        actorId,
        nowMs
      });
      await appendAudit(d, {
        outcome: "ok",
        targetUserId: created.user.userId,
        clusterId: created.cluster.clusterId,
        detail: { slug: created.cluster.slug }
      });
      return okResult(
        {
          user: sanitizeUserForApi(created.user, [created.cluster], [], new Set(), nowMs),
          cluster: sanitizeClusterForApi(created.cluster, created.user, [], new Set(), nowMs),
          gmailDuplicateEmails: created.gmailDuplicateEmails
        },
        201
      );
    }

    case "mini.admin.set_user_status": {
      const userId = strParam(params, "userId");
      if (!MINI_USER_ID_RE.test(userId)) {
        await appendAudit(d, { outcome: "denied", reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const rawStatus = strParam(params, "status");
      if (rawStatus !== "active" && rawStatus !== "suspended" && rawStatus !== "revoked") {
        await appendAudit(d, { outcome: "denied", targetUserId: userId, reason: "invalid_status" });
        return errResult(400, "invalid_status");
      }
      const reason = optStrParam(params, "reason");
      const updated = await ctx.registry.setUserStatus({ userId, status: rawStatus, reason, actorId, nowMs });
      await appendAudit(d, {
        outcome: "ok",
        targetUserId: userId,
        reason,
        detail: { status: updated.status }
      });
      return okResult({ userId: updated.userId, status: updated.status });
    }

    case "mini.admin.reset_user_sub": {
      const userId = strParam(params, "userId");
      if (!MINI_USER_ID_RE.test(userId)) {
        await appendAudit(d, { outcome: "denied", reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const reason = strParam(params, "reason");
      const rebindTtlMs =
        optNumParam(params, "rebindTtlMs") ??
        (() => {
          const mins = optNumParam(params, "rebindTtlMinutes");
          return mins !== undefined ? Math.round(mins * 60_000) : undefined;
        })();
      const revokeDevices = params.revokeDevices === true;
      const reset = await ctx.registry.resetUserSub({
        userId,
        reason,
        actorId,
        rebindTtlMs,
        revokeDevices,
        nowMs
      });
      await appendAudit(d, {
        outcome: "ok",
        targetUserId: userId,
        reason,
        detail: { rebindExpiresAtMs: reset.user.rebindExpiresAtMs ?? null, revokeDevices }
      });
      return okResult({
        userId: reset.user.userId,
        rebindExpiresAtMs: reset.user.rebindExpiresAtMs ?? null
      });
    }

    case "mini.admin.create_cluster": {
      const userId = strParam(params, "userId") || strParam(params, "ownerUserId");
      if (!MINI_USER_ID_RE.test(userId)) {
        await appendAudit(d, { outcome: "denied", reason: "user_not_found" });
        return errResult(404, "user_not_found");
      }
      const slug = strParam(params, "slug");
      const displayName = optStrParam(params, "displayName") ?? slug;
      const created = await ctx.registry.createCluster({
        ownerUserId: userId,
        slug,
        displayName,
        actorId,
        nowMs
      });
      const owner = ctx.registry.findUserById(userId)!;
      await appendAudit(d, {
        outcome: "ok",
        targetUserId: userId,
        clusterId: created.clusterId,
        detail: { slug: created.slug }
      });
      return okResult({ cluster: sanitizeClusterForApi(created, owner, [], new Set(), nowMs) }, 201);
    }

    case "mini.admin.set_cluster_status": {
      const target = resolveOwnedCluster(ctx, params);
      if (!target) {
        await appendAudit(d, { outcome: "denied", reason: "cluster_not_found" });
        return errResult(404, "cluster_not_found");
      }
      const rawStatus = strParam(params, "status");
      if (rawStatus !== "active" && rawStatus !== "suspended" && rawStatus !== "revoked") {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: target.userId,
          clusterId: target.clusterId,
          reason: "invalid_status"
        });
        return errResult(400, "invalid_status");
      }
      const reason = optStrParam(params, "reason");
      const updated = await ctx.registry.setClusterStatus({
        userId: target.userId,
        clusterId: target.clusterId,
        status: rawStatus,
        reason,
        actorId,
        nowMs
      });
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: target.userId,
        clusterId: target.clusterId,
        reason,
        detail: { status: updated.status },
        mirrorToOwner: true
      });
      return okResult({ clusterId: updated.clusterId, status: updated.status });
    }

    case "mini.admin.set_cluster_quotas": {
      const target = resolveOwnedCluster(ctx, params);
      if (!target) {
        await appendAudit(d, { outcome: "denied", reason: "cluster_not_found" });
        return errResult(404, "cluster_not_found");
      }
      const rawQuotas =
        params.quotas && typeof params.quotas === "object" && !Array.isArray(params.quotas)
          ? (params.quotas as Record<string, unknown>)
          : params;
      const quotas: { maxDevices?: number; maxStorageBytes?: number; maxFiles?: number } = {};
      const maxDevices = optNumParam(rawQuotas, "maxDevices");
      const maxStorageBytes = optNumParam(rawQuotas, "maxStorageBytes");
      const maxFiles = optNumParam(rawQuotas, "maxFiles");
      if (maxDevices !== undefined) quotas.maxDevices = maxDevices;
      if (maxStorageBytes !== undefined) quotas.maxStorageBytes = maxStorageBytes;
      if (maxFiles !== undefined) quotas.maxFiles = maxFiles;
      if (Object.keys(quotas).length === 0) {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: target.userId,
          clusterId: target.clusterId,
          reason: "empty_quotas"
        });
        return errResult(400, "empty_quotas");
      }
      const updated = await ctx.registry.setClusterQuotas({
        userId: target.userId,
        clusterId: target.clusterId,
        quotas,
        nowMs
      });
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: target.userId,
        clusterId: target.clusterId,
        detail: { quotas: updated.quotas }
      });
      return okResult({ clusterId: updated.clusterId, quotas: updated.quotas });
    }

    case "mini.admin.revoke_device": {
      const target = resolveOwnedCluster(ctx, params);
      if (!target) {
        await appendAudit(d, { outcome: "denied", reason: "cluster_not_found" });
        return errResult(404, "cluster_not_found");
      }
      const innerDeviceId = strParam(params, "innerDeviceId") || strParam(params, "deviceId");
      if (!innerDeviceId) {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: target.userId,
          clusterId: target.clusterId,
          reason: "missing_device_id"
        });
        return errResult(400, "missing_device_id");
      }
      const revoked = await ctx.registry.revokeDevice({
        userId: target.userId,
        clusterId: target.clusterId,
        innerDeviceId,
        actorId,
        nowMs
      });
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: target.userId,
        clusterId: target.clusterId,
        innerDeviceId: revoked.innerDeviceId,
        mirrorToOwner: true
      });
      return okResult({ clusterId: target.clusterId, innerDeviceId: revoked.innerDeviceId, status: revoked.status });
    }

    case "mini.admin.set_cluster_access_mode": {
      const target = resolveOwnedCluster(ctx, params);
      if (!target) {
        await appendAudit(d, { outcome: "denied", reason: "cluster_not_found" });
        return errResult(404, "cluster_not_found");
      }
      const parsed = parseAccessModeParams(params, nowMs);
      if (!parsed.ok) {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: target.userId,
          clusterId: target.clusterId,
          reason: parsed.outcome.body.ok ? "invalid_access_mode" : parsed.outcome.body.error
        });
        return parsed.outcome;
      }
      const updated = await ctx.registry.setClusterAccessMode({
        userId: target.userId,
        clusterId: target.clusterId,
        callerKind: "admin-remote",
        accessMode: parsed.accessMode,
        onDemandGrantExpiresAtMs: parsed.onDemandGrantExpiresAtMs,
        nowMs
      });
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: target.userId,
        clusterId: target.clusterId,
        detail: {
          accessMode: updated.accessMode,
          onDemandGrantExpiresAtMs: updated.onDemandGrantExpiresAtMs ?? null
        },
        mirrorToOwner: true
      });
      return okResult({
        clusterId: updated.clusterId,
        accessMode: updated.accessMode,
        onDemandGrantExpiresAtMs: updated.onDemandGrantExpiresAtMs ?? null
      });
    }

    default:
      return dispatchMiniAdminRpcDataOp(d, op);
  }
}

import { randomBytes } from "node:crypto";
import { formatMiniDeviceId, parseMiniDeviceId } from "../shared/device-visibility.js";
import {
  MINI_ADMIN_RPC_MAX_TIMEOUT_MS,
  MiniExportTicketResultSchema,
  MiniRelayTestResultSchema,
  type MiniAdminRpcOp
} from "../shared/mini-contracts.js";
import {
  MINI_CLUSTER_ID_HEX_RE,
  MINI_USER_ID_RE,
  computeEffectiveClusterStatus,
  type MiniActorId,
  type MiniClusterRecord,
  type MiniUserRecord
} from "../shared/mini-types.js";
import { buildClusterOverviewPayload } from "./cluster-api.js";
import {
  getRawTenantRelayForTest,
  getTenantMemory,
  getTenantPolicy,
  getTenantSession,
  getTenantSkill,
  listTenantActivity,
  listTenantBackups,
  setTenantSessionStatus,
  toggleTenantRelay,
  toggleTenantUpstream
} from "./cluster-store-fs.js";
import {
  authorizeClusterAccess,
  isAllowedMiniAgentMethod,
  type MiniClusterAction
} from "./mini-policy.js";
import { testMiniRelayEndpoint, type MiniDnsLookup } from "./mini-ssrf.js";
import type { MiniServerContext } from "./server.js";

const MIN_INVOKE_TIMEOUT_MS = 1_000;
const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;

export interface MiniDeviceInvokeInput {
  clusterId: string;
  innerDeviceId: string;
  wireDeviceId: string;
  method: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
}

export type MiniDeviceInvoker = (input: MiniDeviceInvokeInput) => Promise<unknown>;

export interface AdminRpcDispatchContext {
  ctx: MiniServerContext;
  op: MiniAdminRpcOp;
  params: Record<string, unknown>;
  keyId: string;
  claimedActorEmail: string;
  actorId: MiniActorId;
  nowMs: number;
  relayLookupHost?: MiniDnsLookup;
  extraBlockedIps?: Iterable<string>;
  invokeDevice?: MiniDeviceInvoker;
}

export interface AdminRpcOpOutcome {
  httpStatus: number;
  body: { ok: true; result: unknown } | { ok: false; error: string; message: string };
}

export type MiniAdminRpcDataOp =
  | "mini.admin.create_enroll_token"
  | "mini.admin.create_export_ticket"
  | "mini.admin.cluster_overview"
  | "mini.admin.cluster_get_session"
  | "mini.admin.cluster_set_session_status"
  | "mini.admin.cluster_get_memory"
  | "mini.admin.cluster_get_policy"
  | "mini.admin.cluster_get_skill"
  | "mini.admin.cluster_list_backups"
  | "mini.admin.cluster_list_activity"
  | "mini.admin.cluster_toggle_upstream"
  | "mini.admin.cluster_toggle_relay"
  | "mini.admin.cluster_test_relay"
  | "mini.list_devices"
  | "mini.invoke";

export function strParam(params: Record<string, unknown>, key: string): string {
  const val = params[key];
  return typeof val === "string" ? val.trim() : "";
}

export function optStrParam(params: Record<string, unknown>, key: string): string | undefined {
  const val = strParam(params, key);
  return val.length > 0 ? val : undefined;
}

export function optNumParam(params: Record<string, unknown>, key: string): number | undefined {
  const val = params[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function clampInvokeTimeout(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_INVOKE_TIMEOUT_MS;
  return Math.min(MINI_ADMIN_RPC_MAX_TIMEOUT_MS, Math.max(MIN_INVOKE_TIMEOUT_MS, Math.trunc(raw)));
}

export function okResult(result: unknown, httpStatus = 200): AdminRpcOpOutcome {
  return { httpStatus, body: { ok: true, result } };
}

export function errResult(httpStatus: number, error: string, message = error): AdminRpcOpOutcome {
  return { httpStatus, body: { ok: false, error, message } };
}

export async function appendAudit(
  d: AdminRpcDispatchContext,
  entry: {
    outcome: "ok" | "denied" | "error";
    targetUserId?: string;
    targetOwnerId?: string;
    clusterId?: string;
    innerDeviceId?: string;
    reason?: string;
    detail?: Record<string, unknown>;
    mirrorToOwner?: boolean;
  },
  extraSecrets?: Iterable<string>
): Promise<void> {
  const base = {
    event: d.op,
    outcome: entry.outcome,
    tsMs: d.nowMs,
    authChannel: "main-ed25519" as const,
    keyId: d.keyId,
    actorId: d.actorId,
    claimedActorEmail: d.claimedActorEmail,
    ...(entry.targetUserId ? { targetUserId: entry.targetUserId } : {}),
    ...(entry.targetOwnerId ? { targetOwnerId: entry.targetOwnerId } : {}),
    ...(entry.clusterId ? { clusterId: entry.clusterId } : {}),
    ...(entry.innerDeviceId ? { innerDeviceId: entry.innerDeviceId } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.detail ? { detail: entry.detail } : {})
  };
  await d.ctx.audit.adminRpc.append(base, extraSecrets);
  if (entry.mirrorToOwner && entry.clusterId) {
    await d.ctx.audit.appendTenantOwnerVisibleEvent(entry.clusterId, base, extraSecrets);
  }
}

export function resolveOwnedCluster(
  ctx: MiniServerContext,
  params: Record<string, unknown>
): { userId: string; clusterId: string; user: MiniUserRecord; cluster: MiniClusterRecord } | null {
  const userId = strParam(params, "userId") || strParam(params, "ownerUserId");
  const clusterId = strParam(params, "clusterId");
  if (!MINI_USER_ID_RE.test(userId) || !MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
    return null;
  }
  const snapshot = ctx.registry.getSnapshot();
  const user = snapshot.users.find(u => u.userId === userId);
  const cluster = snapshot.clusters.find(c => c.clusterId === clusterId && c.ownerUserId === userId);
  if (!user || !cluster) return null;
  return { userId, clusterId, user, cluster };
}

async function gateOwnedClusterData(
  d: AdminRpcDispatchContext,
  action: MiniClusterAction
): Promise<
  | { ok: true; userId: string; clusterId: string; user: MiniUserRecord; cluster: MiniClusterRecord }
  | { ok: false; outcome: AdminRpcOpOutcome }
> {
  const target = resolveOwnedCluster(d.ctx, d.params);
  if (!target) {
    await appendAudit(d, { outcome: "denied", reason: "cluster_not_found" });
    return { ok: false, outcome: errResult(404, "cluster_not_found") };
  }
  const snapshot = d.ctx.registry.getSnapshot();
  const decision = authorizeClusterAccess(
    snapshot,
    { kind: "admin-remote", expectedOwnerUserId: target.userId },
    target.clusterId,
    action,
    d.nowMs
  );
  if (!decision.allowed) {
    await appendAudit(d, {
      outcome: "denied",
      targetOwnerId: target.userId,
      clusterId: target.clusterId,
      reason: decision.code,
      mirrorToOwner: true
    });
    return {
      ok: false,
      outcome: errResult(
        decision.httpStatus,
        decision.code,
        decision.code === "access_mode_denied"
          ? "Remote admin data access is disabled for this cluster. Containment controls remain available."
          : decision.code
      )
    };
  }
  return { ok: true, ...target };
}

async function runWithAbortAndTimeout<T>(
  controller: AbortController,
  timeoutMs: number,
  work: () => Promise<T>
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = () => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "rpc_aborted"));
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort(new Error("rpc_timeout"));
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([work(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function dispatchMiniAdminRpcDataOp(
  d: AdminRpcDispatchContext,
  op: MiniAdminRpcDataOp
): Promise<AdminRpcOpOutcome> {
  const { ctx, params, actorId, nowMs } = d;

  switch (op) {
    case "mini.admin.create_enroll_token": {
      const gated = await gateOwnedClusterData(d, "create_enroll_token");
      if (!gated.ok) return gated.outcome;
      const label = optStrParam(params, "label");
      const ttlMs = optNumParam(params, "ttlMs");
      const issued = await ctx.registry.createEnrollToken({
        userId: gated.userId,
        clusterId: gated.clusterId,
        actorId,
        label,
        ttlMs,
        nowMs
      });
      await appendAudit(
        d,
        {
          outcome: "ok",
          targetOwnerId: gated.userId,
          clusterId: gated.clusterId,
          detail: { label: issued.record.label ?? null, expiresAtMs: issued.record.expiresAtMs },
          mirrorToOwner: true
        },
        [issued.plaintextToken]
      );
      return okResult({
        clusterId: gated.clusterId,
        enrollToken: issued.plaintextToken,
        expiresAtMs: issued.record.expiresAtMs,
        wsUrl: `${ctx.miniPublicUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:")}/agent`,
        mcpUrl: `${ctx.miniPublicUrl}/c/${gated.clusterId}/mcp`
      });
    }

    case "mini.admin.create_export_ticket": {
      const gated = await gateOwnedClusterData(d, "export_cluster");
      if (!gated.ok) return gated.outcome;
      const ttlMs = optNumParam(params, "ttlMs");
      const ticket = ctx.exportTickets.issue({
        clusterId: gated.clusterId,
        claimedActorEmail: d.claimedActorEmail,
        surface: "admin-rpc",
        keyId: d.keyId,
        ttlMs
      });
      const result = MiniExportTicketResultSchema.parse({
        ticketId: ticket.ticketId,
        downloadPath: `/admin-rpc/exports/${ticket.ticketId}`,
        filename: ticket.filename,
        expiresAtMs: ticket.expiresAtMs
      });
      await appendAudit(
        d,
        {
          outcome: "ok",
          targetOwnerId: gated.userId,
          clusterId: gated.clusterId,
          detail: { filename: result.filename, expiresAtMs: result.expiresAtMs },
          mirrorToOwner: true
        },
        [result.ticketId]
      );
      return okResult(result);
    }

    case "mini.admin.cluster_overview": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const query = strParam(params, "q");
      const payload = await buildClusterOverviewPayload(ctx, gated.clusterId, query, nowMs);
      if (!payload) {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: gated.userId,
          clusterId: gated.clusterId,
          reason: "cluster_not_found"
        });
        return errResult(404, "cluster_not_found");
      }
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        mirrorToOwner: true
      });
      return okResult(payload);
    }

    case "mini.admin.cluster_get_session": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const id = strParam(params, "sessionId") || strParam(params, "id");
      if (!id) return errResult(400, "missing_id");
      const session = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        getTenantSession(ctx.tenantsRoot, gated.clusterId, id)
      );
      if (!session) return errResult(404, "session_not_found");
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        detail: { id },
        mirrorToOwner: true
      });
      return okResult({ session });
    }

    case "mini.admin.cluster_set_session_status": {
      const gated = await gateOwnedClusterData(d, "data_write");
      if (!gated.ok) return gated.outcome;
      const id = strParam(params, "sessionId") || strParam(params, "id");
      const rawStatus = strParam(params, "status");
      if (!id || (rawStatus !== "active" && rawStatus !== "done")) {
        return errResult(400, "invalid_request");
      }
      const session = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        setTenantSessionStatus(ctx.tenantsRoot, gated.clusterId, id, rawStatus, nowMs)
      );
      if (!session) return errResult(404, "session_not_found");
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        detail: { sessionId: id, status: rawStatus },
        mirrorToOwner: true
      });
      return okResult({ session });
    }

    case "mini.admin.cluster_get_memory": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const id = strParam(params, "memoryId") || strParam(params, "id");
      if (!id) return errResult(400, "missing_id");
      const memory = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        getTenantMemory(ctx.tenantsRoot, gated.clusterId, id)
      );
      if (!memory) return errResult(404, "memory_not_found");
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        detail: { id },
        mirrorToOwner: true
      });
      return okResult({ memory });
    }

    case "mini.admin.cluster_get_policy": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const policy = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        getTenantPolicy(ctx.tenantsRoot, gated.clusterId)
      );
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        mirrorToOwner: true
      });
      return okResult(policy);
    }

    case "mini.admin.cluster_get_skill": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const name = strParam(params, "name");
      const file = optStrParam(params, "file");
      if (!name) return errResult(400, "missing_name");
      const skill = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        getTenantSkill(ctx.tenantsRoot, gated.clusterId, name, file)
      );
      if (!skill) return errResult(404, "skill_not_found");
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        detail: { name },
        mirrorToOwner: true
      });
      return okResult(skill);
    }

    case "mini.admin.cluster_list_backups": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const backups = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        listTenantBackups(ctx.tenantsRoot, gated.clusterId)
      );
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        mirrorToOwner: true
      });
      return okResult({ backups });
    }

    case "mini.admin.cluster_list_activity": {
      const gated = await gateOwnedClusterData(d, "data_read");
      if (!gated.ok) return gated.outcome;
      const limit = optNumParam(params, "limit") ?? 80;
      const onlyErrors = params.onlyErrors === true;
      const reqId = optStrParam(params, "reqId");
      const q = optStrParam(params, "q");
      const entries = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        listTenantActivity(ctx.tenantsRoot, gated.clusterId, { limit, onlyErrors, reqId, q })
      );
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        mirrorToOwner: true
      });
      return okResult({ entries });
    }

    case "mini.admin.cluster_toggle_upstream": {
      const gated = await gateOwnedClusterData(d, "data_write");
      if (!gated.ok) return gated.outcome;
      const id = strParam(params, "id");
      if (!id || typeof params.enabled !== "boolean") return errResult(400, "invalid_request");
      const enabled = params.enabled;
      const upstream = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        toggleTenantUpstream(ctx.tenantsRoot, gated.clusterId, id, enabled, nowMs)
      );
      if (!upstream) return errResult(404, "upstream_not_found");
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        detail: { id, enabled },
        mirrorToOwner: true
      });
      return okResult({ upstream });
    }

    case "mini.admin.cluster_toggle_relay": {
      const gated = await gateOwnedClusterData(d, "data_write");
      if (!gated.ok) return gated.outcome;
      const id = strParam(params, "id");
      if (!id || typeof params.enabled !== "boolean") return errResult(400, "invalid_request");
      const enabled = params.enabled;
      const relay = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        toggleTenantRelay(ctx.tenantsRoot, gated.clusterId, id, enabled, nowMs)
      );
      if (!relay) return errResult(404, "relay_not_found");
      await appendAudit(d, {
        outcome: "ok",
        targetOwnerId: gated.userId,
        clusterId: gated.clusterId,
        detail: { id, enabled },
        mirrorToOwner: true
      });
      return okResult({ relay });
    }

    case "mini.admin.cluster_test_relay": {
      const gated = await gateOwnedClusterData(d, "data_write");
      if (!gated.ok) return gated.outcome;
      const id = strParam(params, "id");
      if (!id) return errResult(400, "invalid_request");
      const relay = await ctx.tenantManager.withTenant(gated.clusterId, () =>
        getRawTenantRelayForTest(ctx.tenantsRoot, gated.clusterId, id)
      );
      if (!relay) return errResult(404, "relay_not_found");
      if (!relay.targetUrl) return errResult(400, "relay_url_missing");
      const result = MiniRelayTestResultSchema.parse(
        await testMiniRelayEndpoint(relay.targetUrl, {
          lookupHost: d.relayLookupHost,
          extraBlockedIps: d.extraBlockedIps ? new Set(d.extraBlockedIps) : undefined,
          now: () => nowMs
        })
      );
      await appendAudit(
        d,
        {
          outcome: result.ok ? "ok" : "error",
          targetOwnerId: gated.userId,
          clusterId: gated.clusterId,
          detail: {
            id,
            ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
            ...(result.errorClass ? { errorClass: result.errorClass } : {})
          },
          mirrorToOwner: true
        },
        [relay.targetUrl]
      );
      return okResult(result);
    }

    case "mini.list_devices": {
      const filterUserId = optStrParam(params, "userId");
      const filterClusterId = optStrParam(params, "clusterId");
      const includeRevoked = params.includeRevoked === true;
      const snapshot = ctx.registry.getSnapshot();
      const usersById = new Map(snapshot.users.map(u => [u.userId, u]));
      const clustersById = new Map(snapshot.clusters.map(c => [c.clusterId, c]));
      const devices = snapshot.devices.flatMap(dev => {
        if (!includeRevoked && dev.status === "revoked") return [];
        const cluster = clustersById.get(dev.clusterId);
        if (!cluster) return [];
        const owner = usersById.get(cluster.ownerUserId);
        if (!owner) return [];
        if (filterUserId && cluster.ownerUserId !== filterUserId) return [];
        if (filterClusterId && cluster.clusterId !== filterClusterId) return [];
        const wireDeviceId = formatMiniDeviceId(cluster.clusterId, dev.innerDeviceId);
        const live = ctx.hub.getDevice(cluster.clusterId, dev.innerDeviceId);
        const effectiveStatus = computeEffectiveClusterStatus(cluster, owner, nowMs);
        return [
          {
            deviceId: wireDeviceId,
            wireDeviceId,
            innerDeviceId: dev.innerDeviceId,
            deviceKind: "mini" as const,
            isMiniNode: true as const,
            clusterId: cluster.clusterId,
            miniClusterId: cluster.clusterId,
            miniClusterSlug: cluster.slug,
            ownerUserId: cluster.ownerUserId,
            displayName: dev.displayName,
            platform: dev.platform,
            arch: "",
            version: live?.agentVersion ?? dev.lastAgentVersion ?? "",
            status: dev.status,
            clusterStatus: effectiveStatus,
            accessMode: cluster.accessMode,
            online: Boolean(live) && dev.status === "active" && effectiveStatus === "active",
            lastSeenAt: live ? new Date(live.connectedAtMs).toISOString() : undefined
          }
        ];
      });
      await appendAudit(d, { outcome: "ok", detail: { count: devices.length } });
      return okResult({ devices });
    }

    case "mini.invoke": {
      const rawWireId = optStrParam(params, "wireDeviceId") ?? optStrParam(params, "deviceId");
      let clusterId = strParam(params, "clusterId");
      let innerDeviceId = strParam(params, "innerDeviceId");
      if (rawWireId && (!clusterId || !innerDeviceId)) {
        const parsed = parseMiniDeviceId(rawWireId);
        if (!parsed || parsed.isNestedExternal) {
          await appendAudit(d, { outcome: "denied", reason: "invalid_device_id" });
          return errResult(400, "invalid_device_id");
        }
        clusterId = parsed.clusterId;
        innerDeviceId = parsed.innerDeviceId;
      }
      if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId) || !innerDeviceId) {
        await appendAudit(d, { outcome: "denied", reason: "invalid_device_id" });
        return errResult(400, "invalid_device_id");
      }
      const method = strParam(params, "method");
      if (!method) {
        return errResult(400, "missing_method");
      }
      const snapshot = ctx.registry.getSnapshot();
      const cluster = snapshot.clusters.find(c => c.clusterId === clusterId);
      const owner = cluster ? snapshot.users.find(u => u.userId === cluster.ownerUserId) : undefined;
      const expectedUserId = optStrParam(params, "userId");
      if (!cluster || !owner || (expectedUserId && cluster.ownerUserId !== expectedUserId)) {
        await appendAudit(d, { outcome: "denied", reason: "cluster_not_found" });
        return errResult(404, "cluster_not_found");
      }
      if (!isAllowedMiniAgentMethod(method)) {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: owner.userId,
          clusterId,
          innerDeviceId,
          reason: "agent_method_denied",
          detail: { method },
          mirrorToOwner: true
        });
        return errResult(403, "agent_method_denied", `Agent method "${method}" is forbidden in Mini mode`);
      }
      const effectiveStatus = computeEffectiveClusterStatus(cluster, owner, nowMs);
      if (effectiveStatus !== "active") {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: owner.userId,
          clusterId,
          innerDeviceId,
          reason: "cluster_not_active",
          detail: { method, effectiveStatus },
          mirrorToOwner: true
        });
        return errResult(403, "cluster_not_active", `Cluster status is ${effectiveStatus}`);
      }
      const decision = authorizeClusterAccess(
        snapshot,
        { kind: "admin-remote", expectedOwnerUserId: owner.userId },
        clusterId,
        "invoke_device",
        nowMs
      );
      if (!decision.allowed) {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: owner.userId,
          clusterId,
          innerDeviceId,
          reason: decision.code,
          detail: { method },
          mirrorToOwner: true
        });
        return errResult(decision.httpStatus, decision.code);
      }
      const deviceRec = snapshot.devices.find(
        dev => dev.clusterId === clusterId && dev.innerDeviceId === innerDeviceId
      );
      if (!deviceRec || deviceRec.status !== "active") {
        await appendAudit(d, {
          outcome: "denied",
          targetOwnerId: owner.userId,
          clusterId,
          innerDeviceId,
          reason: "device_not_active",
          detail: { method },
          mirrorToOwner: true
        });
        return errResult(404, "device_not_active");
      }
      const rawArgs = params.args ?? params.params ?? {};
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return errResult(400, "invalid_args");
      }
      const timeoutMs = clampInvokeTimeout(optNumParam(params, "timeoutMs"));
      const wireDeviceId = formatMiniDeviceId(clusterId, innerDeviceId);
      const rpcId = d.invokeDevice ? `rpc_${randomBytes(12).toString("base64url")}` : null;
      const controller = d.invokeDevice ? new AbortController() : null;
      if (rpcId && controller) {
        ctx.hub.registerPendingRpc({ rpcId, clusterId, innerDeviceId, controller });
      }
      try {
        let output: unknown;
        if (d.invokeDevice && controller) {
          output = await runWithAbortAndTimeout(controller, timeoutMs, () =>
            d.invokeDevice!({
              clusterId,
              innerDeviceId,
              wireDeviceId,
              method,
              args: rawArgs as Record<string, unknown>,
              timeoutMs,
              signal: controller.signal
            })
          );
        } else {
          output = await ctx.hub.invokeDevice({
            clusterId,
            innerDeviceId,
            method,
            params: rawArgs,
            timeoutMs,
            callerUserId: owner.userId
          });
        }
        await appendAudit(d, {
          outcome: "ok",
          targetOwnerId: owner.userId,
          clusterId,
          innerDeviceId,
          detail: { method, timeoutMs },
          mirrorToOwner: true
        });
        return okResult({ wireDeviceId, method, timeoutMs, output });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "invoke_failed";
        const errCode = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
        const isTimeout = errCode === "rpc_timeout" || msg === "rpc_timeout";
        await appendAudit(d, {
          outcome: "error",
          targetOwnerId: owner.userId,
          clusterId,
          innerDeviceId,
          reason: isTimeout ? "rpc_timeout" : "invoke_failed",
          detail: { method, timeoutMs },
          mirrorToOwner: true
        });
        if (isTimeout) {
          return errResult(504, "rpc_timeout", "Mini device invocation timed out");
        }
        throw err;
      } finally {
        if (rpcId) {
          ctx.hub.unregisterPendingRpc(rpcId);
        }
      }
    }

    default: {
      const exhaustive: never = op;
      return errResult(404, "unknown_op", `Unknown op: ${String(exhaustive)}`);
    }
  }
}

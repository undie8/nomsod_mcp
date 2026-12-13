import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { readJsonBody } from "../dashboard-ui/html.js";
import { formatMiniDeviceId } from "../shared/device-visibility.js";
import {
  DEFAULT_MINI_USER_QUOTAS,
  MAX_ON_DEMAND_GRANT_TTL_MS,
  computeEffectiveClusterStatus,
  type MiniAccessMode,
  type MiniActorId
} from "../shared/mini-types.js";
import {
  getRawTenantRelayForTest,
  getTenantMemory,
  getTenantPolicy,
  getTenantSession,
  getTenantSkill,
  listTenantActivity,
  listTenantBackups,
  listTenantRelays,
  listTenantSkills,
  toggleTenantRelay
} from "./cluster-store-fs.js";
import { redactMiniUpstreamRecord } from "./mcp-handler.js";
import {
  authorizeClusterAccess,
  isAllowedMiniUpstreamTransport,
  type MiniAccessModeCallerKind,
  type MiniClusterAction
} from "./mini-policy.js";
import { testMiniRelayEndpoint, type MiniDnsLookup } from "./mini-ssrf.js";
import {
  assertAllowedMiniUpstreamSave,
  invalidateMiniUpstreamToolCache
} from "./mini-upstream-http.js";
import type { MiniServerContext } from "./server.js";
import { sendMiniJson } from "./server-helpers.js";
import { MiniStorageError } from "./storage-quota.js";
import { MiniExportError, streamClusterTarGz } from "./streaming-export.js";
import { MiniTenantManagerError } from "./tenant-manager.js";
import { MiniRegistryError } from "./tenant-registry.js";
import {
  isValidFormPostOrigin,
  readFormTicketId,
  requireMiniJsonMutation
} from "./ui-shared.js";

const VALID_ACCESS_MODES = new Set<string>(["managed", "on-demand", "disabled"]);

export interface MiniClusterApiRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  subPath: string;
  apiBase: string;
  clusterId: string;
  ownerUserId: string;
  callerKind: MiniAccessModeCallerKind;
  actorId: MiniActorId;
  actorEmail: string;
  surface: "mini-admin" | "mini-portal";
  configuredPublicBaseUrl: string;
  ctx: MiniServerContext;
  nowMs?: number;
  relayLookupHost?: MiniDnsLookup;
  extraBlockedIps?: Iterable<string>;
}

function buildPrincipal(
  callerKind: MiniAccessModeCallerKind,
  ownerUserId: string
): Parameters<typeof authorizeClusterAccess>[1] {
  if (callerKind === "owner") return { kind: "user", userId: ownerUserId };
  if (callerKind === "kksm2-cli") return { kind: "kksm2-cli" };
  return { kind: "admin-remote", expectedOwnerUserId: ownerUserId };
}

function sendMappedError(res: ServerResponse, err: unknown): void {
  if (
    err instanceof MiniRegistryError ||
    err instanceof MiniExportError ||
    err instanceof MiniStorageError ||
    err instanceof MiniTenantManagerError
  ) {
    sendMiniJson(res, err.httpStatus, { error: err.code, message: err.message });
    return;
  }
  if (err instanceof Error && err.message === "payload_too_large") {
    sendMiniJson(res, 413, { error: "payload_too_large" });
    return;
  }
  if (err instanceof Error && (err.message === "invalid_json_object" || err instanceof SyntaxError)) {
    sendMiniJson(res, 400, { error: "invalid_json" });
    return;
  }
  sendMiniJson(res, 500, { error: "internal_error" });
}

async function readJsonSafe(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req, 32_768);
  } catch (err) {
    sendMappedError(res, err);
    return null;
  }
}

async function recordClusterAudit(
  p: MiniClusterApiRequest,
  entry: {
    event: string;
    outcome: "ok" | "denied" | "error";
    innerDeviceId?: string;
    reason?: string;
    detail?: Record<string, unknown>;
  },
  extraSecrets?: Iterable<string>
): Promise<void> {
  const base = {
    event: entry.event,
    outcome: entry.outcome,
    tsMs: p.nowMs,
    ...(p.surface === "mini-admin" ? { authChannel: "mini-admin-cf" as const } : {}),
    actorId: p.actorId,
    claimedActorEmail: p.actorEmail,
    targetOwnerId: p.ownerUserId,
    clusterId: p.clusterId,
    ...(entry.innerDeviceId ? { innerDeviceId: entry.innerDeviceId } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.detail ? { detail: entry.detail } : {})
  } as const;
  if (p.callerKind === "admin-remote") {
    await p.ctx.audit.adminActions.append(base, extraSecrets);
  }
  await p.ctx.audit.appendTenantOwnerVisibleEvent(p.clusterId, base, extraSecrets);
}

async function checkAccess(
  p: MiniClusterApiRequest,
  action: MiniClusterAction,
  eventName: string,
  nowMs: number
): Promise<boolean> {
  const snapshot = p.ctx.registry.getSnapshot();
  const decision = authorizeClusterAccess(
    snapshot,
    buildPrincipal(p.callerKind, p.ownerUserId),
    p.clusterId,
    action,
    nowMs
  );
  if (!decision.allowed) {
    if (p.callerKind === "admin-remote") {
      await recordClusterAudit(p, {
        event: eventName,
        outcome: "denied",
        reason: decision.code
      });
    }
    sendMiniJson(resOf(p), decision.httpStatus, {
      error: decision.code,
      message:
        decision.code === "access_mode_denied"
          ? "Remote admin data access is disabled for this cluster. Containment controls remain available."
          : decision.code
    });
    return false;
  }
  return true;
}

function resOf(p: MiniClusterApiRequest): ServerResponse {
  return p.res;
}

export async function buildClusterOverviewPayload(
  ctx: MiniServerContext,
  clusterId: string,
  query: string,
  nowMs: number
): Promise<Record<string, unknown> | null> {
  const snapshot = ctx.registry.getSnapshot();
  const cluster = snapshot.clusters.find(c => c.clusterId === clusterId);
  if (!cluster) return null;
  const owner = snapshot.users.find(u => u.userId === cluster.ownerUserId);
  if (!owner) return null;

  const effectiveStatus = computeEffectiveClusterStatus(cluster, owner, nowMs);
  const liveDevices = ctx.hub.listClusterDevices(clusterId);
  const liveByInner = new Map(liveDevices.map(d => [d.innerDeviceId, d]));
  const clusterDevices = snapshot.devices.filter(d => d.clusterId === clusterId);

  const deviceInventory = clusterDevices.map(d => {
    const live = liveByInner.get(d.innerDeviceId);
    const online = Boolean(live) && d.status === "active";
    return {
      deviceId: d.innerDeviceId,
      innerDeviceId: d.innerDeviceId,
      wireDeviceId: formatMiniDeviceId(clusterId, d.innerDeviceId),
      displayName: d.displayName,
      category: "agent",
      platform: d.platform,
      arch: "",
      version: live?.agentVersion ?? d.lastAgentVersion ?? "",
      outdated: Boolean(live?.outdated),
      status: d.status,
      online,
      lastSeenAt: live ? new Date(live.connectedAtMs).toISOString() : null
    };
  });

  const [sessionsRes, memoriesRes, policy, skills, rawUpstreams, relays] =
    await ctx.tenantManager.withTenant(clusterId, async lease =>
      Promise.all([
        lease.bundle.sessionStore.listSessions({
          status: "all",
          ...(query.trim() ? { query: query.trim() } : {}),
          limit: 50
        }),
        lease.bundle.memoryStore.searchMemories({
          ...(query.trim() ? { query: query.trim() } : {}),
          limit: 50
        }),
        getTenantPolicy(ctx.tenantsRoot, clusterId),
        listTenantSkills(ctx.tenantsRoot, clusterId),
        lease.bundle.upstreamMcpStore.list(),
        listTenantRelays(ctx.tenantsRoot, clusterId)
      ])
    );

  const sessionStatus = await ctx.tenantManager.withTenant(clusterId, async lease =>
    lease.bundle.sessionStore.status()
  );
  const memoryStatus = await ctx.tenantManager.withTenant(clusterId, async lease =>
    lease.bundle.memoryStore.status()
  );
  const upstreamMcps = rawUpstreams
    .filter(
      record =>
        record.transport === "http" &&
        isAllowedMiniUpstreamTransport("streamable-http", record.url).allowed
    )
    .map(redactMiniUpstreamRecord);

  const alerts: string[] = [];
  if (effectiveStatus !== "active") {
    alerts.push(`Workspace status: ${effectiveStatus}`);
  }
  const outdatedCount = deviceInventory.filter(d => d.online && d.outdated).length;
  if (outdatedCount > 0) {
    alerts.push(`${outdatedCount} connected agent(s) outdated`);
  }

  return {
    ok: alerts.length === 0,
    alerts,
    publicBaseUrl: ctx.miniPublicUrl,
    mcpUrl: `${ctx.miniPublicUrl}/c/${clusterId}/mcp`,
    cluster: {
      clusterId: cluster.clusterId,
      ownerUserId: cluster.ownerUserId,
      slug: cluster.slug,
      displayName: cluster.displayName,
      status: cluster.status,
      effectiveStatus,
      accessMode: cluster.accessMode,
      onDemandGrantExpiresAtMs: cluster.onDemandGrantExpiresAtMs ?? null,
      quotas: { ...cluster.quotas }
    },
    devices: deviceInventory.filter(d => d.status !== "revoked"),
    deviceInventory,
    sessions: sessionsRes.sessions,
    memories: memoriesRes.memories,
    skills,
    upstreamMcps,
    relays,
    stores: {
      sessions: {
        activeSessions: sessionStatus.activeSessions,
        totalSessions: sessionStatus.totalSessions
      },
      memories: {
        totalMemories: memoryStatus.totalMemories
      },
      profile: {
        policyExists: policy.exists,
        skillCount: skills.length
      }
    }
  };
}

function parseAccessModeBody(
  body: Record<string, unknown>,
  nowMs: number
):
  | { ok: true; accessMode: MiniAccessMode; onDemandGrantExpiresAtMs?: number }
  | { ok: false; status: 400; code: string; message: string } {
  const mode = typeof body.accessMode === "string" ? body.accessMode.trim() : "";
  if (!VALID_ACCESS_MODES.has(mode)) {
    return { ok: false, status: 400, code: "invalid_access_mode", message: "Invalid accessMode" };
  }
  const accessMode = mode as MiniAccessMode;
  if (accessMode !== "on-demand") {
    return { ok: true, accessMode };
  }
  let expiresAtMs: number | undefined;
  if (typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours)) {
    if (body.ttlHours <= 0) {
      return { ok: false, status: 400, code: "invalid_on_demand_ttl", message: "ttlHours must be positive" };
    }
    const ttlMs = Math.round(body.ttlHours * 3_600_000);
    if (ttlMs > MAX_ON_DEMAND_GRANT_TTL_MS) {
      return {
        ok: false,
        status: 400,
        code: "on_demand_ttl_exceeded",
        message: "on-demand grant cannot exceed 24 hours"
      };
    }
    expiresAtMs = nowMs + ttlMs;
  } else if (
    typeof body.onDemandGrantExpiresAtMs === "number" &&
    Number.isFinite(body.onDemandGrantExpiresAtMs)
  ) {
    const delta = body.onDemandGrantExpiresAtMs - nowMs;
    if (delta <= 0) {
      return {
        ok: false,
        status: 400,
        code: "invalid_on_demand_ttl",
        message: "onDemandGrantExpiresAtMs must be in the future"
      };
    }
    if (delta > MAX_ON_DEMAND_GRANT_TTL_MS) {
      return {
        ok: false,
        status: 400,
        code: "on_demand_ttl_exceeded",
        message: "on-demand grant cannot exceed 24 hours"
      };
    }
    expiresAtMs = Math.trunc(body.onDemandGrantExpiresAtMs);
  } else {
    return {
      ok: false,
      status: 400,
      code: "on_demand_expiry_required",
      message: "Provide ttlHours or onDemandGrantExpiresAtMs for on-demand mode"
    };
  }
  return { ok: true, accessMode, onDemandGrantExpiresAtMs: expiresAtMs };
}

/**
 * Shared HTTP API dispatcher for a single Nomsod Mini cluster across both `mini-admin`
 * and `mini-portal` origins. Enforces same-origin CSRF checks, Decision 3a `accessMode`,
 * symlink-safe tenant file reads, streaming single-use `.tar.gz` export tickets, and
 * hash-chained owner-visible audit trails.
 */
export async function handleMiniClusterApi(p: MiniClusterApiRequest): Promise<void> {
  const { req, res, url, subPath, ctx, clusterId, ownerUserId } = p;
  const method = (req.method ?? "GET").toUpperCase();
  const nowMs = p.nowMs ?? Date.now();

  try {
    if (method === "GET" && subPath === "/overview") {
      if (!(await checkAccess(p, "data_read", "cluster_overview", nowMs))) return;
      const q = url.searchParams.get("q") ?? "";
      const payload = await buildClusterOverviewPayload(ctx, clusterId, q, nowMs);
      if (!payload) {
        sendMiniJson(res, 404, { error: "cluster_not_found" });
        return;
      }
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_overview", outcome: "ok" });
      }
      sendMiniJson(res, 200, payload);
      return;
    }

    if (method === "GET" && subPath === "/session") {
      if (!(await checkAccess(p, "data_read", "cluster_get_session", nowMs))) return;
      const id = (url.searchParams.get("id") ?? url.searchParams.get("sessionId") ?? "").trim();
      if (!id) {
        sendMiniJson(res, 400, { error: "missing_id" });
        return;
      }
      const session = await ctx.tenantManager.withTenant(clusterId, () =>
        getTenantSession(ctx.tenantsRoot, clusterId, id)
      );
      if (!session) {
        sendMiniJson(res, 404, { error: "session_not_found" });
        return;
      }
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_get_session", outcome: "ok", detail: { id } });
      }
      sendMiniJson(res, 200, { ok: true, session });
      return;
    }

    if (method === "POST" && subPath === "/session/status") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "data_write", "cluster_set_session_status", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const id = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      const status = body.status === "active" || body.status === "done" ? body.status : null;
      if (!id || !status) {
        sendMiniJson(res, 400, { error: "invalid_request" });
        return;
      }
      const session = await ctx.tenantManager.withTenant(clusterId, async lease => {
        const existing = await lease.bundle.sessionStore.getSession({ sessionId: id });
        if (!existing.found) return null;
        if (status === "done") {
          await lease.bundle.sessionStore.closeSession({ sessionId: id });
        } else {
          await lease.bundle.sessionStore.saveSessionCheckpoint({
            sessionId: id,
            reopen: true
          });
        }
        const refreshed = await lease.bundle.sessionStore.getSession({ sessionId: id });
        return refreshed.found ? refreshed.session : null;
      });
      if (!session) {
        sendMiniJson(res, 404, { error: "session_not_found" });
        return;
      }
      await recordClusterAudit(p, {
        event: "cluster_set_session_status",
        outcome: "ok",
        detail: { sessionId: id, status }
      });
      sendMiniJson(res, 200, { ok: true, session });
      return;
    }

    if (method === "GET" && subPath === "/memory") {
      if (!(await checkAccess(p, "data_read", "cluster_get_memory", nowMs))) return;
      const id = (url.searchParams.get("id") ?? url.searchParams.get("memoryId") ?? "").trim();
      if (!id) {
        sendMiniJson(res, 400, { error: "missing_id" });
        return;
      }
      const memory = await ctx.tenantManager.withTenant(clusterId, () =>
        getTenantMemory(ctx.tenantsRoot, clusterId, id)
      );
      if (!memory) {
        sendMiniJson(res, 404, { error: "memory_not_found" });
        return;
      }
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_get_memory", outcome: "ok", detail: { id } });
      }
      sendMiniJson(res, 200, { ok: true, memory });
      return;
    }

    if (method === "GET" && subPath === "/policy") {
      if (!(await checkAccess(p, "data_read", "cluster_get_policy", nowMs))) return;
      const policy = await ctx.tenantManager.withTenant(clusterId, () =>
        getTenantPolicy(ctx.tenantsRoot, clusterId)
      );
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_get_policy", outcome: "ok" });
      }
      sendMiniJson(res, 200, { ok: true, ...policy });
      return;
    }

    if (method === "GET" && subPath === "/skill") {
      if (!(await checkAccess(p, "data_read", "cluster_get_skill", nowMs))) return;
      const name = (url.searchParams.get("name") ?? "").trim();
      const file = url.searchParams.get("file") ?? undefined;
      if (!name) {
        sendMiniJson(res, 400, { error: "missing_name" });
        return;
      }
      const skill = await ctx.tenantManager.withTenant(clusterId, () =>
        getTenantSkill(ctx.tenantsRoot, clusterId, name, file)
      );
      if (!skill) {
        sendMiniJson(res, 404, { error: "skill_not_found" });
        return;
      }
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_get_skill", outcome: "ok", detail: { name } });
      }
      sendMiniJson(res, 200, { ok: true, ...skill });
      return;
    }

    if (method === "GET" && subPath === "/backups") {
      if (!(await checkAccess(p, "data_read", "cluster_list_backups", nowMs))) return;
      const backups = await ctx.tenantManager.withTenant(clusterId, () =>
        listTenantBackups(ctx.tenantsRoot, clusterId)
      );
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_list_backups", outcome: "ok" });
      }
      sendMiniJson(res, 200, { ok: true, backups });
      return;
    }

    if (method === "GET" && subPath === "/activity") {
      if (!(await checkAccess(p, "data_read", "cluster_list_activity", nowMs))) return;
      const rawLimit = Number(url.searchParams.get("limit") ?? "80");
      const entries = await ctx.tenantManager.withTenant(clusterId, () =>
        listTenantActivity(ctx.tenantsRoot, clusterId, {
          limit: Number.isFinite(rawLimit) ? rawLimit : 80,
          onlyErrors: url.searchParams.get("errors") === "1" || url.searchParams.get("mode") === "errors",
          reqId: url.searchParams.get("reqId") ?? undefined,
          q: url.searchParams.get("q") ?? undefined
        })
      );
      if (p.callerKind === "admin-remote") {
        await recordClusterAudit(p, { event: "cluster_list_activity", outcome: "ok" });
      }
      sendMiniJson(res, 200, { ok: true, entries });
      return;
    }

    if (method === "POST" && subPath === "/upstream-mcp/toggle") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "data_write", "cluster_toggle_upstream", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || typeof body.enabled !== "boolean") {
        sendMiniJson(res, 400, { error: "invalid_request" });
        return;
      }
      const enabled = body.enabled;
      const upstream = await ctx.tenantManager.withTenant(clusterId, async lease => {
        const existing = await lease.bundle.upstreamMcpStore.get(id).catch(() => null);
        if (!existing) return null;
        if (
          existing.transport !== "http" ||
          !isAllowedMiniUpstreamTransport("streamable-http", existing.url).allowed
        ) {
          return null;
        }
        const updated = await lease.bundle.upstreamMcpStore.setEnabled(id, enabled);
        invalidateMiniUpstreamToolCache(clusterId, id);
        return redactMiniUpstreamRecord(updated.record);
      });
      if (!upstream) {
        sendMiniJson(res, 404, { error: "upstream_not_found" });
        return;
      }
      await recordClusterAudit(p, {
        event: "cluster_toggle_upstream",
        outcome: "ok",
        detail: { id, enabled }
      });
      sendMiniJson(res, 200, { ok: true, upstream });
      return;
    }

    if (method === "POST" && subPath === "/upstream-mcp/save") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "data_write", "cluster_save_upstream", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const urlVal = typeof body.url === "string" ? body.url.trim() : "";
      const name = typeof body.name === "string" ? body.name.trim() : undefined;
      const description = typeof body.description === "string" ? body.description.trim() : undefined;
      const enabled = typeof body.enabled === "boolean" ? body.enabled : true;
      let headers: Record<string, string> | undefined;
      if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
        headers = {};
        for (const [k, v] of Object.entries(body.headers as Record<string, unknown>)) {
          const cleanKey = k.trim();
          if (!cleanKey) continue;
          headers[cleanKey] = String(v ?? "");
        }
        if (Object.keys(headers).length === 0) headers = undefined;
      }
      if (!id || !urlVal) {
        sendMiniJson(res, 400, { error: "invalid_request", message: "id and url are required" });
        return;
      }
      const saveParams = {
        id,
        name,
        description,
        transport: "http" as const,
        url: urlVal,
        headers,
        enabled
      };
      try {
        assertAllowedMiniUpstreamSave(saveParams);
      } catch (err) {
        sendMiniJson(res, 400, {
          error: "invalid_upstream_mcp",
          message: err instanceof Error ? err.message : String(err)
        });
        return;
      }
      const cluster = ctx.registry.findClusterById(clusterId);
      const quotaLimits = {
        maxStorageBytes: cluster?.quotas.maxStorageBytes ?? DEFAULT_MINI_USER_QUOTAS.maxStorageBytesPerCluster,
        maxFiles: cluster?.quotas.maxFiles ?? DEFAULT_MINI_USER_QUOTAS.maxFilesPerCluster
      };
      const expectedBytes = Math.max(256, Buffer.byteLength(JSON.stringify(saveParams), "utf8"));
      const saved = await ctx.tenantManager.withTenant(clusterId, async lease => {
        const existing = await lease.bundle.upstreamMcpStore.get(id).catch(() => null);
        const reservation = ctx.quotaLedger.reserve(
          clusterId,
          expectedBytes,
          existing ? 0 : 1,
          quotaLimits
        );
        let committed = false;
        try {
          const result = await lease.bundle.upstreamMcpStore.save(saveParams);
          const actualBytes = Buffer.byteLength(JSON.stringify(result.record), "utf8");
          reservation.commit(actualBytes, existing ? 0 : 1);
          committed = true;
          invalidateMiniUpstreamToolCache(clusterId, result.record.id);
          return redactMiniUpstreamRecord(result.record);
        } finally {
          if (!committed) reservation.release();
        }
      });
      await recordClusterAudit(
        p,
        {
          event: "cluster_save_upstream",
          outcome: "ok",
          detail: { id: saved.id, url: saved.url, enabled: saved.enabled }
        },
        headers ? Object.values(headers) : undefined
      );
      sendMiniJson(res, 200, { ok: true, upstream: saved });
      return;
    }

    if (method === "POST" && subPath === "/upstream-mcp/delete") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "data_write", "cluster_delete_upstream", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendMiniJson(res, 400, { error: "invalid_request" });
        return;
      }
      const deleted = await ctx.tenantManager.withTenant(clusterId, async lease => {
        const existing = await lease.bundle.upstreamMcpStore.get(id).catch(() => null);
        const existingBytes = existing ? Buffer.byteLength(JSON.stringify(existing), "utf8") : 0;
        const result = await lease.bundle.upstreamMcpStore.delete(id);
        if (result.deleted) {
          ctx.quotaLedger.recordDeletion(clusterId, existingBytes, 1);
          invalidateMiniUpstreamToolCache(clusterId, result.id);
        }
        return result.deleted;
      });
      if (!deleted) {
        sendMiniJson(res, 404, { error: "upstream_not_found" });
        return;
      }
      await recordClusterAudit(p, {
        event: "cluster_delete_upstream",
        outcome: "ok",
        detail: { id }
      });
      sendMiniJson(res, 200, { ok: true, deleted: true, id });
      return;
    }

    if (method === "POST" && subPath === "/relay/toggle") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "data_write", "cluster_toggle_relay", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || typeof body.enabled !== "boolean") {
        sendMiniJson(res, 400, { error: "invalid_request" });
        return;
      }
      const enabled = body.enabled;
      const relay = await ctx.tenantManager.withTenant(clusterId, () =>
        toggleTenantRelay(ctx.tenantsRoot, clusterId, id, enabled, nowMs)
      );
      if (!relay) {
        sendMiniJson(res, 404, { error: "relay_not_found" });
        return;
      }
      await recordClusterAudit(p, {
        event: "cluster_toggle_relay",
        outcome: "ok",
        detail: { id, enabled }
      });
      sendMiniJson(res, 200, { ok: true, relay });
      return;
    }

    if (method === "POST" && subPath === "/relay/test") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "data_write", "cluster_test_relay", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        sendMiniJson(res, 400, { error: "invalid_request" });
        return;
      }
      const relay = await ctx.tenantManager.withTenant(clusterId, () =>
        getRawTenantRelayForTest(ctx.tenantsRoot, clusterId, id)
      );
      if (!relay) {
        sendMiniJson(res, 404, { error: "relay_not_found" });
        return;
      }
      if (!relay.targetUrl) {
        sendMiniJson(res, 400, { error: "relay_url_missing" });
        return;
      }
      const result = await testMiniRelayEndpoint(relay.targetUrl, {
        lookupHost: p.relayLookupHost,
        extraBlockedIps: p.extraBlockedIps ? new Set(p.extraBlockedIps) : undefined,
        now: () => nowMs
      });
      await recordClusterAudit(p, {
        event: "cluster_test_relay",
        outcome: result.ok ? "ok" : "error",
        detail: {
          id,
          ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
          ...(result.errorClass ? { errorClass: result.errorClass } : {})
        }
      });
      sendMiniJson(res, 200, result);
      return;
    }

    if (method === "POST" && subPath === "/enroll") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "create_enroll_token", "create_enroll_token", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
      const ttlMs = typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;
      const issued = await ctx.registry.createEnrollToken({
        userId: ownerUserId,
        clusterId,
        actorId: p.actorId,
        label,
        ttlMs,
        nowMs
      });
      const wsUrl = `${ctx.miniPublicUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:")}/agent`;
      const mcpUrl = `${ctx.miniPublicUrl}/c/${clusterId}/mcp`;
      await recordClusterAudit(
        p,
        {
          event: "create_enroll_token",
          outcome: "ok",
          detail: { label: issued.record.label ?? null, expiresAtMs: issued.record.expiresAtMs }
        },
        [issued.plaintextToken]
      );
      const bundleManifest = ctx.getAgentBundleManifest();
      sendMiniJson(res, 200, {
        ok: true,
        token: issued.plaintextToken,
        enrollToken: issued.plaintextToken,
        expiresAtMs: issued.record.expiresAtMs,
        clusterId,
        wsUrl,
        mcpUrl,
        miniPublicBaseUrl: ctx.miniPublicUrl,
        minAgentVersion: ctx.minAgentVersion,
        agentDownloadReady: bundleManifest !== null,
        ...(bundleManifest
          ? {
              agentVersion: bundleManifest.agentVersion,
              agentBundleSha256: bundleManifest.sha256,
              agentBundleSizeBytes: bundleManifest.sizeBytes,
              installUrls: {
                manifest: `${ctx.miniPublicUrl}/install/manifest.json`,
                bundle: `${ctx.miniPublicUrl}/install/agent-bundle.tgz`,
                windows: `${ctx.miniPublicUrl}/install/windows.ps1`,
                unix: `${ctx.miniPublicUrl}/install/unix.sh`
              }
            }
          : {})
      });
      return;
    }

    if (method === "POST" && subPath === "/device/revoke") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "revoke_device", "revoke_device", nowMs))) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const rawId = typeof body.innerDeviceId === "string" ? body.innerDeviceId : body.deviceId;
      const innerDeviceId = typeof rawId === "string" ? rawId.trim() : "";
      if (!innerDeviceId) {
        sendMiniJson(res, 400, { error: "missing_device_id" });
        return;
      }
      const revoked = await ctx.registry.revokeDevice({
        userId: ownerUserId,
        clusterId,
        innerDeviceId,
        actorId: p.actorId,
        nowMs
      });
      await recordClusterAudit(p, {
        event: "revoke_device",
        outcome: "ok",
        innerDeviceId: revoked.innerDeviceId
      });
      sendMiniJson(res, 200, {
        ok: true,
        innerDeviceId: revoked.innerDeviceId,
        status: revoked.status
      });
      return;
    }

    if (method === "POST" && subPath === "/export") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "export_cluster", "export_ticket_issue", nowMs))) return;
      const ticket = ctx.exportTickets.issue({
        clusterId,
        claimedActorEmail: p.actorEmail,
        surface: p.surface
      });
      await recordClusterAudit(
        p,
        {
          event: "export_ticket_issue",
          outcome: "ok",
          detail: { filename: ticket.filename, expiresAtMs: ticket.expiresAtMs }
        },
        [ticket.ticketId]
      );
      sendMiniJson(res, 200, {
        ok: true,
        ticketId: ticket.ticketId,
        downloadPath: `${p.apiBase}/export/download`,
        filename: ticket.filename,
        expiresAtMs: ticket.expiresAtMs
      });
      return;
    }

    if (method === "POST" && subPath === "/export/download") {
      if (url.searchParams.has("ticketId")) {
        sendMiniJson(res, 400, { error: "query_token_forbidden" });
        return;
      }
      if (!isValidFormPostOrigin(req, url, p.configuredPublicBaseUrl)) {
        sendMiniJson(res, 403, { error: "csrf_rejected" });
        return;
      }
      const ticketId = await readFormTicketId(req);
      if (!ticketId) {
        sendMiniJson(res, 400, { error: "invalid_export_ticket" });
        return;
      }
      if (!(await checkAccess(p, "export_cluster", "export_download", nowMs))) return;
      const consumed = ctx.exportTickets.consume({
        ticketId,
        claimedActorEmail: p.actorEmail,
        surface: p.surface
      });
      if (consumed.clusterId !== clusterId) {
        await recordClusterAudit(
          p,
          { event: "export_download", outcome: "denied", reason: "ticket_cluster_mismatch" },
          [ticketId]
        );
        sendMiniJson(res, 403, { error: "ticket_cluster_mismatch" });
        return;
      }
      await recordClusterAudit(
        p,
        { event: "export_download", outcome: "ok", detail: { filename: consumed.filename } },
        [ticketId]
      );
      const ac = new AbortController();
      const abortStream = () => {
        if (!res.writableEnded) ac.abort();
      };
      req.once("aborted", abortStream);
      res.once("close", abortStream);
      try {
        await streamClusterTarGz({
          tenantsRoot: ctx.tenantsRoot,
          clusterId,
          tenantManager: ctx.tenantManager,
          destination: res,
          nowMs,
          signal: ac.signal,
          onHeadersReady: () => {
            res.writeHead(200, {
              "content-type": "application/gzip",
              "content-disposition": `attachment; filename="${consumed.filename}"`,
              "cache-control": "private, no-store",
              pragma: "no-cache",
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY"
            });
          }
        });
      } finally {
        req.off("aborted", abortStream);
        res.off("close", abortStream);
      }
      return;
    }

    if (method === "POST" && subPath === "/access-mode") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      const body = await readJsonSafe(req, res);
      if (!body) return;
      const parsed = parseAccessModeBody(body, nowMs);
      if (!parsed.ok) {
        sendMiniJson(res, parsed.status, { error: parsed.code, message: parsed.message });
        return;
      }
      const action: MiniClusterAction =
        p.callerKind === "owner" ? "upgrade_access_mode" : "downgrade_access_mode";
      if (!(await checkAccess(p, action, "set_cluster_access_mode", nowMs))) return;
      const updated = await ctx.registry.setClusterAccessMode({
        userId: ownerUserId,
        clusterId,
        callerKind: p.callerKind,
        accessMode: parsed.accessMode,
        onDemandGrantExpiresAtMs: parsed.onDemandGrantExpiresAtMs,
        nowMs
      });
      await recordClusterAudit(p, {
        event: "set_cluster_access_mode",
        outcome: "ok",
        detail: {
          accessMode: updated.accessMode,
          onDemandGrantExpiresAtMs: updated.onDemandGrantExpiresAtMs ?? null
        }
      });
      sendMiniJson(res, 200, {
        ok: true,
        accessMode: updated.accessMode,
        onDemandGrantExpiresAtMs: updated.onDemandGrantExpiresAtMs ?? null
      });
      return;
    }

    if (method === "POST" && subPath === "/default" && p.surface === "mini-portal" && p.callerKind === "owner") {
      if (!requireMiniJsonMutation(req, res, url, p.configuredPublicBaseUrl)) return;
      if (!(await checkAccess(p, "set_default_cluster", "set_default_cluster", nowMs))) return;
      const user = await ctx.registry.setDefaultCluster(ownerUserId, clusterId, nowMs);
      sendMiniJson(res, 200, { ok: true, defaultClusterId: user.defaultClusterId });
      return;
    }

    sendMiniJson(res, 404, { error: "not_found" });
  } catch (err) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy();
      return;
    }
    if (err instanceof MiniRegistryError && err.httpStatus === 403 && p.callerKind === "admin-remote") {
      await recordClusterAudit(p, {
        event: subPath.replace(/^\//, "").replace(/\//g, "_") || "cluster_action",
        outcome: "denied",
        reason: err.code
      });
    }
    sendMappedError(res, err);
  }
}

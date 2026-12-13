import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { ToolAuditLogger } from "../gateway/audit-log.js";
import type { ComputerHub } from "../gateway/hub-client.js";
import {
  createNomsodMcpHandler,
  runWithMcpRequestContext,
  type McpToolsetName,
  type NomsodMcpHandler
} from "../gateway/mcp.js";
import { DEFAULT_MINI_USER_QUOTAS } from "../shared/mini-types.js";
import type { UpstreamMcpRecord } from "../shared/upstream-mcp-types.js";
import type { BearerAuthResult } from "./mini-oauth.js";
import {
  MINI_OWNER_TOOLSET_CEILING,
  isAllowedMiniUpstreamTransport,
  resolveMiniToolsets
} from "./mini-policy.js";
import {
  assertAllowedMiniUpstreamSave,
  callMiniHttpUpstreamMcp,
  invalidateMiniUpstreamToolCache
} from "./mini-upstream-http.js";
import type { MiniServerContext, MiniTenantBundle } from "./server.js";

const MINI_MCP_ENABLED_TOOLSETS = new Set<McpToolsetName>(MINI_OWNER_TOOLSET_CEILING);

const DEFAULT_MAX_CACHED_HANDLERS = 128;

interface MiniMcpCallState {
  auth: Extract<BearerAuthResult, { ok: true }>;
  bundle: MiniTenantBundle;
}

interface CachedMiniMcpEntry {
  ctx: MiniServerContext;
  auditLogger: ToolAuditLogger;
  mcpHandler: NomsodMcpHandler;
  nodeHandler: ReturnType<typeof toNodeHandler>;
}

const miniMcpCallStorage = new AsyncLocalStorage<MiniMcpCallState>();

export interface MiniMcpHandlerOptions {
  extraBlockedIps?: Iterable<string>;
  checkpointNudgeThreshold?: number;
  checkpointNudgeIdleResetMs?: number;
  maxCachedHandlers?: number;
}

export function redactMiniUpstreamRecord(record: UpstreamMcpRecord): UpstreamMcpRecord {
  if (!record.headers) return record;
  const redactedHeaders: Record<string, string> = {};
  for (const key of Object.keys(record.headers)) {
    redactedHeaders[key] = "[REDACTED]";
  }
  return {
    ...record,
    headers: redactedHeaders
  };
}

function estimatePayloadBytes(value: unknown): number {
  try {
    return Math.max(128, Buffer.byteLength(JSON.stringify(value), "utf8"));
  } catch {
    return 1024;
  }
}

function buildMiniScopedHub(
  ctx: MiniServerContext,
  clusterId: string,
  extraBlockedIps?: ReadonlySet<string>
): ComputerHub {
  const withTenant = <T>(fn: (bundle: MiniTenantBundle) => Promise<T>): Promise<T> => {
    const active = miniMcpCallStorage.getStore();
    if (active && active.bundle.clusterId === clusterId) {
      return fn(active.bundle);
    }
    return ctx.tenantManager.withTenant(clusterId, lease => fn(lease.bundle));
  };

  const getQuotaLimits = () => {
    const cluster = ctx.registry.findClusterById(clusterId);
    return {
      maxStorageBytes: cluster?.quotas.maxStorageBytes ?? DEFAULT_MINI_USER_QUOTAS.maxStorageBytesPerCluster,
      maxFiles: cluster?.quotas.maxFiles ?? DEFAULT_MINI_USER_QUOTAS.maxFilesPerCluster
    };
  };

  const withQuotaWrite = async <T>(
    expectedBytes: number,
    expectedNewFiles: number,
    fn: (bundle: MiniTenantBundle) => Promise<{ result: T; actualBytes?: number; actualNewFiles?: number }>
  ): Promise<T> => {
    return withTenant(async bundle => {
      const reservation = ctx.quotaLedger.reserve(
        clusterId,
        expectedBytes,
        expectedNewFiles,
        getQuotaLimits()
      );
      let committed = false;
      try {
        const out = await fn(bundle);
        reservation.commit(out.actualBytes ?? expectedBytes, out.actualNewFiles ?? expectedNewFiles);
        committed = true;
        return out.result;
      } finally {
        if (!committed) reservation.release();
      }
    });
  };

  const withOverwriteQuota = async <T>(
    getExistingBytes: (bundle: MiniTenantBundle) => Promise<number | null>,
    expectedNewBytes: number,
    fn: (bundle: MiniTenantBundle) => Promise<{ result: T; actualBytes?: number }>
  ): Promise<T> => {
    return withTenant(async bundle => {
      const existingBytes = await getExistingBytes(bundle);
      const reservation = ctx.quotaLedger.reserveOverwrite(
        clusterId,
        existingBytes,
        expectedNewBytes,
        getQuotaLimits()
      );
      let committed = false;
      try {
        const out = await fn(bundle);
        reservation.commit(out.actualBytes ?? expectedNewBytes, existingBytes !== null ? 0 : 1);
        committed = true;
        return out.result;
      } finally {
        if (!committed) reservation.release();
      }
    });
  };

  return {
    listDevices() {
      const snapshot = ctx.registry.getSnapshot();
      const registryByInnerId = new Map(
        snapshot.devices
          .filter(d => d.clusterId === clusterId && d.status === "active")
          .map(d => [d.innerDeviceId, d])
      );
      return ctx.hub.listClusterDevices(clusterId).map(live => {
        const reg = registryByInnerId.get(live.innerDeviceId);
        return {
          deviceId: live.innerDeviceId,
          clusterId,
          displayName: reg?.displayName ?? live.innerDeviceId,
          hostname: reg?.displayName ?? live.innerDeviceId,
          platform: reg?.platform ?? "unknown",
          arch: "unknown",
          version: live.agentVersion,
          capabilities: [],
          connected: true,
          connectedAt: new Date(live.connectedAtMs).toISOString(),
          deviceKind: "core" as const,
          outdated: live.outdated
        };
      });
    },
    async request(deviceId: string, method: string, params?: unknown, timeoutMs?: number) {
      const activeAuth = miniMcpCallStorage.getStore()?.auth;
      return ctx.hub.invokeDevice({
        clusterId,
        innerDeviceId: deviceId,
        method,
        params,
        timeoutMs,
        callerUserId: activeAuth?.user.userId,
        tokenId: activeAuth?.token.tokenId
      });
    },
    async getGlobalContext(params) {
      return withTenant(b => b.profileStore.getGlobalContext(params));
    },
    async readGlobalSkill(params) {
      return withTenant(b => b.profileStore.readGlobalSkill(params.name, params.file));
    },
    async saveGlobalPolicy(params) {
      const bytes = Buffer.byteLength(params.content ?? "", "utf8");
      return withOverwriteQuota(
        b =>
          b.profileStore
            .getGlobalContext({})
            .then(g => (g.policy.exists ? g.policy.bytes : null))
            .catch(() => null),
        bytes,
        async b => {
          const result = await b.profileStore.saveGlobalPolicy(params);
          return { result, actualBytes: bytes };
        }
      );
    },
    async saveGlobalSkill(params) {
      const bytes = Buffer.byteLength(params.content ?? "", "utf8");
      return withOverwriteQuota(
        b =>
          b.profileStore
            .readGlobalSkill(params.name, params.file)
            .then(s => s.bytes)
            .catch(() => null),
        bytes,
        async b => {
          const result = await b.profileStore.saveGlobalSkill(params);
          return { result, actualBytes: bytes };
        }
      );
    },
    async deleteGlobalSkill(params) {
      return withTenant(async b => {
        const existingBytes = await b.profileStore
          .readGlobalSkill(params.name, params.file)
          .then(s => s.bytes)
          .catch(() => 0);
        const result = await b.profileStore.deleteGlobalSkill(params);
        if (result && typeof result === "object" && (result as { deleted?: boolean }).deleted) {
          ctx.quotaLedger.recordDeletion(clusterId, existingBytes, 1);
        }
        return result;
      });
    },
    async listSessions(params) {
      return withTenant(b => b.sessionStore.listSessions(params));
    },
    async getSession(params) {
      return withTenant(b => b.sessionStore.getSession(params));
    },
    async saveSessionCheckpoint(params) {
      const patchBytes = estimatePayloadBytes(params);
      return withTenant(async b => {
        let existingBytes: number | null = null;
        if (params.sessionId) {
          const existing = await b.sessionStore
            .getSession({ sessionId: params.sessionId })
            .catch(() => null);
          if (existing?.found && existing.session) {
            existingBytes = estimatePayloadBytes(existing.session);
          }
        }
        const expectedBytes = (existingBytes ?? 0) + patchBytes;
        const reservation = ctx.quotaLedger.reserveOverwrite(
          clusterId,
          existingBytes,
          expectedBytes,
          getQuotaLimits()
        );
        let committed = false;
        try {
          const result = await b.sessionStore.saveSessionCheckpoint(params);
          const savedId =
            (result as { sessionId?: string; session?: { sessionId?: string } })?.sessionId ??
            (result as { session?: { sessionId?: string } })?.session?.sessionId ??
            params.sessionId;
          const after = savedId
            ? await b.sessionStore.getSession({ sessionId: savedId }).catch(() => null)
            : null;
          const actualBytes =
            after?.found && after.session ? estimatePayloadBytes(after.session) : expectedBytes;
          reservation.commit(actualBytes, existingBytes !== null ? 0 : 1);
          committed = true;
          return result;
        } finally {
          if (!committed) reservation.release();
        }
      });
    },
    async closeSession(params) {
      return withTenant(b => b.sessionStore.closeSession(params));
    },
    async searchMemories(params) {
      return withTenant(b => b.memoryStore.searchMemories(params));
    },
    async getMemory(params) {
      return withTenant(b => b.memoryStore.getMemory(params));
    },
    async saveMemory(params) {
      const patchBytes = estimatePayloadBytes(params);
      return withTenant(async b => {
        let existingBytes: number | null = null;
        if (params.memoryId) {
          const existing = await b.memoryStore
            .getMemory({ memoryId: params.memoryId })
            .catch(() => null);
          if (existing?.found && existing.memory) {
            existingBytes = estimatePayloadBytes(existing.memory);
          }
        }
        const expectedBytes = Math.max(existingBytes ?? 0, patchBytes);
        const reservation = ctx.quotaLedger.reserveOverwrite(
          clusterId,
          existingBytes,
          expectedBytes,
          getQuotaLimits()
        );
        let committed = false;
        try {
          const result = await b.memoryStore.saveMemory(params);
          const savedId =
            (result as { memoryId?: string; memory?: { memoryId?: string } })?.memoryId ??
            (result as { memory?: { memoryId?: string } })?.memory?.memoryId ??
            params.memoryId;
          const after = savedId
            ? await b.memoryStore.getMemory({ memoryId: savedId }).catch(() => null)
            : null;
          const actualBytes =
            after?.found && after.memory ? estimatePayloadBytes(after.memory) : expectedBytes;
          reservation.commit(actualBytes, existingBytes !== null ? 0 : 1);
          committed = true;
          return result;
        } finally {
          if (!committed) reservation.release();
        }
      });
    },
    async deleteMemory(params) {
      return withTenant(async b => {
        const existingBytes = await b.memoryStore
          .getMemory({ memoryId: params.memoryId })
          .then(m => (m?.found && m.memory ? estimatePayloadBytes(m.memory) : 0))
          .catch(() => 0);
        const result = await b.memoryStore.deleteMemory(params);
        if (result && typeof result === "object" && (result as { deleted?: boolean }).deleted) {
          ctx.quotaLedger.recordDeletion(clusterId, existingBytes, 1);
        }
        return result;
      });
    },
    async listFileLocks(params) {
      return withTenant(b => b.coordinationStore.listFileLocks(params));
    },
    async acquireFileLock(params) {
      const expectedBytes = estimatePayloadBytes(params);
      return withTenant(async b => {
        const before = await b.coordinationStore
          .listFileLocks({ pathPrefix: params.path })
          .catch(() => null);
        const prevLock = before?.locks?.find(l => l.path === params.path);
        const existingBytes = prevLock ? estimatePayloadBytes(prevLock) : 0;
        const reservation = ctx.quotaLedger.reserveOverwrite(
          clusterId,
          existingBytes,
          expectedBytes,
          getQuotaLimits()
        );
        let committed = false;
        try {
          const result = await b.coordinationStore.acquireFileLock(params);
          const actualBytes =
            result && typeof result === "object" && "lock" in result && (result as { lock?: unknown }).lock
              ? estimatePayloadBytes((result as { lock: unknown }).lock)
              : expectedBytes;
          reservation.commit(actualBytes, 0);
          committed = true;
          return result;
        } finally {
          if (!committed) reservation.release();
        }
      });
    },
    async releaseFileLock(params) {
      return withTenant(async b => {
        const before = await b.coordinationStore
          .listFileLocks({ pathPrefix: params.path })
          .catch(() => null);
        const prevLock = before?.locks?.find(l => l.path === params.path);
        const existingBytes = prevLock ? estimatePayloadBytes(prevLock) : 0;
        const result = await b.coordinationStore.releaseFileLock(params);
        if (
          existingBytes > 0 &&
          result &&
          typeof result === "object" &&
          (result as { released?: boolean }).released
        ) {
          ctx.quotaLedger.recordDeletion(clusterId, existingBytes, 0);
        }
        return result;
      });
    },
    async listCoordinationTasks(params) {
      return withTenant(b => b.coordinationStore.listTasks(params));
    },
    async upsertCoordinationTask(params) {
      const expectedBytes = estimatePayloadBytes(params);
      return withTenant(async b => {
        let existingBytes = 0;
        if (params.taskId) {
          const before = await b.coordinationStore.listTasks({ limit: 200 }).catch(() => null);
          const prevTask = before?.tasks?.find(t => t.taskId === params.taskId);
          if (prevTask) existingBytes = estimatePayloadBytes(prevTask);
        }
        const reservation = ctx.quotaLedger.reserveOverwrite(
          clusterId,
          existingBytes,
          expectedBytes,
          getQuotaLimits()
        );
        let committed = false;
        try {
          const result = await b.coordinationStore.upsertTask(params);
          const actualBytes =
            result && typeof result === "object" && "task" in result && (result as { task?: unknown }).task
              ? estimatePayloadBytes((result as { task: unknown }).task)
              : expectedBytes;
          reservation.commit(actualBytes, 0);
          committed = true;
          return result;
        } finally {
          if (!committed) reservation.release();
        }
      });
    },
    async deleteCoordinationTask(params) {
      return withTenant(async b => {
        const before = await b.coordinationStore.listTasks({ limit: 200 }).catch(() => null);
        const prevTask = before?.tasks?.find(t => t.taskId === params.taskId);
        const existingBytes = prevTask ? estimatePayloadBytes(prevTask) : 0;
        const result = await b.coordinationStore.deleteTask(params);
        if (
          existingBytes > 0 &&
          result &&
          typeof result === "object" &&
          (result as { deleted?: boolean }).deleted
        ) {
          ctx.quotaLedger.recordDeletion(clusterId, existingBytes, 0);
        }
        return result;
      });
    },
    async listUpstreamMcps() {
      return withTenant(async b => {
        const all = await b.upstreamMcpStore.list();
        const allowed = all
          .filter(
            record =>
              record.transport === "http" &&
              isAllowedMiniUpstreamTransport("streamable-http", record.url).allowed
          )
          .map(redactMiniUpstreamRecord);
        return { mcps: allowed };
      });
    },
    async saveUpstreamMcp(params) {
      assertAllowedMiniUpstreamSave(params);
      const bytes = estimatePayloadBytes(params);
      const saved = await withOverwriteQuota(
        async b => {
          const existing = await b.upstreamMcpStore.get(params.id).catch(() => null);
          return existing ? Buffer.byteLength(JSON.stringify(existing), "utf8") : null;
        },
        bytes,
        async b => {
          const result = await b.upstreamMcpStore.save(params);
          const actualBytes = Buffer.byteLength(JSON.stringify(result.record), "utf8");
          return { result, actualBytes };
        }
      );
      invalidateMiniUpstreamToolCache(clusterId, saved.record.id);
      return {
        ...saved,
        record: redactMiniUpstreamRecord(saved.record)
      };
    },
    async setUpstreamMcpEnabled(params) {
      return withTenant(async b => {
        const existing = await b.upstreamMcpStore.get(params.id);
        if (!existing) {
          throw new Error(`Upstream MCP not found: ${params.id}`);
        }
        if (
          existing.transport !== "http" ||
          !isAllowedMiniUpstreamTransport("streamable-http", existing.url).allowed
        ) {
          throw new Error(`Upstream MCP "${params.id}" is blocked by Nomsod Mini policy.`);
        }
        const updated = await b.upstreamMcpStore.setEnabled(params.id, params.enabled);
        invalidateMiniUpstreamToolCache(clusterId, updated.record.id);
        return {
          ...updated,
          record: redactMiniUpstreamRecord(updated.record)
        };
      });
    },
    async deleteUpstreamMcp(params) {
      return withTenant(async b => {
        const existing = await b.upstreamMcpStore.get(params.id).catch(() => null);
        const existingBytes = existing ? Buffer.byteLength(JSON.stringify(existing), "utf8") : 0;
        const result = await b.upstreamMcpStore.delete(params.id);
        if (result.deleted) {
          ctx.quotaLedger.recordDeletion(clusterId, existingBytes, 1);
          invalidateMiniUpstreamToolCache(clusterId, result.id);
        }
        return result;
      });
    },
    async upstreamMcpListTools(params) {
      return withTenant(async b => {
        const record = await b.upstreamMcpStore.get(params.mcpId);
        if (!record) throw new Error(`Upstream MCP "${params.mcpId}" not found.`);
        if (!record.enabled) throw new Error(`Upstream MCP "${params.mcpId}" is disabled.`);
        const tools = await callMiniHttpUpstreamMcp(record, "list_tools", {
          clusterId,
          timeoutMs: params.timeoutMs,
          extraBlockedIps
        });
        return { mcpId: record.id, transport: record.transport, tools };
      });
    },
    async upstreamMcpDescribeTool(params) {
      return withTenant(async b => {
        const record = await b.upstreamMcpStore.get(params.mcpId);
        if (!record) throw new Error(`Upstream MCP "${params.mcpId}" not found.`);
        if (!record.enabled) throw new Error(`Upstream MCP "${params.mcpId}" is disabled.`);
        const tool = await callMiniHttpUpstreamMcp(record, "describe_tool", {
          clusterId,
          toolName: params.toolName,
          timeoutMs: params.timeoutMs,
          extraBlockedIps
        });
        if (!tool) {
          throw new Error(`Tool "${params.toolName}" not found on upstream MCP "${record.id}".`);
        }
        return { mcpId: record.id, tool };
      });
    },
    async upstreamMcpCallTool(params) {
      if (params.fileBase64Fields && params.fileBase64Fields.length > 0) {
        throw new Error(
          "fileBase64Fields is not supported for upstream MCP calls in Nomsod Mini."
        );
      }
      return withTenant(async b => {
        const record = await b.upstreamMcpStore.get(params.mcpId);
        if (!record) throw new Error(`Upstream MCP "${params.mcpId}" not found.`);
        if (!record.enabled) throw new Error(`Upstream MCP "${params.mcpId}" is disabled.`);
        const result = await callMiniHttpUpstreamMcp(record, "call_tool", {
          clusterId,
          toolName: params.toolName,
          arguments: params.arguments,
          timeoutMs: params.timeoutMs,
          extraBlockedIps
        });
        return { mcpId: record.id, toolName: params.toolName, result };
      });
    },
    async upstreamMcpStop(params) {
      invalidateMiniUpstreamToolCache(clusterId, params.mcpId);
      return {
        ok: true,
        mcpId: params.mcpId,
        message: "HTTPS Streamable HTTP upstream MCP servers are stateless in Nomsod Mini; cached tool catalog cleared."
      };
    }
  };
}

function closeCachedMcpEntry(entry: CachedMiniMcpEntry): void {
  const closable = entry.mcpHandler as unknown as { close?: () => unknown };
  try {
    closable.close?.();
  } catch {
    // Ignore teardown error on evicted handler.
  }
}

export function createMiniMcpHandler(
  options?: MiniMcpHandlerOptions
): (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: Extract<BearerAuthResult, { ok: true }>,
  sessionId: string,
  ctx: MiniServerContext
) => Promise<void> {
  const extraBlockedIps = options?.extraBlockedIps
    ? new Set(options.extraBlockedIps)
    : undefined;
  const maxCachedHandlers = Math.max(1, Math.trunc(options?.maxCachedHandlers ?? DEFAULT_MAX_CACHED_HANDLERS));
  const handlerCache = new Map<string, CachedMiniMcpEntry>();

  const getOrCreateHandler = (
    clusterId: string,
    ctx: MiniServerContext,
    auditLogger: ToolAuditLogger
  ): CachedMiniMcpEntry => {
    const existing = handlerCache.get(clusterId);
    if (existing && existing.ctx === ctx && existing.auditLogger === auditLogger) {
      handlerCache.delete(clusterId);
      handlerCache.set(clusterId, existing);
      return existing;
    }
    if (existing) {
      handlerCache.delete(clusterId);
      closeCachedMcpEntry(existing);
    }
    while (handlerCache.size >= maxCachedHandlers) {
      const oldestKey = handlerCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = handlerCache.get(oldestKey);
      handlerCache.delete(oldestKey);
      if (evicted) closeCachedMcpEntry(evicted);
    }
    const scopedHub = buildMiniScopedHub(ctx, clusterId, extraBlockedIps);
    const mcpHandler = createNomsodMcpHandler(scopedHub, {
      approvalMode: "auto",
      auditLogger,
      forbidDefaultAuditFallback: true,
      checkpointNudgeThreshold: options?.checkpointNudgeThreshold,
      checkpointNudgeIdleResetMs: options?.checkpointNudgeIdleResetMs,
      productName: "Nomsod Mini",
      serverName: "nomsod-mini",
      serverTitle: "Nomsod Mini",
      serverDescription: "Nomsod Mini personal remote computer gateway",
      serverWebsiteUrl: ctx.miniPublicUrl,
      serverIcons: [
        {
          src: `${ctx.miniPublicUrl}/favicon.png`,
          mimeType: "image/png",
          sizes: ["256x256"]
        }
      ]
    });
    const entry: CachedMiniMcpEntry = {
      ctx,
      auditLogger,
      mcpHandler,
      nodeHandler: toNodeHandler(mcpHandler)
    };
    handlerCache.set(clusterId, entry);
    return entry;
  };

  return async (req, res, url, auth, sessionId, ctx) => {
    const rawToolsets =
      url.searchParams.get("tools")?.trim() ||
      url.searchParams.get("toolsets")?.trim() ||
      req.headers["x-nomsod-toolsets"];
    const allowedByPolicy = resolveMiniToolsets(rawToolsets);
    const activeToolsets = new Set<McpToolsetName>();
    for (const toolset of allowedByPolicy) {
      if (MINI_MCP_ENABLED_TOOLSETS.has(toolset as McpToolsetName)) {
        activeToolsets.add(toolset as McpToolsetName);
      }
    }

    if (sessionId && !res.headersSent) {
      res.setHeader("mcp-session-id", sessionId);
    }

    await ctx.tenantManager.withTenant(auth.cluster.clusterId, async lease => {
      const entry = getOrCreateHandler(auth.cluster.clusterId, ctx, lease.bundle.auditLogger);

      let sseStreamId: string | null = null;
      if (req.method === "GET") {
        const streamId = `sse_${randomUUID()}`;
        sseStreamId = streamId;
        const controller = new AbortController();
        controller.signal.addEventListener(
          "abort",
          () => {
            if (!res.writableEnded && !res.destroyed) {
              try {
                res.end();
              } catch {
                res.destroy();
              }
            }
          },
          { once: true }
        );
        ctx.hub.registerSseStream({
          streamId,
          userId: auth.user.userId,
          clusterId: auth.cluster.clusterId,
          controller
        });
        res.once("close", () => {
          ctx.hub.unregisterSseStream(streamId);
        });
      }

      try {
        await miniMcpCallStorage.run({ auth, bundle: lease.bundle }, () =>
          runWithMcpRequestContext(
            {
              accountEmail: auth.user.email,
              tokenKey: auth.token.tokenId,
              toolsets: activeToolsets
            },
            () => entry.nodeHandler(req, res)
          )
        );
      } finally {
        if (sseStreamId) {
          ctx.hub.unregisterSseStream(sseStreamId);
        }
      }
    });
  };
}

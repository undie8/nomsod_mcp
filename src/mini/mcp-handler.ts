import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { ComputerHub } from "../gateway/hub-client.js";
import {
  createNomsodMcpHandler,
  runWithMcpRequestContext,
  type McpToolsetName
} from "../gateway/mcp.js";
import { DEFAULT_MINI_USER_QUOTAS } from "../shared/mini-types.js";
import type { UpstreamMcpRecord } from "../shared/upstream-mcp-types.js";
import type { BearerAuthResult } from "./mini-oauth.js";
import { intersectMiniToolsets, isAllowedMiniUpstreamTransport } from "./mini-policy.js";
import {
  assertAllowedMiniUpstreamSave,
  callMiniHttpUpstreamMcp,
  invalidateMiniUpstreamToolCache
} from "./mini-upstream-http.js";
import type { MiniServerContext, MiniTenantBundle } from "./server.js";

const MINI_MCP_ENABLED_TOOLSETS = new Set<McpToolsetName>([
  "cluster-context",
  "device-info",
  "filesystem",
  "browser",
  "desktop",
  "commands-runtime"
]);

export interface MiniMcpHandlerOptions {
  extraBlockedIps?: Iterable<string>;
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
  auth: Extract<BearerAuthResult, { ok: true }>,
  extraBlockedIps?: ReadonlySet<string>
): ComputerHub {
  const clusterId = auth.cluster.clusterId;
  const callerUserId = auth.user.userId;
  const tokenId = auth.token.tokenId;
  const withTenant = <T>(fn: (bundle: MiniTenantBundle) => Promise<T>): Promise<T> =>
    ctx.tenantManager.withTenant(clusterId, lease => fn(lease.bundle));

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
      return ctx.hub.invokeDevice({
        clusterId,
        innerDeviceId: deviceId,
        method,
        params,
        timeoutMs,
        callerUserId,
        tokenId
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
      return withQuotaWrite(bytes, 1, async b => {
        const result = await b.profileStore.saveGlobalPolicy(params);
        return { result, actualBytes: bytes, actualNewFiles: 1 };
      });
    },
    async saveGlobalSkill(params) {
      const bytes = Buffer.byteLength(params.content ?? "", "utf8");
      return withQuotaWrite(bytes, 1, async b => {
        const result = await b.profileStore.saveGlobalSkill(params);
        return { result, actualBytes: bytes, actualNewFiles: 1 };
      });
    },
    async deleteGlobalSkill(params) {
      return withTenant(async b => {
        const result = await b.profileStore.deleteGlobalSkill(params);
        if (result && typeof result === "object" && (result as { deleted?: boolean }).deleted) {
          ctx.quotaLedger.recordDeletion(clusterId, 0, 1);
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
      const bytes = estimatePayloadBytes(params);
      const expectedNewFiles = params.sessionId ? 0 : 1;
      return withQuotaWrite(bytes, expectedNewFiles, async b => {
        const result = await b.sessionStore.saveSessionCheckpoint(params);
        return { result, actualBytes: bytes, actualNewFiles: expectedNewFiles };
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
      const bytes = estimatePayloadBytes(params);
      const expectedNewFiles = params.memoryId ? 0 : 1;
      return withQuotaWrite(bytes, expectedNewFiles, async b => {
        const result = await b.memoryStore.saveMemory(params);
        return { result, actualBytes: bytes, actualNewFiles: expectedNewFiles };
      });
    },
    async deleteMemory(params) {
      return withTenant(async b => {
        const result = await b.memoryStore.deleteMemory(params);
        if (result && typeof result === "object" && (result as { deleted?: boolean }).deleted) {
          ctx.quotaLedger.recordDeletion(clusterId, 0, 1);
        }
        return result;
      });
    },
    async listFileLocks(params) {
      return withTenant(b => b.coordinationStore.listFileLocks(params));
    },
    async acquireFileLock(params) {
      const bytes = estimatePayloadBytes(params);
      return withQuotaWrite(bytes, 0, async b => {
        const result = await b.coordinationStore.acquireFileLock(params);
        return { result, actualBytes: bytes, actualNewFiles: 0 };
      });
    },
    async releaseFileLock(params) {
      return withTenant(b => b.coordinationStore.releaseFileLock(params));
    },
    async listCoordinationTasks(params) {
      return withTenant(b => b.coordinationStore.listTasks(params));
    },
    async upsertCoordinationTask(params) {
      const bytes = estimatePayloadBytes(params);
      return withQuotaWrite(bytes, 0, async b => {
        const result = await b.coordinationStore.upsertTask(params);
        return { result, actualBytes: bytes, actualNewFiles: 0 };
      });
    },
    async deleteCoordinationTask(params) {
      return withTenant(b => b.coordinationStore.deleteTask(params));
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
      const saved = await withQuotaWrite(bytes, 1, async b => {
        const existing = await b.upstreamMcpStore.get(params.id).catch(() => null);
        const result = await b.upstreamMcpStore.save(params);
        const actualBytes = Buffer.byteLength(JSON.stringify(result.record), "utf8");
        return { result, actualBytes, actualNewFiles: existing ? 0 : 1 };
      });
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

  return async (req, res, url, auth, sessionId, ctx) => {
    const rawToolsets = url.searchParams.get("toolsets") ?? url.searchParams.get("tools");
    const requested = rawToolsets ? rawToolsets.split(",") : null;
    const allowedByPolicy = intersectMiniToolsets(requested);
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
      const scopedHub = buildMiniScopedHub(ctx, auth, extraBlockedIps);
      const mcpHandler = createNomsodMcpHandler(scopedHub, {
        approvalMode: "auto",
        auditLogger: lease.bundle.auditLogger,
        forbidDefaultAuditFallback: true,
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
      const nodeHandler = toNodeHandler(mcpHandler);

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
        await runWithMcpRequestContext(
          {
            accountEmail: auth.user.email,
            toolsets: activeToolsets
          },
          () => nodeHandler(req, res)
        );
      } finally {
        if (sseStreamId) {
          ctx.hub.unregisterSseStream(sseStreamId);
        }
      }
    });
  };
}

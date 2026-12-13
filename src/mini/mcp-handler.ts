import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { ComputerHub } from "../gateway/hub-client.js";
import {
  createNomsodMcpHandler,
  runWithMcpRequestContext,
  type McpToolsetName
} from "../gateway/mcp.js";
import type { BearerAuthResult } from "./mini-oauth.js";
import { intersectMiniToolsets, isAllowedMiniUpstreamTransport } from "./mini-policy.js";
import { assertAllowedMiniUpstreamSave, callMiniHttpUpstreamMcp } from "./mini-upstream-http.js";
import type { MiniServerContext, MiniTenantBundle } from "./server.js";

const MINI_MCP_ENABLED_TOOLSETS = new Set<McpToolsetName>([
  "cluster-context",
  "device-info",
  "filesystem",
  "browser",
  "desktop",
  "commands-runtime"
]);

function buildMiniScopedHub(
  ctx: MiniServerContext,
  auth: Extract<BearerAuthResult, { ok: true }>
): ComputerHub {
  const clusterId = auth.cluster.clusterId;
  const callerUserId = auth.user.userId;
  const tokenId = auth.token.tokenId;
  const withTenant = <T>(fn: (bundle: MiniTenantBundle) => Promise<T>): Promise<T> =>
    ctx.tenantManager.withTenant(clusterId, lease => fn(lease.bundle));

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
      return withTenant(b => b.profileStore.saveGlobalPolicy(params));
    },
    async saveGlobalSkill(params) {
      return withTenant(b => b.profileStore.saveGlobalSkill(params));
    },
    async deleteGlobalSkill(params) {
      return withTenant(b => b.profileStore.deleteGlobalSkill(params));
    },
    async listSessions(params) {
      return withTenant(b => b.sessionStore.listSessions(params));
    },
    async getSession(params) {
      return withTenant(b => b.sessionStore.getSession(params));
    },
    async saveSessionCheckpoint(params) {
      return withTenant(b => b.sessionStore.saveSessionCheckpoint(params));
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
      return withTenant(b => b.memoryStore.saveMemory(params));
    },
    async deleteMemory(params) {
      return withTenant(b => b.memoryStore.deleteMemory(params));
    },
    async listFileLocks(params) {
      return withTenant(b => b.coordinationStore.listFileLocks(params));
    },
    async acquireFileLock(params) {
      return withTenant(b => b.coordinationStore.acquireFileLock(params));
    },
    async releaseFileLock(params) {
      return withTenant(b => b.coordinationStore.releaseFileLock(params));
    },
    async listCoordinationTasks(params) {
      return withTenant(b => b.coordinationStore.listTasks(params));
    },
    async upsertCoordinationTask(params) {
      return withTenant(b => b.coordinationStore.upsertTask(params));
    },
    async deleteCoordinationTask(params) {
      return withTenant(b => b.coordinationStore.deleteTask(params));
    },
    async listUpstreamMcps() {
      return withTenant(async b => {
        const all = await b.upstreamMcpStore.list();
        const allowed = all.filter(
          record =>
            record.transport === "http" &&
            isAllowedMiniUpstreamTransport("streamable-http", record.url).allowed
        );
        return { mcps: allowed };
      });
    },
    async saveUpstreamMcp(params) {
      assertAllowedMiniUpstreamSave(params);
      return withTenant(b => b.upstreamMcpStore.save(params));
    },
    async setUpstreamMcpEnabled(params) {
      return withTenant(b => b.upstreamMcpStore.setEnabled(params.id, params.enabled));
    },
    async deleteUpstreamMcp(params) {
      return withTenant(b => b.upstreamMcpStore.delete(params.id));
    },
    async upstreamMcpListTools(params) {
      return withTenant(async b => {
        const record = await b.upstreamMcpStore.get(params.mcpId);
        if (!record) throw new Error(`Upstream MCP "${params.mcpId}" not found.`);
        if (!record.enabled) throw new Error(`Upstream MCP "${params.mcpId}" is disabled.`);
        const tools = await callMiniHttpUpstreamMcp(record, "list_tools", {
          timeoutMs: params.timeoutMs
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
          toolName: params.toolName,
          timeoutMs: params.timeoutMs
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
          toolName: params.toolName,
          arguments: params.arguments,
          timeoutMs: params.timeoutMs
        });
        return { mcpId: record.id, toolName: params.toolName, result };
      });
    },
    async upstreamMcpStop(params) {
      return {
        ok: true,
        mcpId: params.mcpId,
        message: "HTTPS Streamable HTTP upstream MCP servers are stateless in Nomsod Mini."
      };
    }
  };
}

export function createMiniMcpHandler(): (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: Extract<BearerAuthResult, { ok: true }>,
  sessionId: string,
  ctx: MiniServerContext
) => Promise<void> {
  return async (req, res, url, auth, _sessionId, ctx) => {
    const rawToolsets = url.searchParams.get("toolsets") ?? url.searchParams.get("tools");
    const requested = rawToolsets ? rawToolsets.split(",") : null;
    const allowedByPolicy = intersectMiniToolsets(requested);
    const activeToolsets = new Set<McpToolsetName>();
    for (const toolset of allowedByPolicy) {
      if (MINI_MCP_ENABLED_TOOLSETS.has(toolset as McpToolsetName)) {
        activeToolsets.add(toolset as McpToolsetName);
      }
    }

    const scopedHub = buildMiniScopedHub(ctx, auth);
    const mcpHandler = createNomsodMcpHandler(scopedHub, {
      approvalMode: "auto",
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
  };
}

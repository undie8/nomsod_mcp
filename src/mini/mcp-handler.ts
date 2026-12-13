import type { IncomingMessage, ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { ComputerHub } from "../gateway/hub-client.js";
import {
  createNomsodMcpHandler,
  runWithMcpRequestContext,
  type McpToolsetName
} from "../gateway/mcp.js";
import type { BearerAuthResult } from "./mini-oauth.js";
import { intersectMiniToolsets } from "./mini-policy.js";
import type { MiniServerContext } from "./server.js";

const MINI_MCP_DEVICE_TOOLSETS = new Set<McpToolsetName>([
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
        callerUserId
      });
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
      if (MINI_MCP_DEVICE_TOOLSETS.has(toolset as McpToolsetName)) {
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

    await runWithMcpRequestContext(
      {
        accountEmail: auth.user.email,
        toolsets: activeToolsets
      },
      () => nodeHandler(req, res)
    );
  };
}

import { z } from "zod";
import {
  type ClassifiableDevice,
  DEFAULT_FANOUT_CAP,
  DEFAULT_FANOUT_CONCURRENCY,
  DEFAULT_FANOUT_INCLUDE,
  DEVICE_INCLUDE_FILTERS,
  MAX_LIST_LIMIT,
  MAX_LIST_OFFSET,
  PING_INCLUDE_FILTERS,
  filterAndSummarizeDevices,
  mapWithConcurrency,
  selectFanoutDevices
} from "../../shared/device-visibility.js";
import { readRecentAuditEntries, resolveToolAuditPath, type ToolAuditLogger } from "../audit-log.js";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerDeviceInfoTools(ctx: ToolRegistrationContext, auditLogger?: ToolAuditLogger): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    forbidDefaultAuditFallback,
    productName
  } = ctx;
  const brand = productName ?? "Nomsod MCP";

  server.registerTool(
    "list_computers",
    securedToolConfig(
      {
        title: "List connected computers",
        description:
          `List computers connected to ${brand}. By default (when include is omitted, including for requests like 'my computers' or 'all my devices'), returns full entries only for core cluster agents and SSH targets while hiding support guests and external mini nodes behind count summaries. Only pass include (e.g. ['support'] or ['mini']) or clusterId when the user explicitly asks to inspect those remote categories. Device names are discovered at runtime and are never hardcoded.`,
        inputSchema: z.object({
          include: z.array(z.enum(DEVICE_INCLUDE_FILTERS)).max(5).optional().describe("Optional device categories to expand (e.g. 'core', 'ssh', 'support', 'mini', 'all')."),
          query: z.string().max(120).optional().describe("Case-insensitive substring filter matching deviceId, displayName, or hostname (max 120 chars)."),
          clusterId: z.string().max(120).optional().describe("Optional logical cluster ID filter (max 120 chars)."),
          limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional().describe(`Maximum number of devices to return (1-${MAX_LIST_LIMIT}).`),
          offset: z.number().int().min(0).max(MAX_LIST_OFFSET).optional().describe(`Pagination offset into the matched device list (0-${MAX_LIST_OFFSET}).`)
        })
      },
      readOnlyAnnotations
    ),
    async rawArgs => {
      const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
      const devices = await hub.listDevices();
      const list = Array.isArray(devices) ? (devices as ClassifiableDevice[]) : [];
      return textResult(filterAndSummarizeDevices(list, args));
    }
  );

  server.registerTool(
    "ping_device",
    securedToolConfig(
      {
        title: "Ping connected device",
        description:
          "Measure live round-trip latency (latencyMs) to a connected computer's Agent Guardian. When deviceId is omitted, pings online core cluster agents only (up to 50 sorted by deviceId), excluding support guests, mini nodes, and agentless SSH targets unless opted in via include. Passing an explicit deviceId always pings that target directly.",
        inputSchema: z.object({
          deviceId: z.string().min(1).optional().describe("Target device ID; omit to fan-out ping online core cluster agents."),
          timeoutMs: z.number().int().min(1000).max(30_000).optional().describe("Per-device ping timeout in milliseconds (1000-30000, default 10000)."),
          include: z.array(z.enum(PING_INCLUDE_FILTERS)).max(4).optional().describe("Optional device categories to include in fan-out ping when deviceId is omitted.")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, timeoutMs, include }) => {
      const pingTimeoutMs = timeoutMs ?? 10_000;
      const pingOne = async (targetId: string, displayName?: string) => {
        const startedAt = performance.now();
        try {
          const res = (await hub.request(targetId, "agent.ping", undefined, pingTimeoutMs)) as {
            pong?: boolean;
            agentTime?: string;
            uptimeSeconds?: number;
          };
          const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
          return {
            ok: true,
            deviceId: targetId,
            ...(displayName ? { displayName } : {}),
            latencyMs,
            agentTime: res?.agentTime,
            uptimeSeconds: res?.uptimeSeconds
          };
        } catch (err) {
          const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
          return {
            ok: false,
            deviceId: targetId,
            ...(displayName ? { displayName } : {}),
            latencyMs,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      };

      if (deviceId) {
        return textResult(await pingOne(deviceId));
      }

      const devices = await hub.listDevices();
      const list = Array.isArray(devices) ? (devices as ClassifiableDevice[]) : [];
      const requestedInclude = include?.includes("all")
        ? (["core", "support", "mini"] as const)
        : (include ?? DEFAULT_FANOUT_INCLUDE);
      const selection = selectFanoutDevices(list, {
        include: requestedInclude,
        cap: DEFAULT_FANOUT_CAP
      });
      const results = await mapWithConcurrency(
        selection.selected,
        DEFAULT_FANOUT_CONCURRENCY,
        d => pingOne(d.deviceId, d.displayName)
      );
      return textResult({
        count: results.length,
        results,
        truncated: selection.truncated,
        capSkippedCount: selection.capSkippedCount,
        skippedByCategory: selection.skippedByCategory
      });
    }
  );

  server.registerTool(
    "get_recent_activity",
    securedToolConfig(
      {
        title: "Get recent MCP tool activity",
        description:
          "Read recent tool execution entries from the gateway's redacted JSONL audit log (read-only). Supports filtering by tool, deviceId, reqId, or errorsOnly.",
        inputSchema: z.object({
          limit: z.number().int().min(1).max(100).optional().describe("Maximum audit entries to return (1-100, default 25)."),
          errorsOnly: z.boolean().optional().describe("If true, return only failed tool invocations."),
          tool: z.string().min(1).max(120).optional().describe("Filter by exact MCP tool name (max 120 chars)."),
          deviceId: z.string().min(1).max(128).optional().describe("Filter by target deviceId (max 128 chars)."),
          reqId: z.string().min(1).max(128).optional().describe("Filter by MCP request correlation ID (max 128 chars)."),
          includeArgs: z.boolean().optional().describe("If true, include redacted tool arguments in each entry (default false).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ limit, errorsOnly, tool, deviceId, reqId, includeArgs }) => {
      if (!auditLogger && forbidDefaultAuditFallback) {
        return textResult({
          count: 0,
          entries: []
        });
      }
      if (auditLogger) {
        await auditLogger.flush();
      }
      const auditPath = auditLogger?.filePath || resolveToolAuditPath();
      const rawEntries = await readRecentAuditEntries(auditPath, {
        limit: limit ?? 25,
        errorsOnly,
        tool,
        deviceId,
        reqId
      });
      const entries = includeArgs
        ? rawEntries
        : rawEntries.map(({ args: _args, ...rest }) => rest);
      return textResult({
        count: entries.length,
        entries
      });
    }
  );

  server.registerTool(
    "get_system_info",
    securedToolConfig(
      {
        title: "Get computer system information",
        description: "Read system information from a connected computer.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId }) => textResult(await hub.request(deviceId, "system.info"))
  );

  server.registerTool(
    "list_processes",
    securedToolConfig(
      {
        title: "List running processes",
        description:
          "List running processes on a connected computer (read-only), sorted by memory or CPU usage. Excludes raw command-line arguments to protect secrets.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          sortBy: z.enum(["memory", "cpu"]).optional().describe("Sort order for process list ('memory' or 'cpu')."),
          limit: z.number().int().min(1).max(100).optional().describe("Maximum number of processes to return (1-100)."),
          filter: z.string().min(1).max(120).optional().describe("Case-insensitive substring filter on process name (max 120 chars).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, sortBy, limit, filter }) =>
      textResult(await hub.request(deviceId, "system.processes", { sortBy, limit, filter }))
  );
}

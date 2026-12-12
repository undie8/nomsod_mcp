import { z } from "zod";
import { readRecentAuditEntries, resolveToolAuditPath, type ToolAuditLogger } from "../audit-log.js";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerDeviceInfoTools(ctx: ToolRegistrationContext, auditLogger?: ToolAuditLogger): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations,
    tryCreatePreviewLink
  } = ctx;

  server.registerTool(
    "list_computers",
    securedToolConfig(
      {
        title: "List connected computers",
        description:
          "List computers currently connected to Nomsod MCP. Device names are discovered at runtime and are never hardcoded."
      },
      readOnlyAnnotations
    ),
    async () => textResult({ computers: await hub.listDevices() })
  );

  server.registerTool(
    "ping_device",
    securedToolConfig(
      {
        title: "Ping connected device",
        description:
          "Measure live round-trip latency (latencyMs) to a connected computer's Agent Guardian (or all online computers when deviceId is omitted).",
        inputSchema: z.object({
          deviceId: z.string().min(1).optional(),
          timeoutMs: z.number().int().min(1000).max(30_000).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, timeoutMs }) => {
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

      const devices = (await hub.listDevices()) as Array<{
        deviceId?: string;
        displayName?: string;
        online?: boolean;
      }>;
      const onlineDevices = Array.isArray(devices)
        ? devices.filter(d => d && typeof d.deviceId === "string" && d.online !== false)
        : [];
      const results = await Promise.all(
        onlineDevices.map(d => pingOne(d.deviceId!, d.displayName))
      );
      return textResult({
        count: results.length,
        results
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
          limit: z.number().int().min(1).max(100).optional(),
          errorsOnly: z.boolean().optional(),
          tool: z.string().min(1).max(120).optional(),
          deviceId: z.string().min(1).max(128).optional(),
          reqId: z.string().min(1).max(128).optional(),
          includeArgs: z.boolean().optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ limit, errorsOnly, tool, deviceId, reqId, includeArgs }) => {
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
          deviceId: z.string().min(1)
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
          deviceId: z.string().min(1),
          sortBy: z.enum(["memory", "cpu"]).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          filter: z.string().min(1).max(120).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, sortBy, limit, filter }) =>
      textResult(await hub.request(deviceId, "system.processes", { sortBy, limit, filter }))
  );
}

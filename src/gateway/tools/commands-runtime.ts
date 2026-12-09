import { z } from "zod";
import { resolveUpstreamFileBase64Fields, type RemoteFileChunkResponse } from "../../supervisor/upstream-mcp-store.js";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerCommandsRuntimeTools(ctx: ToolRegistrationContext): void {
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
    "execute_command",
    securedToolConfig(
      {
        title: "Execute command",
        description:
          "Execute a shell command on a connected computer. Windows defaults to PowerShell with Unicode-safe EncodedCommand; macOS defaults to zsh.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          command: z.string().min(1),
          cwd: z.string().optional(),
          shell: z.string().optional(),
          timeoutMs: z.number().int().min(1000).max(300000).optional(),
          maxOutputChars: z.number().int().min(1024).max(262144).optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, command, cwd, shell, timeoutMs, maxOutputChars }) => {
      const effectiveTimeoutMs =
        typeof timeoutMs === "number"
          ? Math.min(Math.max(timeoutMs, 1_000), 300_000)
          : 120_000;
      try {
        return textResult(
          await hub.request(
            deviceId,
            "shell.exec",
            { command, cwd, shell, timeoutMs: effectiveTimeoutMs, maxOutputChars },
            effectiveTimeoutMs + 10_000
          )
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timed?\s*out|timeout/i.test(msg)) {
          throw new Error(
            `${msg} Hint: For long-running commands (e.g. >120s builds/installs), use execute_command_async and poll with get_command_status.`
          );
        }
        throw err;
      }
    }
  );

  server.registerTool(
    "execute_command_async",
    securedToolConfig(
      {
        title: "Execute command asynchronously",
        description:
          "Start a shell command asynchronously on a connected computer and return a jobId for status tracking.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          command: z.string().min(1),
          cwd: z.string().optional(),
          shell: z.string().optional(),
          timeoutMs: z.number().int().min(1000).max(86_400_000).optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, command, cwd, shell, timeoutMs }) =>
      textResult(
        await hub.request(deviceId, "job.start", { command, cwd, shell, timeoutMs })
      )
  );

  server.registerTool(
    "get_command_status",
    securedToolConfig(
      {
        title: "Get asynchronous command status",
        description:
          "Retrieve status and output lines of an async job. Use outputMode='head_tail' to keep both initial errors and final summary lines when output is long.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          jobId: z.string().min(1),
          maxLines: z.number().int().min(1).max(500).optional(),
          waitMs: z.number().int().min(0).max(25000).optional(),
          outputMode: z.enum(["tail", "head_tail"]).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, jobId, maxLines, waitMs, outputMode }) =>
      textResult(
        await hub.request(
          deviceId,
          "job.status",
          { jobId, maxLines, waitMs, outputMode },
          waitMs && waitMs > 0 ? Math.max(30_000, waitMs + 10_000) : undefined
        )
      )
  );

  server.registerTool(
    "cancel_command",
    securedToolConfig(
      {
        title: "Cancel asynchronous command",
        description:
          "Cancel a running asynchronous command job on a connected computer.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          jobId: z.string().min(1)
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, jobId }) =>
      textResult(
        await hub.request(deviceId, "job.cancel", { jobId })
      )
  );

  server.registerTool(
    "send_command_input",
    securedToolConfig(
      {
        title: "Send input to asynchronous command",
        description:
          "Write UTF-8 text to stdin of a running asynchronous command job (pipe-based stdin: supports interactive [y/N] prompts, line-based CLIs, and pipe REPLs; not full-PTY apps like vim or sudo).",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          jobId: z.string().min(1),
          input: z.string().max(65_536),
          appendNewline: z.boolean().optional(),
          closeStdin: z.boolean().optional()
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, jobId, input, appendNewline, closeStdin }) =>
      textResult(
        await hub.request(deviceId, "job.send_input", {
          jobId,
          input,
          appendNewline,
          closeStdin
        })
      )
  );

  server.registerTool(
    "list_commands",
    securedToolConfig(
      {
        title: "List asynchronous commands",
        description:
          "List running and recent asynchronous command jobs on a connected computer (compact metadata without output tails; use get_command_status for stdout/stderr).",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          status: z.enum(["all", "running", "completed", "failed", "cancelled"]).optional(),
          limit: z.number().int().min(1).max(200).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, status, limit }) => {
      const res = (await hub.request(deviceId, "job.list")) as {
        jobs?: Array<{
          jobId: string;
          command: string;
          cwd?: string;
          shell: string;
          pid?: number;
          status: string;
          exitCode?: number | null;
          signal?: string | null;
          startedAt: number;
          finishedAt?: number;
          durationMs: number;
          totalStdoutLines: number;
          totalStderrLines: number;
        }>;
        lastAction?: unknown;
      };
      const allJobs = Array.isArray(res?.jobs) ? res.jobs : [];
      const filterStatus = status && status !== "all" ? status : undefined;
      const maxItems = limit ?? 50;
      const filtered = filterStatus ? allJobs.filter(j => j.status === filterStatus) : allJobs;
      filtered.sort((a, b) => {
        const aRunning = a.status === "running" ? 1 : 0;
        const bRunning = b.status === "running" ? 1 : 0;
        if (aRunning !== bRunning) return bRunning - aRunning;
        return (b.startedAt || 0) - (a.startedAt || 0);
      });
      const jobs = filtered.slice(0, maxItems).map(j => ({
        jobId: j.jobId,
        command: j.command.length > 240 ? `${j.command.slice(0, 240)}...` : j.command,
        cwd: j.cwd,
        shell: j.shell,
        pid: j.pid,
        status: j.status,
        exitCode: j.exitCode,
        signal: j.signal,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        durationMs: j.durationMs,
        totalStdoutLines: j.totalStdoutLines,
        totalStderrLines: j.totalStderrLines
      }));
      return textResult({
        totalJobs: allJobs.length,
        totalMatched: filtered.length,
        jobs
      });
    }
  );

  server.registerTool(
    "device_runtime_status",
    securedToolConfig(
      {
        title: "Device action runtime status",
        description:
          "Show the selected computer's long-lived Agent Guardian and replaceable action worker status.",
        inputSchema: z.object({
          deviceId: z.string().min(1)
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId }) =>
      textResult(
        await hub.request(deviceId, "agent.runtime_status", undefined, 30_000)
      )
  );

  server.registerTool(
    "reload_device_runtime",
    securedToolConfig(
      {
        title: "Safely reload a device action runtime",
        description:
          "Typecheck, snapshot, health-check, and blue/green switch the selected computer's action worker while its Agent Guardian keeps the device connection alive.",
        inputSchema: z.object({
          deviceId: z.string().min(1)
        })
      },
      writeAnnotations
    ),
    async ({ deviceId }) =>
      textResult(
        await hub.request(deviceId, "agent.reload_runtime", undefined, 180_000)
      )
  );

  server.registerTool(
    "rollback_device_runtime",
    securedToolConfig(
      {
        title: "Rollback a device action runtime",
        description:
          "Switch the selected computer back to its previous known-good action worker without reconnecting the Agent Guardian.",
        inputSchema: z.object({
          deviceId: z.string().min(1)
        })
      },
      writeAnnotations
    ),
    async ({ deviceId }) =>
      textResult(
        await hub.request(
          deviceId,
          "agent.rollback_runtime",
          undefined,
          180_000
        )
      )
  );

  server.registerTool(
    "windows_autologon",
    securedToolConfig(
      {
        title: "Windows one-shot auto-logon",
        description:
          "Inspect or trigger on-demand one-shot Windows auto-logon using credentials pre-stored locally in Windows LSA Secrets (via setup-boot-mode.ps1), or reconnect a disconnected RDP session back to console ('reconnect_console' via tscon to fix black screenshots). Never accepts or returns passwords. Normal reboots and physical logins still require a password/PIN.",
        inputSchema: {
          deviceId: z.string().min(1),
          action: z.enum(["status", "arm_and_reboot", "arm_only", "disarm", "reconnect_console"]),
          rebootDelaySeconds: z.number().int().min(2).max(60).optional(),
          lockAfterLogon: z.boolean().optional()
        }
      },
      destructiveAnnotations
    ),
    async ({ deviceId, action, rebootDelaySeconds, lockAfterLogon }) =>
      textResult(
        await hub.request(
          deviceId,
          "windows.autologon",
          { action, rebootDelaySeconds, lockAfterLogon },
          20_000
        )
      )
  );

  if (hub.runtimeStatus) {
    server.registerTool(
      "runtime_status",
      securedToolConfig(
        {
          title: "Nomsod runtime status",
          description:
            "Show the active runtime generation and self-healing supervisor state."
        },
        readOnlyAnnotations
      ),
      async () => textResult(await hub.runtimeStatus!())
    );
  }

  if (hub.reloadRuntime) {
    server.registerTool(
      "reload_runtime",
      securedToolConfig(
        {
          title: "Safely reload Nomsod runtime",
          description:
            "Create a candidate runtime snapshot, health-check it, and switch traffic only if healthy. The old runtime stays alive during cut-over so the MCP connection can finish this call."
        },
        writeAnnotations
      ),
      async () => textResult(await hub.reloadRuntime!())
    );
  }

  if (hub.listUpstreamMcps && hub.upstreamMcpListTools && hub.upstreamMcpDescribeTool && hub.upstreamMcpCallTool) {
    server.registerTool(
      "list_upstream_mcps",
      securedToolConfig(
        {
          title: "List upstream MCP servers and tools",
          description:
            "List all cluster-synced upstream MCP servers registered in Nomsod Hub. Optionally pass mcpId (and deviceId for stdio MCPs) to discover that server's available tool summaries without bloating tools/list.",
          inputSchema: z.object({
            mcpId: z.string().min(1).max(64).optional(),
            deviceId: z.string().min(1).max(128).optional(),
            timeoutMs: z.number().int().min(1000).max(180000).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ mcpId, deviceId, timeoutMs }) => {
        if (mcpId) {
          return textResult(await hub.upstreamMcpListTools!({ mcpId, deviceId, timeoutMs }));
        }
        return textResult(await hub.listUpstreamMcps!());
      }
    );

    server.registerTool(
      "describe_upstream_tool",
      securedToolConfig(
        {
          title: "Describe an upstream MCP tool schema",
          description:
            "Fetch the full description and JSON inputSchema for one specific tool on a registered upstream MCP server before calling it.",
          inputSchema: z.object({
            mcpId: z.string().min(1).max(64),
            toolName: z.string().min(1).max(128),
            deviceId: z.string().min(1).max(128).optional(),
            timeoutMs: z.number().int().min(1000).max(180000).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ mcpId, toolName, deviceId, timeoutMs }) =>
        textResult(await hub.upstreamMcpDescribeTool!({ mcpId, toolName, deviceId, timeoutMs }))
    );

    server.registerTool(
      "call_upstream_mcp",
      securedToolConfig(
        {
          title: "Call a tool on an upstream MCP server",
          description:
            "Invoke a tool on an enabled upstream MCP server (stdio on deviceId; http via supervisor). Supports fileBase64Fields for server-side binary injection. Call list_upstream_mcps and describe_upstream_tool first.",
          inputSchema: z.object({
            mcpId: z.string().min(1).max(64),
            toolName: z.string().min(1).max(128),
            arguments: z.record(z.string(), z.unknown()).optional(),
            fileBase64Fields: z
              .array(
                z.object({
                  field: z.string().min(1).max(128),
                  path: z.string().min(1).max(1024),
                  deviceId: z.string().min(1).max(128).optional(),
                  filenameField: z.string().min(1).max(128).optional(),
                  mimeTypeField: z.string().min(1).max(128).optional(),
                  dataUri: z.boolean().optional()
                })
              )
              .max(10)
              .optional(),
            deviceId: z.string().min(1).max(128).optional(),
            timeoutMs: z.number().int().min(1000).max(180000).optional()
          })
        },
        destructiveAnnotations
      ),
      async ({ mcpId, toolName, arguments: toolArgs, fileBase64Fields, deviceId, timeoutMs }) => {
        const resolvedArgs =
          fileBase64Fields && fileBase64Fields.length > 0
            ? await resolveUpstreamFileBase64Fields({
                baseArgs: toolArgs,
                fields: fileBase64Fields,
                defaultDeviceId: deviceId,
                readRemoteChunk: async (devId, filePath, offset, length) =>
                  (await hub.request(
                    devId,
                    "fs.read_chunk",
                    { path: filePath, offset, length },
                    60_000
                  )) as RemoteFileChunkResponse
              })
            : toolArgs;
        return textResult(
          await hub.upstreamMcpCallTool!({
            mcpId,
            toolName,
            arguments: resolvedArgs,
            deviceId,
            timeoutMs
          })
        );
      }
    );
  }

  if (hub.saveUpstreamMcp && hub.setUpstreamMcpEnabled && hub.deleteUpstreamMcp && hub.upstreamMcpStop) {
    server.registerTool(
      "manage_upstream_mcp",
      securedToolConfig(
        {
          title: "Manage upstream MCP registrations",
          description:
            "Register, update, enable, disable, delete, or stop an upstream MCP server in Nomsod Hub (cluster-synced). Never pass literal secrets/tokens in env or headers — use ${ENV_VAR} placeholders instead.",
          inputSchema: z.object({
            action: z.enum(["save", "enable", "disable", "delete", "stop"]),
            id: z.string().min(1).max(64),
            name: z.string().max(120).optional(),
            description: z.string().max(400).optional(),
            transport: z.enum(["stdio", "http"]).optional(),
            enabled: z.boolean().optional(),
            command: z.string().max(260).optional(),
            args: z.array(z.string().max(400)).max(40).optional(),
            url: z.string().max(512).optional(),
            headers: z.record(z.string(), z.string().max(512)).optional(),
            env: z.record(z.string(), z.string().max(512)).optional(),
            idleTimeoutMs: z.number().int().min(30000).max(7200000).optional(),
            allowedTools: z.array(z.string().max(128)).max(100).optional(),
            disabledTools: z.array(z.string().max(128)).max(100).optional(),
            tags: z.array(z.string().max(40)).max(12).optional(),
            deviceId: z.string().min(1).max(128).optional()
          })
        },
        destructiveAnnotations
      ),
      async params => {
        if (params.action === "enable") {
          return textResult(await hub.setUpstreamMcpEnabled!({ id: params.id, enabled: true }));
        }
        if (params.action === "disable") {
          return textResult(await hub.setUpstreamMcpEnabled!({ id: params.id, enabled: false }));
        }
        if (params.action === "delete") {
          return textResult(await hub.deleteUpstreamMcp!({ id: params.id }));
        }
        if (params.action === "stop") {
          return textResult(await hub.upstreamMcpStop!({ mcpId: params.id, deviceId: params.deviceId }));
        }
        if (!params.transport) {
          throw new Error('action "save" requires transport ("stdio" or "http").');
        }
        return textResult(
          await hub.saveUpstreamMcp!({
            id: params.id,
            name: params.name,
            description: params.description,
            transport: params.transport,
            enabled: params.enabled,
            command: params.command,
            args: params.args,
            url: params.url,
            headers: params.headers,
            env: params.env,
            idleTimeoutMs: params.idleTimeoutMs,
            allowedTools: params.allowedTools,
            disabledTools: params.disabledTools,
            tags: params.tags
          })
        );
      }
    );
  }

  if (hub.rollbackRuntime) {
    server.registerTool(
      "rollback_runtime",
      securedToolConfig(
        {
          title: "Rollback Nomsod runtime",
          description:
            "Switch back to the previous known-good runtime release with a health-checked blue/green cut-over."
        },
        writeAnnotations
      ),
      async () => textResult(await hub.rollbackRuntime!())
    );
  }
}

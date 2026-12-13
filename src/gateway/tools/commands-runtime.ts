import { z } from "zod";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerCommandsRuntimeTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations
  } = ctx;

  server.registerTool(
    "execute_command",
    securedToolConfig(
      {
        title: "Execute command",
        description:
          "Execute a shell command on a connected computer. Windows defaults to PowerShell with Unicode-safe EncodedCommand; macOS defaults to zsh.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          command: z.string().min(1).describe("Shell command string to execute."),
          cwd: z.string().optional().describe("Optional working directory path on the target computer."),
          shell: z.string().optional().describe("Optional shell override (e.g. 'powershell', 'cmd', 'zsh', 'bash')."),
          timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Command timeout in milliseconds (1000-300000, default 120000)."),
          maxOutputChars: z.number().int().min(1024).max(262144).optional().describe("Maximum combined stdout/stderr characters to return (1024-262144).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          command: z.string().min(1).describe("Shell command string to run asynchronously."),
          cwd: z.string().optional().describe("Optional working directory path on the target computer."),
          shell: z.string().optional().describe("Optional shell override (e.g. 'powershell', 'cmd', 'zsh', 'bash')."),
          timeoutMs: z.number().int().min(1000).max(86_400_000).optional().describe("Async job timeout in milliseconds (1000-86400000, up to 24h).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          jobId: z.string().min(1).describe("Async job ID returned by execute_command_async."),
          maxLines: z.number().int().min(1).max(500).optional().describe("Maximum stdout/stderr lines to return per stream (1-500)."),
          waitMs: z.number().int().min(0).max(25000).optional().describe("Optional long-poll wait in milliseconds before returning (0-25000)."),
          outputMode: z.enum(["tail", "head_tail"]).optional().describe("Output slicing mode: 'tail' (default) or 'head_tail' to preserve opening and closing lines.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          jobId: z.string().min(1).describe("Running async job ID to cancel.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          jobId: z.string().min(1).describe("Running async job ID whose stdin will receive input."),
          input: z.string().max(65_536).describe("UTF-8 text to write to the job's stdin (max 65536 chars)."),
          appendNewline: z.boolean().optional().describe("If true, append a trailing newline after input."),
          closeStdin: z.boolean().optional().describe("If true, close stdin (EOF) after writing input.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          status: z.enum(["all", "running", "completed", "failed", "cancelled"]).optional().describe("Filter jobs by lifecycle status (default 'all')."),
          limit: z.number().int().min(1).max(200).optional().describe("Maximum number of jobs to return (1-200, default 50).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.")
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
          deviceId: z.string().min(1).describe("Target Windows computer deviceId from list_computers."),
          action: z.enum(["status", "arm_and_reboot", "arm_only", "disarm", "reconnect_console"]).describe("Auto-logon or console reconnect action to execute."),
          rebootDelaySeconds: z.number().int().min(2).max(60).optional().describe("Delay in seconds before rebooting when action='arm_and_reboot' (2-60)."),
          lockAfterLogon: z.boolean().optional().describe("If true, lock the desktop session immediately after auto-logon completes.")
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
            mcpId: z.string().min(1).max(64).optional().describe("Optional upstream MCP ID to list its tools instead of listing servers."),
            deviceId: z.string().min(1).max(128).optional().describe("Target deviceId required when querying a stdio upstream MCP."),
            timeoutMs: z.number().int().min(1000).max(180000).optional().describe("Discovery timeout in milliseconds (1000-180000).")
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
            mcpId: z.string().min(1).max(64).describe("Registered upstream MCP server ID (1-64 chars)."),
            toolName: z.string().min(1).max(128).describe("Exact tool name returned by list_upstream_mcps (1-128 chars)."),
            deviceId: z.string().min(1).max(128).optional().describe("Target deviceId for stdio upstream MCP servers."),
            timeoutMs: z.number().int().min(1000).max(180000).optional().describe("Schema fetch timeout in milliseconds (1000-180000).")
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
            mcpId: z.string().min(1).max(64).describe("Registered upstream MCP server ID (1-64 chars)."),
            toolName: z.string().min(1).max(128).describe("Exact tool name on the upstream MCP server (1-128 chars)."),
            arguments: z.record(z.string(), z.unknown()).optional().describe("JSON object of tool arguments matching describe_upstream_tool schema."),
            fileBase64Fields: z
              .array(
                z.object({
                  field: z.string().min(1).max(128).describe("Target argument field path to populate with base64 file bytes."),
                  path: z.string().min(1).max(1024).describe("Absolute file path on the source device to read."),
                  deviceId: z.string().min(1).max(128).optional().describe("Optional deviceId to read the file from (defaults to tool deviceId)."),
                  filenameField: z.string().min(1).max(128).optional().describe("Optional argument field name to populate with the file basename."),
                  mimeTypeField: z.string().min(1).max(128).optional().describe("Optional argument field name to populate with the detected MIME type."),
                  dataUri: z.boolean().optional().describe("If true, format injected content as a data:<mime>;base64,... URI.")
                })
              )
              .max(10)
              .optional()
              .describe("Optional server-side file-to-base64 injection mappings (max 10 files)."),
            deviceId: z.string().min(1).max(128).optional().describe("Target deviceId for stdio upstream MCP servers."),
            timeoutMs: z.number().int().min(1000).max(180000).optional().describe("Tool invocation timeout in milliseconds (1000-180000).")
          })
        },
        destructiveAnnotations
      ),
      async ({ mcpId, toolName, arguments: toolArgs, fileBase64Fields, deviceId, timeoutMs }) =>
        textResult(
          await hub.upstreamMcpCallTool!({
            mcpId,
            toolName,
            arguments: toolArgs,
            fileBase64Fields,
            deviceId,
            timeoutMs
          })
        )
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
            action: z.enum(["save", "enable", "disable", "delete", "stop"]).describe("Upstream MCP management operation to perform."),
            id: z.string().min(1).max(64).describe("Unique upstream MCP server ID (1-64 chars)."),
            name: z.string().max(120).optional().describe("Human-readable server display name (max 120 chars)."),
            description: z.string().max(400).optional().describe("Optional server description (max 400 chars)."),
            transport: z.enum(["stdio", "http"]).optional().describe("Transport type ('stdio' or 'http'; required when action='save')."),
            enabled: z.boolean().optional().describe("Whether the upstream MCP server is enabled."),
            command: z.string().max(260).optional().describe("Executable command for stdio transport (max 260 chars)."),
            args: z.array(z.string().max(400)).max(40).optional().describe("CLI arguments for stdio transport (max 40 args, 400 chars each)."),
            url: z.string().max(512).optional().describe("Endpoint URL for HTTP transport (max 512 chars)."),
            headers: z.record(z.string(), z.string().max(512)).optional().describe("HTTP headers using ${ENV_VAR} secret placeholders."),
            env: z.record(z.string(), z.string().max(512)).optional().describe("Environment variables for stdio processes using ${ENV_VAR} placeholders."),
            idleTimeoutMs: z.number().int().min(30000).max(7200000).optional().describe("Idle shutdown timeout for stdio workers in ms (30000-7200000)."),
            allowedTools: z.array(z.string().max(128)).max(100).optional().describe("Optional allowlist of exposed tool names (max 100)."),
            disabledTools: z.array(z.string().max(128)).max(100).optional().describe("Optional denylist of hidden tool names (max 100)."),
            tags: z.array(z.string().max(40)).max(12).optional().describe("Optional organization tags (max 12 tags, 40 chars each)."),
            deviceId: z.string().min(1).max(128).optional().describe("Optional target deviceId when stopping a stdio worker.")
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

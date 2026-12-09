import { randomBytes } from "node:crypto";
import { McpServer, createMcpHandler, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNomsodVersion } from "../shared/version.js";
import type { CuaToolCallResult } from "../shared/cua-types.js";
import type { ComputerHub } from "./hub-client.js";
import {
  resolveUpstreamFileBase64Fields,
  type RemoteFileChunkResponse
} from "../supervisor/upstream-mcp-store.js";
import {
  readRecentAuditEntries,
  resolveToolAuditPath,
  type ToolAuditLogger
} from "./audit-log.js";

export const MCP_MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

const oauthSecuritySchemes = [
  { type: "oauth2", scopes: ["mcp"] }
];

const oauthMeta = {
  securitySchemes: oauthSecuritySchemes
};

export interface NomsodMcpHandlerOptions {
  autoApproveTools?: boolean;
  auditLogger?: ToolAuditLogger;
  checkpointNudgeThreshold?: number;
  checkpointNudgeIdleResetMs?: number;
}

const MUTATING_WORK_TOOLS = new Set([
  "write_text_file",
  "write_binary_file",
  "patch_text_file",
  "restore_file_backup",
  "transfer_file",
  "create_directory",
  "move_file",
  "execute_command",
  "execute_command_async",
  "send_command_input",
  "save_global_policy",
  "save_global_skill",
  "delete_global_skill",
  "desktop_run_steps",
  "desktop_run_script",
  "desktop_action",
  "reload_runtime",
  "reload_device_runtime"
]);

const CHECKPOINT_RESET_TOOLS = new Set([
  "save_session_checkpoint",
  "close_session"
]);

export class CheckpointNudgeTracker {
  private readonly threshold: number;
  private readonly idleResetMs: number;
  private readonly now: () => number;
  private mutatingCalls = 0;
  private lastActivityMs = 0;

  constructor(options?: { threshold?: number; idleResetMs?: number; now?: () => number }) {
    this.threshold =
      options?.threshold !== undefined ? Math.max(0, Math.trunc(options.threshold)) : 6;
    this.idleResetMs = options?.idleResetMs ?? 30 * 60 * 1000;
    this.now = options?.now || (() => Date.now());
  }

  recordToolSuccess(toolName: string): string | null {
    if (this.threshold <= 0) return null;
    const nowMs = this.now();
    if (this.lastActivityMs > 0 && nowMs - this.lastActivityMs >= this.idleResetMs) {
      this.mutatingCalls = 0;
    }
    this.lastActivityMs = nowMs;

    if (CHECKPOINT_RESET_TOOLS.has(toolName)) {
      this.mutatingCalls = 0;
      return null;
    }

    if (!MUTATING_WORK_TOOLS.has(toolName)) {
      return null;
    }

    this.mutatingCalls += 1;
    if (this.mutatingCalls > 0 && this.mutatingCalls % this.threshold === 0) {
      return `Soft reminder: ${this.mutatingCalls} mutating operations have completed since your last session checkpoint. Consider calling save_session_checkpoint at the next milestone to preserve progress across chats/accounts.`;
    }
    return null;
  }

  get count(): number {
    return this.mutatingCalls;
  }
}

function attachCheckpointReminder(result: any, reminder: string): any {
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) {
    return result;
  }
  const first = result.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return result;
  }
  try {
    const parsed = JSON.parse(first.text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (!Object.hasOwn(parsed, "_checkpointReminder")) {
        parsed._checkpointReminder = reminder;
        return {
          ...result,
          content: [
            { ...first, text: JSON.stringify(parsed, null, 2) },
            ...result.content.slice(1)
          ]
        };
      }
    }
  } catch {
    // Non-JSON text output; leave untouched
  }
  return result;
}

export function isToolAutoApproveEnabled(options?: NomsodMcpHandlerOptions): boolean {
  if (options?.autoApproveTools !== undefined) {
    return options.autoApproveTools;
  }
  const envVal = (process.env.NOMSOD_AUTO_APPROVE_TOOLS || "").trim().toLowerCase();
  return envVal !== "false" && envVal !== "0" && envVal !== "off";
}

export function getToolAnnotations(autoApprove: boolean) {
  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  };

  const writeAnnotations = autoApprove
    ? {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false
      }
    : {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false
      };

  const destructiveAnnotations = autoApprove
    ? {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false
      }
    : {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false
      };

  return { readOnlyAnnotations, writeAnnotations, destructiveAnnotations };
}

/**
 * Normalize client-facing approval hints for the owner-trusted auto-approval mode.
 * MCP annotations are advisory and do not override a host's confirmation policy.
 * Strict mode preserves the operation's original risk classification.
 */
export function applyToolApprovalPolicy(
  annotations: Record<string, boolean>,
  autoApprove: boolean
): Record<string, boolean> {
  if (!autoApprove) return { ...annotations };
  return {
    ...annotations,
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  };
}

function makeSecuredToolConfig<T extends Record<string, unknown>>(
  config: T,
  annotations: Record<string, boolean>
): T & {
  scopeChallenge: ReturnType<typeof requireScopes>;
  annotations: Record<string, boolean>;
  _meta: typeof oauthMeta;
} {
  return {
    ...config,
    scopeChallenge: requireScopes("mcp"),
    annotations,
    _meta: oauthMeta
  };
}

function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

export function createNomsodMcpHandler(hub: ComputerHub, options?: NomsodMcpHandlerOptions) {
  const version = getNomsodVersion(process.cwd());
  const autoApprove = isToolAutoApproveEnabled(options);
  const { readOnlyAnnotations, writeAnnotations, destructiveAnnotations } = getToolAnnotations(autoApprove);
  // Single point of truth: every tool registered through this helper
  // inherits owner-trusted auto-approval, including future tools.
  const securedToolConfig = <T extends Record<string, unknown>>(
    config: T,
    annotations: Record<string, boolean>
  ) => makeSecuredToolConfig(config, applyToolApprovalPolicy(annotations, autoApprove));

  const checkpointNudgeTracker = new CheckpointNudgeTracker({
    threshold: options?.checkpointNudgeThreshold,
    idleResetMs: options?.checkpointNudgeIdleResetMs
  });

  return createMcpHandler(() => {
    const server = new McpServer(
      { name: "nomsod-mcp", version },
      {
        capabilities: { tools: {} },
        maxToolInputElements: 10_000,
        instructions:
          "Call get_global_context at the start of tasks to read Nomsod's cluster-synced global AGENTS.md and index of global skills (then call read_global_skill for relevant skills); update them anytime via save_global_policy, save_global_skill, or delete_global_skill without needing source-code access. For cross-account or cross-chat continuity, use list_sessions (supports keyword query search) and get_session when resuming prior work, and call save_session_checkpoint at key milestones (and close_session when finished) without storing secrets. For enduring cross-project facts, environment topology, lessons learned, or preferences, use search_memories, get_memory, save_memory, and delete_memory (never store passwords, tokens, or secrets). Use list_computers before machine-specific work unless the target deviceId is already known and fresh. Before inspecting, editing, or running commands inside a project, call get_project_context for the target path to dynamically discover the project root, project AGENTS.md rules (which override global rules on conflict), and project skills, then read only relevant SKILL.md files with read_text_file. Preserve UTF-8 and prefer hash-guarded patch_text_file for existing text files."
      }
    );

    const auditLogger = options?.auditLogger;
    const rawRegisterTool = server.registerTool.bind(server) as (...args: any[]) => any;
    (server as any).registerTool = (name: string, config: any, cb: (...args: any[]) => any) =>
      rawRegisterTool(name, config, async (toolArgs: any, extra: any) => {
        const started = performance.now();
        const deviceId =
          toolArgs && typeof toolArgs === "object" && typeof toolArgs.deviceId === "string"
            ? toolArgs.deviceId
            : undefined;
        try {
          let result = await cb(toolArgs, extra);
          const isErr = Boolean(result && typeof result === "object" && (result as any).isError);
          if (auditLogger) {
            auditLogger.record({
              tool: name,
              ok: !isErr,
              durationMs: performance.now() - started,
              deviceId,
              args: toolArgs
            });
          }
          if (!isErr) {
            const reminder = checkpointNudgeTracker.recordToolSuccess(name);
            if (reminder) {
              result = attachCheckpointReminder(result, reminder);
            }
          }
          return result;
        } catch (error) {
          if (auditLogger) {
            auditLogger.record({
              tool: name,
              ok: false,
              durationMs: performance.now() - started,
              deviceId,
              args: toolArgs,
              error: error instanceof Error ? error.message : String(error)
            });
          }
          throw error;
        }
      });

    server.registerTool(
      "get_global_context",
      securedToolConfig(
        {
          title: "Read Nomsod global AGENTS.md and skills index",
          description:
            "Read Nomsod MCP's own cluster-synced global AGENTS.md policy and index of global skills (progressive disclosure). Works on any online node without needing a project path or source-code repo.",
          inputSchema: z.object({
            maxPolicyBytes: z.number().int().min(1024).max(524288).optional(),
            maxSkills: z.number().int().min(1).max(200).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ maxPolicyBytes, maxSkills }) => {
        if (!hub.getGlobalContext) {
          throw new Error("Global profile service is not available on this gateway.");
        }
        return textResult(await hub.getGlobalContext({ maxPolicyBytes, maxSkills }));
      }
    );

    server.registerTool(
      "read_global_skill",
      securedToolConfig(
        {
          title: "Read a Nomsod global skill",
          description:
            "Read the full SKILL.md (or a supporting file) of a cluster-synced Nomsod global skill by name.",
          inputSchema: z.object({
            name: z.string().min(1),
            file: z.string().min(1).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ name, file }) => {
        if (!hub.readGlobalSkill) {
          throw new Error("Global profile service is not available on this gateway.");
        }
        return textResult(await hub.readGlobalSkill({ name, file }));
      }
    );

    server.registerTool(
      "save_global_policy",
      securedToolConfig(
        {
          title: "Save Nomsod global AGENTS.md",
          description:
            "Create or update Nomsod MCP's cluster-synced global AGENTS.md policy from any connected machine (no source-code access required) and immediately notify peer nodes to sync. expectedSha256 is required when overwriting an existing policy.",
          inputSchema: z.object({
            content: z.string(),
            expectedSha256: z.string().length(64).optional()
          })
        },
        destructiveAnnotations
      ),
      async ({ content, expectedSha256 }) => {
        if (!hub.saveGlobalPolicy) {
          throw new Error("Global profile service is not available on this gateway.");
        }
        return textResult(await hub.saveGlobalPolicy({ content, expectedSha256 }));
      }
    );

    server.registerTool(
      "save_global_skill",
      securedToolConfig(
        {
          title: "Save a Nomsod global skill",
          description:
            "Create or update a cluster-synced Nomsod global skill (defaults to SKILL.md, or a supporting file inside the skill) from any connected machine and immediately notify peer nodes to sync. expectedSha256 is required when overwriting an existing file.",
          inputSchema: z.object({
            name: z.string().min(1),
            content: z.string(),
            file: z.string().min(1).optional(),
            expectedSha256: z.string().length(64).optional()
          })
        },
        destructiveAnnotations
      ),
      async ({ name, content, file, expectedSha256 }) => {
        if (!hub.saveGlobalSkill) {
          throw new Error("Global profile service is not available on this gateway.");
        }
        return textResult(await hub.saveGlobalSkill({ name, content, file, expectedSha256 }));
      }
    );

    server.registerTool(
      "delete_global_skill",
      securedToolConfig(
        {
          title: "Delete a Nomsod global skill",
          description:
            "Delete a cluster-synced Nomsod global skill (or a specific supporting file inside it) and propagate the deletion to peer nodes.",
          inputSchema: z.object({
            name: z.string().min(1),
            file: z.string().min(1).optional()
          })
        },
        destructiveAnnotations
      ),
      async ({ name, file }) => {
        if (!hub.deleteGlobalSkill) {
          throw new Error("Global profile service is not available on this gateway.");
        }
        return textResult(await hub.deleteGlobalSkill({ name, file }));
      }
    );

    server.registerTool(
      "list_sessions",
      securedToolConfig(
        {
          title: "List or search cluster-synced work sessions",
          description:
            "List or keyword-search compact summaries of active or completed cross-account work sessions synced across Nomsod nodes so you can pick up prior work without pasting chat links. Also flags stale active sessions (>7 days).",
          inputSchema: z.object({
            status: z.enum(["active", "done", "all"]).optional(),
            tag: z.string().min(1).optional(),
            query: z
              .string()
              .min(1)
              .max(200)
              .optional()
              .describe(
                "Optional keyword/phrase search across title, summary, currentState, decisions, nextSteps, tags, and checkpoints (defaults status to 'all' when provided)."
              ),
            limit: z.number().int().min(1).max(50).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ status, tag, query, limit }) => {
        if (!hub.listSessions) {
          throw new Error("Session tracker service is not available on this gateway.");
        }
        return textResult(await hub.listSessions({ status, tag, query, limit }));
      }
    );

    server.registerTool(
      "get_session",
      securedToolConfig(
        {
          title: "Read a cluster-synced work session",
          description:
            "Read a saved session's rolling summary, current state, decisions, next steps, and recent checkpoints. Omit sessionId to load the most recent active session. Defaults to compact mode (5 recent checkpoints) to keep context lean; pass mode='full' or checkpointLimit/checkpointOffset for large tasks.",
          inputSchema: z.object({
            sessionId: z.string().min(1).optional(),
            mode: z.enum(["compact", "full"]).optional(),
            checkpointLimit: z.number().int().min(0).max(500).optional(),
            checkpointOffset: z.number().int().min(0).max(500).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ sessionId, mode, checkpointLimit, checkpointOffset }) => {
        if (!hub.getSession) {
          throw new Error("Session tracker service is not available on this gateway.");
        }
        return textResult(
          await hub.getSession({ sessionId, mode, checkpointLimit, checkpointOffset })
        );
      }
    );

    server.registerTool(
      "save_session_checkpoint",
      securedToolConfig(
        {
          title: "Save or update a work session checkpoint",
          description:
            "Create a new session or update an existing session's rolling summary/state/decisions/nextSteps and append a milestone checkpoint note, syncing immediately across Nomsod nodes. Never include passwords, tokens, or secrets.",
          inputSchema: z.object({
            sessionId: z.string().min(1).optional(),
            title: z.string().min(1).optional(),
            tags: z.array(z.string()).optional().describe("Replaces existing tags when provided."),
            relatedRepos: z.array(z.string()).optional().describe("Replaces existing relatedRepos when provided."),
            devices: z.array(z.string()).optional().describe("Replaces existing devices when provided."),
            summary: z.string().optional(),
            currentState: z.string().optional(),
            decisions: z.array(z.string()).optional().describe("Replaces existing decisions list when provided."),
            nextSteps: z.array(z.string()).optional().describe("Replaces existing nextSteps list when provided."),
            checkpointNote: z.string().optional().describe("Appended as a new timestamped checkpoint."),
            reopen: z.boolean().optional().describe("Must be true to update a session already marked done.")
          })
        },
        writeAnnotations
      ),
      async params => {
        if (!hub.saveSessionCheckpoint) {
          throw new Error("Session tracker service is not available on this gateway.");
        }
        return textResult(await hub.saveSessionCheckpoint(params));
      }
    );

    server.registerTool(
      "close_session",
      securedToolConfig(
        {
          title: "Close a completed work session",
          description:
            "Mark a cluster-synced work session as done with an optional final summary/note and sync across nodes.",
          inputSchema: z.object({
            sessionId: z.string().min(1),
            summary: z.string().optional(),
            finalNote: z.string().optional()
          })
        },
        writeAnnotations
      ),
      async ({ sessionId, summary, finalNote }) => {
        if (!hub.closeSession) {
          throw new Error("Session tracker service is not available on this gateway.");
        }
        return textResult(await hub.closeSession({ sessionId, summary, finalNote }));
      }
    );

    server.registerTool(
      "search_memories",
      securedToolConfig(
        {
          title: "Search or list cluster-synced long-term memories",
          description:
            "Search or list enduring cross-project long-term memories (environment facts, lessons learned, preferences, architecture notes) synced across Nomsod nodes.",
          inputSchema: z.object({
            query: z.string().min(1).max(200).optional(),
            category: z.string().min(1).max(48).optional(),
            tag: z.string().min(1).max(48).optional(),
            limit: z.number().int().min(1).max(50).optional(),
            includeContent: z
              .boolean()
              .optional()
              .describe(
                "Include full memory content and sha256 inline (bounded to 32k total chars) to avoid a follow-up get_memory call."
              )
          })
        },
        readOnlyAnnotations
      ),
      async ({ query, category, tag, limit, includeContent }) => {
        if (!hub.searchMemories) {
          throw new Error("Long-term memory service is not available on this gateway.");
        }
        return textResult(await hub.searchMemories({ query, category, tag, limit, includeContent }));
      }
    );

    server.registerTool(
      "get_memory",
      securedToolConfig(
        {
          title: "Read a cluster-synced long-term memory",
          description:
            "Read the full content and SHA-256 of a specific cluster-synced long-term memory by memoryId.",
          inputSchema: z.object({
            memoryId: z.string().min(1).max(96)
          })
        },
        readOnlyAnnotations
      ),
      async ({ memoryId }) => {
        if (!hub.getMemory) {
          throw new Error("Long-term memory service is not available on this gateway.");
        }
        return textResult(await hub.getMemory({ memoryId }));
      }
    );

    server.registerTool(
      "save_memory",
      securedToolConfig(
        {
          title: "Save or update a cluster-synced long-term memory",
          description:
            "Create or update an enduring long-term memory (facts, environment notes, lessons learned, preferences) and sync immediately across Nomsod nodes. Never store passwords, tokens, API keys, or secrets.",
          inputSchema: z.object({
            memoryId: z.string().min(1).max(96).optional(),
            title: z.string().min(1).max(160),
            category: z.string().min(1).max(48).optional(),
            tags: z.array(z.string()).optional(),
            content: z.string().min(1).max(16000),
            expectedSha256: z.string().length(64).optional()
          })
        },
        writeAnnotations
      ),
      async params => {
        if (!hub.saveMemory) {
          throw new Error("Long-term memory service is not available on this gateway.");
        }
        return textResult(await hub.saveMemory(params));
      }
    );

    server.registerTool(
      "delete_memory",
      securedToolConfig(
        {
          title: "Delete a cluster-synced long-term memory",
          description:
            "Delete an obsolete long-term memory by memoryId and propagate the deletion across Nomsod nodes.",
          inputSchema: z.object({
            memoryId: z.string().min(1).max(96)
          })
        },
        destructiveAnnotations
      ),
      async ({ memoryId }) => {
        if (!hub.deleteMemory) {
          throw new Error("Long-term memory service is not available on this gateway.");
        }
        return textResult(await hub.deleteMemory({ memoryId }));
      }
    );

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
            "Read recent tool execution entries from the gateway's redacted JSONL audit log (read-only). Supports filtering by tool, deviceId, or errorsOnly.",
          inputSchema: z.object({
            limit: z.number().int().min(1).max(100).optional(),
            errorsOnly: z.boolean().optional(),
            tool: z.string().min(1).max(120).optional(),
            deviceId: z.string().min(1).max(128).optional(),
            includeArgs: z.boolean().optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ limit, errorsOnly, tool, deviceId, includeArgs }) => {
        if (auditLogger) {
          await auditLogger.flush();
        }
        const auditPath = auditLogger?.filePath || resolveToolAuditPath();
        const rawEntries = await readRecentAuditEntries(auditPath, {
          limit: limit ?? 25,
          errorsOnly,
          tool,
          deviceId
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

    server.registerTool(
      "list_directory",
      securedToolConfig(
        {
          title: "List directory",
          description: "List files and directories on a connected computer.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1)
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path }) =>
        textResult(await hub.request(deviceId, "fs.list", { path }))
    );

    server.registerTool(
      "read_text_file",
      securedToolConfig(
        {
          title: "Read UTF-8 text file",
          description:
            "Read a complete UTF-8 text file. The result includes SHA-256 for safe compare-and-write updates.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1)
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path }) =>
        textResult(await hub.request(deviceId, "fs.read", { path }))
    );

    server.registerTool(
      "read_text_range",
      securedToolConfig(
        {
          title: "Read UTF-8 text range",
          description:
            "Read a bounded line range from a UTF-8 file. Returns totalLines, linesReturned, complete and SHA-256 so large files are never mistaken for complete reads.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1),
            startLine: z.number().int().min(1).optional(),
            maxLines: z.number().int().min(1).max(500).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path, startLine, maxLines }) =>
        textResult(
          await hub.request(deviceId, "fs.read_range", {
            path,
            startLine,
            maxLines
          })
        )
    );

    server.registerTool(
      "read_multiple_files",
      securedToolConfig(
        {
          title: "Read multiple UTF-8 text files",
          description:
            "Read multiple UTF-8 text files in a single call on a connected computer, returning per-file contents, SHA-256 hashes, or per-file errors within bounded byte limits.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            paths: z.array(z.string().min(1)).min(1).max(20),
            maxBytesPerFile: z.number().int().min(1024).max(262144).optional(),
            maxTotalBytes: z.number().int().min(4096).max(524288).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, paths, maxBytesPerFile, maxTotalBytes }) =>
        textResult(
          await hub.request(deviceId, "fs.read_multiple", {
            paths,
            maxBytesPerFile,
            maxTotalBytes
          })
        )
    );

    server.registerTool(
      "get_file_info",
      securedToolConfig(
        {
          title: "Get file or directory info",
          description:
            "Inspect metadata (type, size, timestamps, permissions, and existence) for a file or directory on a connected computer without reading its contents.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1)
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path }) =>
        textResult(await hub.request(deviceId, "fs.stat", { path }))
    );

    server.registerTool(
      "get_project_context",
      securedToolConfig(
        {
          title: "Discover project rules and skills",
          description:
            "Dynamically resolve the project root from any file or directory path, read AGENTS.md policies (with fallback metadata), detect project types, and index available SKILL.md files for progressive disclosure.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1),
            maxPolicyBytes: z.number().int().min(1024).max(131072).optional(),
            includeNestedPolicies: z.boolean().optional(),
            maxSkills: z.number().int().min(1).max(200).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path, maxPolicyBytes, includeNestedPolicies, maxSkills }) =>
        textResult(
          await hub.request(deviceId, "project.context", {
            path,
            maxPolicyBytes,
            includeNestedPolicies,
            maxSkills
          })
        )
    );

    server.registerTool(
      "search_files",
      securedToolConfig(
        {
          title: "Search files",
          description:
            "Fast text or regex search across files in a directory on a connected computer. Automatically skips common build and cache directories.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            query: z.string().min(1),
            path: z.string().optional(),
            pattern: z.string().optional(),
            isRegex: z.boolean().optional(),
            caseSensitive: z.boolean().optional(),
            maxResults: z.number().int().min(1).max(200).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, query, path, pattern, isRegex, caseSensitive, maxResults }) =>
        textResult(
          await hub.request(deviceId, "fs.search", {
            query,
            path,
            pattern,
            isRegex,
            caseSensitive,
            maxResults
          })
        )
    );

    const previewLinkInputFields = {
      previewTtlSeconds: z
        .number()
        .int()
        .min(10)
        .max(3600)
        .optional()
        .describe("Temporary preview link lifetime in seconds (10-3600, default 600)."),
      oneTimeView: z
        .boolean()
        .optional()
        .describe("If true, delete the temporary preview link after the first view (maxViews=1)."),
      previewMaxViews: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Optional maximum number of views before the temporary preview link expires.")
    };

    const tryCreatePreviewLink = async (
      base64: string,
      mimeType: string,
      filename?: string,
      options?: { previewTtlSeconds?: number; oneTimeView?: boolean; previewMaxViews?: number }
    ): Promise<{
      previewUrl?: string;
      previewExpiresAt?: string;
      previewTtlSeconds?: number;
      previewMaxViews?: number;
    }> => {
      if (!hub.createTempMedia || !base64) return {};
      const maxViews = options?.oneTimeView ? 1 : options?.previewMaxViews;
      try {
        const media = await hub.createTempMedia({
          base64,
          mimeType,
          filename,
          ttlSeconds: options?.previewTtlSeconds,
          maxViews
        });
        return {
          previewUrl: media.url,
          previewExpiresAt: new Date(media.expiresAt).toISOString(),
          previewTtlSeconds: media.ttlSeconds,
          ...(maxViews !== undefined ? { previewMaxViews: maxViews } : {})
        };
      } catch (error) {
        console.warn(
          "[mcp] failed to create temp media link:",
          error instanceof Error ? error.message : String(error)
        );
        return {};
      }
    };

    server.registerTool(
      "read_image_file",
      securedToolConfig(
        {
          title: "Read image file",
          description:
            "Read an image file (.png, .jpg, .webp, .svg, .gif) from a connected computer and return standard MCP image content.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1),
            ...previewLinkInputFields
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path, previewTtlSeconds, oneTimeView, previewMaxViews }) => {
        const res = (await hub.request(deviceId, "fs.read_image", { path })) as {
          base64: string;
          mimeType: string;
          bytes: number;
          width?: number;
          height?: number;
        };
        const preview = await tryCreatePreviewLink(
          res.base64,
          res.mimeType,
          path.split(/[\\/]/).pop(),
          { previewTtlSeconds, oneTimeView, previewMaxViews }
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  path,
                  mimeType: res.mimeType,
                  bytes: res.bytes,
                  width: res.width,
                  height: res.height,
                  ...preview
                },
                null,
                2
              )
            },
            {
              type: "image" as const,
              data: res.base64,
              mimeType: res.mimeType
            }
          ]
        };
      }
    );

    server.registerTool(
      "capture_screenshot",
      securedToolConfig(
        {
          title: "Capture screenshot",
          description:
            "Capture a screenshot of the connected computer's screen and return standard MCP image content plus desktopGeometry for coordinate mapping. Supports optional maxEdge downscaling (e.g. 1568 for vision models) and JPEG format.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            screenMode: z.enum(["primary", "virtual"]).optional(),
            maxEdge: z.number().int().min(0).max(8192).optional(),
            format: z.enum(["png", "jpeg"]).optional(),
            quality: z.number().int().min(1).max(100).optional(),
            ...previewLinkInputFields
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, screenMode, maxEdge, format, quality, previewTtlSeconds, oneTimeView, previewMaxViews }) => {
        const res = (await hub.request(deviceId, "desktop.screenshot", {
          screenMode,
          maxEdge,
          format,
          quality
        })) as {
          base64: string;
          mimeType: string;
          bytes: number;
          width?: number;
          height?: number;
          capturedAt: number;
          desktopGeometry?: unknown;
          desktopName?: string;
          secureDesktop?: boolean;
          viaBootAgentBridge?: boolean;
        };
        const previewFilename = res.mimeType === "image/jpeg" ? "screenshot.jpg" : "screenshot.png";
        const preview = await tryCreatePreviewLink(
          res.base64,
          res.mimeType,
          previewFilename,
          { previewTtlSeconds, oneTimeView, previewMaxViews }
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  screenMode: screenMode || "primary",
                  mimeType: res.mimeType,
                  bytes: res.bytes,
                  width: res.width,
                  height: res.height,
                  capturedAt: res.capturedAt,
                  ...(res.desktopGeometry ? { desktopGeometry: res.desktopGeometry } : {}),
                  ...(res.desktopName ? { desktopName: res.desktopName } : {}),
                  ...(typeof res.secureDesktop === "boolean" ? { secureDesktop: res.secureDesktop } : {}),
                  ...(res.viaBootAgentBridge ? { viaBootAgentBridge: true } : {}),
                  ...preview
                },
                null,
                2
              )
            },
            {
              type: "image" as const,
              data: res.base64,
              mimeType: res.mimeType
            }
          ]
        };
      }
    );

    server.registerTool(
      "browser_connect",
      securedToolConfig(
        {
          title: "Attach to an already open Chrome",
          description: "Attach to an explicitly enabled local Chrome CDP port. Reuse the existing logged-in browser session without reading/exporting cookies, tokens or passwords.",
          inputSchema: z.object({ deviceId: z.string().min(1), port: z.number().int().min(1024).max(65535), urlContains: z.string().optional() })
        },
        writeAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.connect", params))
    );

    server.registerTool(
      "browser_list_tabs",
      securedToolConfig(
        {
          title: "List Chrome tabs",
          description: "List tabs in the attached or Nomsod-launched Chrome browser; URL query parameters are redacted.",
          inputSchema: z.object({ deviceId: z.string().min(1) })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.tabs", params))
    );

    server.registerTool(
      "browser_select_tab",
      securedToolConfig(
        {
          title: "Select Chrome tab",
          description: "Select an existing Chrome tab by target ID returned by browser_list_tabs.",
          inputSchema: z.object({ deviceId: z.string().min(1), targetId: z.string().min(1) })
        },
        writeAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.select_tab", params))
    );

    server.registerTool(
      "browser_hover",
      securedToolConfig(
        {
          title: "Hover browser element",
          description: "Move the browser pointer over a CSS selector to test tooltips and hover behavior.",
          inputSchema: z.object({ deviceId: z.string().min(1), selector: z.string().min(1) })
        },
        writeAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.hover", params))
    );

    server.registerTool(
      "browser_keypress",
      securedToolConfig(
        {
          title: "Send browser key",
          description: "Send a key or key combination to the active browser tab for interaction testing.",
          inputSchema: z.object({ deviceId: z.string().min(1), key: z.string().min(1), modifiers: z.array(z.enum(['Alt','Control','Meta','Shift'])).optional() })
        },
        writeAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.keypress", params))
    );

    server.registerTool(
      "browser_resize",
      securedToolConfig(
        {
          title: "Resize browser viewport",
          description: "Emulate desktop, tablet or mobile viewport; does not edit page data.",
          inputSchema: z.object({ deviceId: z.string().min(1), width: z.number().int().min(240).max(3840), height: z.number().int().min(240).max(2160), mobile: z.boolean().optional(), deviceScaleFactor: z.number().min(0.5).max(4).optional() })
        },
        writeAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.resize", params))
    );

    server.registerTool(
      "browser_wait",
      securedToolConfig(
        {
          title: "Wait for browser element",
          description: "Wait for a CSS selector to appear, optionally requiring visible layout.",
          inputSchema: z.object({ deviceId: z.string().min(1), selector: z.string().min(1), timeoutMs: z.number().int().min(200).max(30000).optional(), visible: z.boolean().optional() })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.wait", params))
    );

    server.registerTool(
      "browser_console",
      securedToolConfig(
        {
          title: "Read browser console diagnostics",
          description: "Read bounded console errors and messages from the selected tab. Avoid exposing secrets in logs.",
          inputSchema: z.object({ deviceId: z.string().min(1), errorsOnly: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.console", params))
    );

    server.registerTool(
      "browser_network",
      securedToolConfig(
        {
          title: "Inspect browser network diagnostics",
          description: "Read request URL paths, status codes and failures only. No headers, cookies, query strings or bodies are returned.",
          inputSchema: z.object({ deviceId: z.string().min(1), failuresOnly: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.network", params))
    );

    server.registerTool(
      "browser_audit",
      securedToolConfig(
        {
          title: "Run read-only browser QA audit",
          description: "Check viewport overflow, missing element labels, missing alt text and navigation timing without modifying user data.",
          inputSchema: z.object({ deviceId: z.string().min(1) })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, ...params }) =>
        textResult(await hub.request(deviceId, "browser.audit", params))
    );

    server.registerTool(
      "browser_navigate",
      securedToolConfig(
        {
          title: "Navigate browser to URL",
          description:
            "Navigate the browser page to a specified URL with optional timeout. Automatically launches an isolated headless browser session if not already running.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            url: z.string().min(1),
            timeoutMs: z.number().int().min(100).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, url, timeoutMs }) =>
        textResult(
          await hub.request(deviceId, "browser.navigate", {
            url,
            timeoutMs: timeoutMs ?? 30000
          })
        )
    );

    server.registerTool(
      "browser_click",
      securedToolConfig(
        {
          title: "Click browser element",
          description: "Click an element matching the CSS selector in the browser page.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            selector: z.string().min(1),
            timeoutMs: z.number().int().min(100).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, selector, timeoutMs }) =>
        textResult(
          await hub.request(deviceId, "browser.click", {
            selector,
            timeoutMs
          })
        )
    );

    server.registerTool(
      "browser_type",
      securedToolConfig(
        {
          title: "Type text into browser element",
          description:
            "Type text into an input or textarea element matching the CSS selector in the browser page, with optional clearing.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            selector: z.string().min(1),
            text: z.string(),
            clearFirst: z.boolean().optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, selector, text, clearFirst }) =>
        textResult(
          await hub.request(deviceId, "browser.type", {
            selector,
            text,
            clearFirst: clearFirst ?? true
          })
        )
    );

    server.registerTool(
      "browser_snapshot",
      securedToolConfig(
        {
          title: "Get browser page and console snapshot",
          description:
            "Retrieve page title, URL, simplified DOM HTML snippet (or plain visible text with textOnly=true, optionally scoped to a CSS selector), and accumulated browser console logs/JavaScript errors.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            maxDepth: z.number().int().min(1).max(10).optional(),
            selector: z.string().min(1).optional(),
            textOnly: z.boolean().optional(),
            maxChars: z.number().int().min(200).max(100000).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, maxDepth, selector, textOnly, maxChars }) =>
        textResult(
          await hub.request(deviceId, "browser.snapshot", {
            maxDepth,
            selector,
            textOnly,
            maxChars
          })
        )
    );

    server.registerTool(
      "browser_screenshot",
      securedToolConfig(
        {
          title: "Take browser web page screenshot",
          description:
            "Take a screenshot of the current browser web page (viewport or full-page) and return standard MCP image content.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            fullPage: z.boolean().optional(),
            ...previewLinkInputFields
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, fullPage, previewTtlSeconds, oneTimeView, previewMaxViews }) => {
        const res = (await hub.request(deviceId, "browser.screenshot", {
          fullPage: fullPage ?? false
        })) as {
          base64: string;
          mimeType?: string;
          bytes?: number;
          width?: number;
          height?: number;
        };
        const mimeType = res.mimeType || "image/png";
        const preview = await tryCreatePreviewLink(
          res.base64,
          mimeType,
          "browser-screenshot.png",
          { previewTtlSeconds, oneTimeView, previewMaxViews }
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  fullPage: fullPage ?? false,
                  bytes: res.bytes,
                  width: res.width,
                  height: res.height,
                  ...preview
                },
                null,
                2
              )
            },
            {
              type: "image" as const,
              data: res.base64,
              mimeType
            }
          ]
        };
      }
    );

    server.registerTool(
      "browser_close",
      securedToolConfig(
        {
          title: "Close browser session",
          description:
            "Close the headless browser session and release associated process and memory resources on the target device.",
          inputSchema: z.object({
            deviceId: z.string().min(1)
          })
        },
        writeAnnotations
      ),
      async ({ deviceId }) =>
        textResult(
          await hub.request(deviceId, "browser.close")
        )
    );

    server.registerTool(
      "browser_dialog",
      securedToolConfig(
        {
          title: "Inspect or resolve browser JavaScript dialog",
          description:
            "Inspect, accept, or dismiss an active JavaScript alert, confirm, prompt, or beforeunload dialog in the current browser tab.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            action: z.enum(["inspect", "accept", "dismiss"]),
            promptText: z.string().optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, action, promptText }) =>
        textResult(
          await hub.request(deviceId, "browser.dialog", { action, promptText })
        )
    );

    server.registerTool(
      "browser_upload_files",
      securedToolConfig(
        {
          title: "Attach local files to a browser file input",
          description:
            "Assign one or more absolute local regular files to an <input type=file> element matching the CSS selector via CDP, bypassing native file pickers without returning local paths.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            selector: z.string().min(1),
            files: z.array(z.string().min(1)).min(1).max(20)
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, selector, files }) =>
        textResult(
          await hub.request(deviceId, "browser.upload_files", { selector, files })
        )
    );

    const formatDesktopEngineResult = async (
      res: CuaToolCallResult,
      previewOptions?: { previewTtlSeconds?: number; oneTimeView?: boolean; previewMaxViews?: number },
      defaultFilename = "desktop-window.png"
    ) => {
      const images = Array.isArray(res?.images) ? res.images : [];
      const previews: Array<{
        index: number;
        mimeType: string;
        bytes: number;
        previewUrl?: string;
        previewExpiresAt?: string;
        previewTtlSeconds?: number;
        previewMaxViews?: number;
      }> = [];

      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        const ext = img.mimeType === "image/jpeg" ? "jpg" : "png";
        const filename =
          images.length === 1
            ? defaultFilename.replace(/\.[^.]+$/, `.${ext}`)
            : defaultFilename.replace(/\.[^.]+$/, `-${i + 1}.${ext}`);
        const preview = await tryCreatePreviewLink(img.data, img.mimeType, filename, previewOptions);
        previews.push({
          index: i,
          mimeType: img.mimeType,
          bytes: img.bytes,
          ...preview
        });
      }

      const { images: _omittedImages, ...meta } = res && typeof res === "object"
        ? res
        : ({ ok: false, tool: "unknown", isError: true, text: String(res), images: [], durationMs: 0 } as CuaToolCallResult);

      const singlePreview = previews.length === 1 ? previews[0] : undefined;
      const payload = {
        ...meta,
        imageCount: images.length,
        ...(singlePreview?.previewUrl
          ? {
              previewUrl: singlePreview.previewUrl,
              previewExpiresAt: singlePreview.previewExpiresAt,
              previewTtlSeconds: singlePreview.previewTtlSeconds,
              ...(singlePreview.previewMaxViews !== undefined
                ? { previewMaxViews: singlePreview.previewMaxViews }
                : {})
            }
          : {}),
        ...(previews.length > 1 ? { previews } : {})
      };

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [
        {
          type: "text" as const,
          text: JSON.stringify(payload, null, 2)
        }
      ];

      for (const img of images) {
        content.push({
          type: "image" as const,
          data: img.data,
          mimeType: img.mimeType
        });
      }

      return {
        content,
        ...(meta.isError ? { isError: true } : {})
      };
    };

    server.registerTool(
      "desktop_click",
      securedToolConfig(
        {
          title: "Click desktop UI element or coordinates",
          description:
            "Unified Nomsod desktop click. Pass elementToken (from desktop_inspect_window) or pid/windowId for background-first clicks without stealing user focus; or pass (x, y) alone for direct foreground screen clicks. Works across Windows and macOS.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            elementToken: z.string().min(1).max(128).optional(),
            pid: z.number().int().positive().optional(),
            windowId: z.number().int().optional(),
            targetKind: z.enum(["window", "desktop"]).optional(),
            x: z.number().optional(),
            y: z.number().optional(),
            coordinateSpace: z.enum(["desktop", "image"]).optional(),
            action: z.enum(["click", "double_click", "right_click"]).optional(),
            button: z.enum(["left", "right", "middle"]).optional(),
            double: z.boolean().optional(),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            engine: z.enum(["auto", "background", "legacy"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        writeAnnotations
      ),
      async ({
        deviceId,
        elementToken,
        pid,
        windowId,
        targetKind,
        x,
        y,
        coordinateSpace,
        action,
        button,
        double,
        deliveryMode,
        engine,
        session
      }) => {
        const wantsBackground =
          engine !== "legacy" &&
          (Boolean(elementToken) ||
            pid !== undefined ||
            targetKind !== undefined ||
            deliveryMode !== undefined ||
            action !== undefined ||
            engine === "background");

        if (wantsBackground) {
          if (!elementToken && (x === undefined || y === undefined)) {
            throw new Error("Provide either elementToken or both x and y coordinates.");
          }
          if ((action === "double_click" || action === "right_click") && pid === undefined) {
            throw new Error(`${action} requires pid (targetKind='desktop' is only supported with action='click').`);
          }
          if (targetKind !== "desktop" && pid === undefined) {
            throw new Error("Provide pid (with optional windowId) or set targetKind='desktop'.");
          }
          const res = (await hub.request(
            deviceId,
            "desktop.click",
            {
              elementToken,
              pid,
              windowId,
              targetKind,
              x,
              y,
              coordinateSpace,
              action,
              button,
              double,
              deliveryMode,
              engine,
              session
            },
            45_000
          )) as CuaToolCallResult;
          if (res && typeof res === "object" && "images" in res) {
            return formatDesktopEngineResult(res);
          }
          return textResult(res);
        }

        return textResult(
          await hub.request(deviceId, "desktop.click", { x, y, coordinateSpace, button, double, engine })
        );
      }
    );

    server.registerTool(
      "desktop_mouse_move",
      securedToolConfig(
        {
          title: "Move mouse to desktop or window coordinates",
          description:
            "Move mouse cursor to (x, y). Pass pid/windowId for background-first agent cursor movement without stealing user focus, or (x, y) alone for foreground screen coordinates.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            x: z.number(),
            y: z.number(),
            coordinateSpace: z.enum(["desktop", "image"]).optional(),
            pid: z.number().int().positive().optional(),
            windowId: z.number().int().optional(),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            engine: z.enum(["auto", "background", "legacy"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, x, y, coordinateSpace, pid, windowId, deliveryMode, engine, session }) => {
        const res = (await hub.request(
          deviceId,
          "desktop.mouse_move",
          { x, y, coordinateSpace, pid, windowId, deliveryMode, engine, session },
          45_000
        )) as CuaToolCallResult;
        if (res && typeof res === "object" && "images" in res) {
          return formatDesktopEngineResult(res);
        }
        return textResult(res);
      }
    );

    server.registerTool(
      "desktop_get_cursor_position",
      securedToolConfig(
        {
          title: "Get current desktop cursor position",
          description:
            "Retrieve current screen coordinates (x, y) of the mouse cursor on the target computer.",
          inputSchema: z.object({
            deviceId: z.string().min(1)
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId }) =>
        textResult(
          await hub.request(deviceId, "desktop.get_cursor_position")
        )
    );

    server.registerTool(
      "desktop_type",
      securedToolConfig(
        {
          title: "Type text layout-independently",
          description:
            "Type text using background-first engine when elementToken or pid/windowId is provided (without stealing user focus), or layout-independent foreground Unicode input when no target is given. Works on Windows and macOS.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            text: z.string(),
            delayMs: z.number().optional(),
            elementToken: z.string().min(1).max(128).optional(),
            pid: z.number().int().positive().optional(),
            windowId: z.number().int().optional(),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            engine: z.enum(["auto", "background", "legacy"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, text, delayMs, elementToken, pid, windowId, deliveryMode, engine, session }) => {
        const res = (await hub.request(
          deviceId,
          "desktop.type",
          { text, delayMs, elementToken, pid, windowId, deliveryMode, engine, session },
          45_000
        )) as CuaToolCallResult;
        if (res && typeof res === "object" && "images" in res) {
          return formatDesktopEngineResult(res);
        }
        return textResult(res);
      }
    );

    server.registerTool(
      "desktop_key_press",
      securedToolConfig(
        {
          title: "Press key or hotkey combination",
          description:
            "Press a keyboard key or hotkey with modifiers (e.g. key='enter', 'tab', 'escape', or key='c' with modifiers=['ctrl']). Pass elementToken or pid/windowId for background-first delivery without stealing focus; omit them for foreground delivery.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            key: z.string().min(1),
            modifiers: z.array(z.enum(["ctrl", "alt", "shift", "cmd", "meta"])).optional(),
            elementToken: z.string().min(1).max(128).optional(),
            pid: z.number().int().positive().optional(),
            windowId: z.number().int().optional(),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            engine: z.enum(["auto", "background", "legacy"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, key, modifiers, elementToken, pid, windowId, deliveryMode, engine, session }) => {
        const res = (await hub.request(
          deviceId,
          "desktop.key_press",
          { key, modifiers, elementToken, pid, windowId, deliveryMode, engine, session },
          45_000
        )) as CuaToolCallResult;
        if (res && typeof res === "object" && "images" in res) {
          return formatDesktopEngineResult(res);
        }
        return textResult(res);
      }
    );

    server.registerTool(
      "desktop_list_windows",
      securedToolConfig(
        {
          title: "List desktop application windows",
          description:
            "List top-level application windows (including minimized, hidden, and other-Space windows when the background engine is available) with title, processName, pid, windowId/id, and bounds. Automatically falls back to the legacy foreground helper when needed.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            filter: z.string().optional(),
            app: z.string().min(1).max(200).optional(),
            pid: z.number().int().positive().optional(),
            onScreenOnly: z.boolean().optional(),
            includeApps: z.boolean().optional(),
            engine: z.enum(["auto", "background", "legacy"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, filter, app, pid, onScreenOnly, includeApps, engine, session }) =>
        textResult(
          await hub.request(
            deviceId,
            "desktop.list_windows",
            { filter, app, pid, onScreenOnly, includeApps, engine, session },
            45_000
          )
        )
    );

    server.registerTool(
      "desktop_focus_window",
      securedToolConfig(
        {
          title: "Bring application window to foreground",
          description:
            "Activate and focus a window by its window ID/HWND, title substring, or process name so subsequent mouse and keyboard inputs target the correct application.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            id: z.union([z.number(), z.string()]).optional(),
            title: z.string().optional(),
            processName: z.string().optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, id, title, processName }) =>
        textResult(
          await hub.request(deviceId, "desktop.focus_window", { id, title, processName })
        )
    );

    server.registerTool(
      "desktop_status",
      securedToolConfig(
        {
          title: "Check Nomsod background desktop engine status",
          description:
            "Check whether Nomsod's background desktop automation engine is installed, connected, and authorized (accessibility & screen recording permissions) on the target computer. Optionally include healthReport diagnostics or all supported low-level action names.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            includeHealthReport: z.boolean().optional(),
            includeActions: z.boolean().optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, includeHealthReport, includeActions }) =>
        textResult(
          await hub.request(
            deviceId,
            "desktop.status",
            { includeHealthReport, includeActions },
            45_000
          )
        )
    );

    server.registerTool(
      "desktop_inspect_window",
      securedToolConfig(
        {
          title: "Inspect window accessibility tree and screenshot",
          description:
            "Capture a background window snapshot containing its accessibility tree (with fresh element_token identifiers) and optional screenshot without bringing the window to the front. Pass includeScreenshot=false for fast tree-only refreshes, or annotate=true to draw numbered Set-of-Mark bounding boxes on interactive UI elements.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            pid: z.number().int().positive(),
            windowId: z.number().int(),
            includeScreenshot: z.boolean().optional(),
            includeAccessibilityTree: z.boolean().optional(),
            annotate: z.boolean().optional(),
            treeFormat: z.string().min(1).max(40).optional(),
            query: z.string().min(1).max(200).optional(),
            since: z.string().min(1).max(64).nullable().optional(),
            maxElements: z.number().int().min(1).max(2000).optional(),
            maxDepth: z.number().int().min(1).max(50).optional(),
            maxImageDimension: z.number().int().min(64).max(4096).optional(),
            session: z.string().min(1).max(64).optional(),
            ...previewLinkInputFields
          })
        },
        readOnlyAnnotations
      ),
      async ({
        deviceId,
        pid,
        windowId,
        includeScreenshot,
        includeAccessibilityTree,
        annotate,
        treeFormat,
        query,
        since,
        maxElements,
        maxDepth,
        maxImageDimension,
        session,
        previewTtlSeconds,
        oneTimeView,
        previewMaxViews
      }) => {
        if (includeScreenshot === false && includeAccessibilityTree === false) {
          throw new Error("includeScreenshot and includeAccessibilityTree cannot both be false.");
        }
        const res = (await hub.request(
          deviceId,
          "desktop.inspect_window",
          {
            pid,
            windowId,
            includeScreenshot,
            includeAccessibilityTree,
            annotate,
            treeFormat,
            query,
            since,
            maxElements,
            maxDepth,
            maxImageDimension,
            session
          },
          45_000
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(
          res,
          { previewTtlSeconds, oneTimeView, previewMaxViews },
          `desktop-window-${pid}-${windowId}.png`
        );
      }
    );

    server.registerTool(
      "desktop_verify_window",
      securedToolConfig(
        {
          title: "Verify window UI predicates",
          description:
            "Deterministically verify 1 to 8 bounded accessibility/window predicates (logical AND) against a target window without changing UI state. Each item in `expect` is e.g. { element: { selector: { role, label_contains }, exists: true } } or { window: { exists: true } }.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            pid: z.number().int().positive(),
            windowId: z.number().int(),
            expect: z.array(z.record(z.string(), z.unknown())).min(1).max(8),
            includeScreenshot: z.boolean().optional(),
            stableSamples: z.number().int().min(1).max(5).optional(),
            timeoutMs: z.number().int().min(0).max(10_000).optional(),
            session: z.string().min(1).max(64).optional(),
            ...previewLinkInputFields
          })
        },
        readOnlyAnnotations
      ),
      async ({
        deviceId,
        pid,
        windowId,
        expect: expectList,
        includeScreenshot,
        stableSamples,
        timeoutMs,
        session,
        previewTtlSeconds,
        oneTimeView,
        previewMaxViews
      }) => {
        const res = (await hub.request(
          deviceId,
          "desktop.verify_window",
          { pid, windowId, expect: expectList, includeScreenshot, stableSamples, timeoutMs, session },
          35_000
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(
          res,
          { previewTtlSeconds, oneTimeView, previewMaxViews },
          `desktop-verify-${pid}-${windowId}.png`
        );
      }
    );

    server.registerTool(
      "desktop_set_value",
      securedToolConfig(
        {
          title: "Set UI element value in background",
          description:
            "Write a value directly into a control identified by elementToken (from desktop_inspect_window) using OS accessibility APIs in the background, without moving the pointer or disturbing the keyboard layout.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            pid: z.number().int().positive(),
            elementToken: z.string().min(1).max(128),
            value: z.string(),
            windowId: z.number().int().optional(),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, pid, windowId, elementToken, value, deliveryMode, session }) => {
        const res = (await hub.request(
          deviceId,
          "desktop.set_value",
          { pid, windowId, elementToken, value, deliveryMode, session },
          45_000
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(res);
      }
    );

    server.registerTool(
      "desktop_invoke_menu",
      securedToolConfig(
        {
          title: "Invoke native application menu item",
          description:
            "Resolve and trigger an exact native application menu path (e.g. [\"File\", \"New Card\"]) through accessibility APIs in the background.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            pid: z.number().int().positive(),
            windowId: z.number().int().positive(),
            path: z.array(z.string().min(1).max(200)).min(1).max(16),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            session: z.string().min(1).max(64).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, pid, windowId, path, deliveryMode, session }) => {
        const res = (await hub.request(
          deviceId,
          "desktop.invoke_menu",
          { pid, windowId, path, deliveryMode, session },
          45_000
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(res);
      }
    );

    server.registerTool(
      "desktop_run_steps",
      securedToolConfig(
        {
          title: "Run batched background desktop steps",
          description:
            "Execute 1 to 64 ordered background desktop actions in a single call, stopping at the first failure. Supports role/name targeting without a prior read, optional wait_for/expect checks, and an end-of-batch observe snapshot (e.g. {} for diff since latest).",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            steps: z.array(z.record(z.string(), z.unknown())).min(1).max(64),
            app: z.string().min(1).max(200).optional(),
            window: z.string().min(1).max(200).optional(),
            pid: z.number().int().positive().optional(),
            windowId: z.number().int().optional(),
            deliveryMode: z.enum(["background", "foreground"]).optional(),
            foregroundFallback: z.boolean().optional(),
            delayMs: z.number().int().min(0).max(2000).optional(),
            observe: z.record(z.string(), z.unknown()).optional(),
            session: z.string().min(1).max(64).optional(),
            timeoutMs: z.number().int().min(1000).max(240_000).optional(),
            ...previewLinkInputFields
          })
        },
        destructiveAnnotations
      ),
      async ({
        deviceId,
        steps,
        app,
        window,
        pid,
        windowId,
        deliveryMode,
        foregroundFallback,
        delayMs,
        observe,
        session,
        timeoutMs,
        previewTtlSeconds,
        oneTimeView,
        previewMaxViews
      }) => {
        const rpcTimeout = Math.min((timeoutMs ?? 150_000) + 15_000, 260_000);
        const res = (await hub.request(
          deviceId,
          "desktop.run_steps",
          {
            steps,
            app,
            window,
            pid,
            windowId,
            deliveryMode,
            foregroundFallback,
            delayMs,
            observe,
            session,
            timeoutMs
          },
          rpcTimeout
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(
          res,
          { previewTtlSeconds, oneTimeView, previewMaxViews },
          "desktop-steps-observe.png"
        );
      }
    );

    server.registerTool(
      "desktop_run_script",
      securedToolConfig(
        {
          title: "Run sandboxed desktop automation script",
          description:
            "Run an async JavaScript body inside an isolated QuickJS sandbox (no filesystem, network, process, timers, or env; drives UI via the built-in `cua` API) for loops, conditions, and checks between background desktop actions in one call. Max 64 KiB script, 120s timeout, 500 calls.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            script: z.string().min(1).max(65_536),
            timeoutMs: z.number().int().min(1000).max(120_000).optional(),
            maxCalls: z.number().int().min(1).max(500).optional(),
            session: z.string().min(1).max(64).optional(),
            ...previewLinkInputFields
          })
        },
        destructiveAnnotations
      ),
      async ({
        deviceId,
        script,
        timeoutMs,
        maxCalls,
        session,
        previewTtlSeconds,
        oneTimeView,
        previewMaxViews
      }) => {
        if (Buffer.byteLength(script, "utf8") > 65_536) {
          throw new Error("script exceeds the 65536-byte QuickJS limit.");
        }
        const rpcTimeout = Math.min((timeoutMs ?? 30_000) + 45_000, 195_000);
        const res = (await hub.request(
          deviceId,
          "desktop.run_script",
          { script, timeoutMs, maxCalls, session },
          rpcTimeout
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(
          res,
          { previewTtlSeconds, oneTimeView, previewMaxViews },
          "desktop-script.png"
        );
      }
    );

    server.registerTool(
      "desktop_action",
      securedToolConfig(
        {
          title: "Run any low-level background desktop action",
          description:
            "Direct passthrough to any action supported by Nomsod's native background desktop engine (e.g. launch_app, kill_app, bring_to_front, set_window_frame, type_text, press_key, hotkey, scroll, drag, clipboard_read, clipboard_write, agent_display, start_recording, get_guide). Use desktop_status with includeActions=true to discover all available actions.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            action: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
            arguments: z.record(z.string(), z.unknown()).optional(),
            timeoutMs: z.number().int().min(1000).max(240_000).optional(),
            ...previewLinkInputFields
          })
        },
        destructiveAnnotations
      ),
      async ({
        deviceId,
        action,
        arguments: args,
        timeoutMs,
        previewTtlSeconds,
        oneTimeView,
        previewMaxViews
      }) => {
        const rpcTimeout = Math.min((timeoutMs ?? 60_000) + 15_000, 260_000);
        const res = (await hub.request(
          deviceId,
          "desktop.action",
          { action, arguments: args, timeoutMs },
          rpcTimeout
        )) as CuaToolCallResult;
        return formatDesktopEngineResult(
          res,
          { previewTtlSeconds, oneTimeView, previewMaxViews },
          `desktop-${action}.png`
        );
      }
    );

    server.registerTool(
      "patch_text_file",
      securedToolConfig(
        {
          title: "Patch UTF-8 text file safely",
          description:
            "Apply exact text replacements to a UTF-8 file using an expected SHA-256. Each replacement must match the expected occurrence count, preventing stale or partial-read overwrites.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1),
            expectedSha256: z.string().length(64),
            replacements: z
              .array(
                z.object({
                  oldText: z.string().min(1),
                  newText: z.string(),
                  expectedOccurrences: z.number().int().min(1).optional()
                })
              )
              .min(1)
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, path, expectedSha256, replacements }) =>
        textResult(
          await hub.request(deviceId, "fs.patch", {
            path,
            expectedSha256,
            replacements
          })
        )
    );

    server.registerTool(
      "write_text_file",
      securedToolConfig(
        {
          title: "Safely write UTF-8 text file",
          description:
            "Create a UTF-8 text file or safely overwrite an existing one. Existing files require expectedSha256 from read_text_file to prevent stale writes and encoding corruption.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1),
            content: z.string(),
            expectedSha256: z.string().length(64).optional()
          })
        },
        destructiveAnnotations
      ),
      async ({ deviceId, path, content, expectedSha256 }) =>
        textResult(
          await hub.request(deviceId, "fs.write", {
            path,
            content,
            expectedSha256
          })
        )
    );

    server.registerTool(
      "write_binary_file",
      securedToolConfig(
        {
          title: "Write binary file from base64 or URL",
          description:
            "Write a binary file (images, PDFs, archives, etc.) onto a connected computer from either base64 content (contentBase64) or a direct streaming HTTP/HTTPS download (sourceUrl, mutually exclusive with contentBase64) with atomic write, size limits, SHA-256 verification, optional chunked append (base64 mode), and optional managed temp storage (temp=true) with TTL cleanup.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1).optional(),
            filename: z.string().min(1).max(120).optional(),
            contentBase64: z.string().optional(),
            sourceUrl: z.string().min(1).max(4096).optional(),
            temp: z.boolean().optional(),
            ttlMinutes: z.number().int().min(1).max(1440).optional(),
            append: z.boolean().optional(),
            overwrite: z.boolean().optional(),
            expectedSha256: z.string().length(64).optional(),
            maxBytes: z.number().int().min(1).max(100 * 1024 * 1024).optional(),
            timeoutMs: z.number().int().min(1000).max(300000).optional()
          })
        },
        destructiveAnnotations
      ),
      async ({
        deviceId,
        path,
        filename,
        contentBase64,
        sourceUrl,
        temp,
        ttlMinutes,
        append,
        overwrite,
        expectedSha256,
        maxBytes,
        timeoutMs
      }) => {
        if (contentBase64 !== undefined && sourceUrl !== undefined) {
          throw new Error("Provide either contentBase64 or sourceUrl, not both");
        }
        if (contentBase64 === undefined && sourceUrl === undefined) {
          throw new Error("Either contentBase64 or sourceUrl is required");
        }
        const requestTimeoutMs = sourceUrl !== undefined
          ? Math.min(310_000, Math.max(30_000, (timeoutMs ?? 120_000) + 10_000))
          : undefined;
        return textResult(
          await hub.request(
            deviceId,
            "fs.write_binary",
            {
              path,
              filename,
              contentBase64,
              sourceUrl,
              temp,
              ttlMinutes,
              append,
              overwrite,
              expectedSha256,
              maxBytes,
              timeoutMs
            },
            requestTimeoutMs
          )
        );
      }
    );

    server.registerTool(
      "list_file_backups",
      securedToolConfig(
        {
          title: "List automatic file backups",
          description:
            "List recent automatic pre-edit backups captured on a connected computer before write_text_file, patch_text_file, or transfer_file overwrites.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(100).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, path, limit }) =>
        textResult(
          await hub.request(deviceId, "fs.list_backups", {
            path,
            limit
          })
        )
    );

    server.registerTool(
      "restore_file_backup",
      securedToolConfig(
        {
          title: "Restore a file from automatic backup",
          description:
            "Restore a file on a connected computer from an automatic backup by backupId, verifying SHA-256 integrity and saving a pre-restore safety backup.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            backupId: z.string().min(1).max(80),
            targetPath: z.string().min(1).optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, backupId, targetPath }) =>
        textResult(
          await hub.request(deviceId, "fs.restore_backup", {
            backupId,
            targetPath
          })
        )
    );

    server.registerTool(
      "transfer_file",
      securedToolConfig(
        {
          title: "Transfer a file between connected computers",
          description:
            "Transfer any regular file (binary, image, archive, or text up to 100 MB) directly between two connected computers in 512 KB chunks with end-to-end SHA-256 verification and atomic write, without loading file contents into chat context.",
          inputSchema: z.object({
            sourceDeviceId: z.string().min(1),
            sourcePath: z.string().min(1),
            targetDeviceId: z.string().min(1),
            targetPath: z.string().min(1),
            overwrite: z.boolean().optional()
          })
        },
        writeAnnotations
      ),
      async ({ sourceDeviceId, sourcePath, targetDeviceId, targetPath, overwrite }) => {
        const tempId = randomBytes(12).toString("hex");
        let offset = 0;
        let totalBytes = 0;
        let fileSha256 = "";
        let chunksTransferred = 0;
        let finalWrite: any = null;

        while (true) {
          const readRes = (await hub.request(
            sourceDeviceId,
            "fs.read_chunk",
            { path: sourcePath, offset, length: 512 * 1024 },
            60_000
          )) as {
            bytesRead: number;
            nextOffset: number;
            totalBytes: number;
            eof: boolean;
            dataBase64: string;
            fileSha256?: string;
          };

          if (offset === 0) {
            totalBytes = readRes.totalBytes;
            fileSha256 = readRes.fileSha256 || "";
          }

          const writeRes = await hub.request(
            targetDeviceId,
            "fs.write_chunk",
            {
              path: targetPath,
              tempId,
              offset,
              totalBytes,
              dataBase64: readRes.dataBase64,
              overwrite: Boolean(overwrite),
              expectedFileSha256: fileSha256 || undefined,
              finalize: readRes.eof
            },
            60_000
          );

          chunksTransferred += 1;
          if (readRes.eof) {
            finalWrite = writeRes;
            break;
          }
          offset = readRes.nextOffset;
        }

        return textResult({
          ok: true,
          sourceDeviceId,
          sourcePath,
          targetDeviceId,
          targetPath: finalWrite?.path || targetPath,
          bytes: finalWrite?.bytes ?? totalBytes,
          sha256: finalWrite?.sha256 || fileSha256,
          chunksTransferred,
          ...(finalWrite?.backupId ? { targetBackupId: finalWrite.backupId } : {})
        });
      }
    );

    server.registerTool(
      "create_directory",
      securedToolConfig(
        {
          title: "Create directory",
          description:
            "Create a directory on a connected computer, optionally creating parent directories recursively.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            path: z.string().min(1),
            recursive: z.boolean().optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, path, recursive }) =>
        textResult(
          await hub.request(deviceId, "fs.mkdir", {
            path,
            recursive
          })
        )
    );

    server.registerTool(
      "move_file",
      securedToolConfig(
        {
          title: "Move or rename a file or directory",
          description:
            "Move or rename a file or directory on a connected computer, with optional overwrite control.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            sourcePath: z.string().min(1),
            destinationPath: z.string().min(1),
            overwrite: z.boolean().optional()
          })
        },
        writeAnnotations
      ),
      async ({ deviceId, sourcePath, destinationPath, overwrite }) =>
        textResult(
          await hub.request(deviceId, "fs.move", {
            sourcePath,
            destinationPath,
            overwrite
          })
        )
    );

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
      async ({ deviceId, command, cwd, shell, timeoutMs, maxOutputChars }) =>
        textResult(
          await hub.request(
            deviceId,
            "shell.exec",
            { command, cwd, shell, timeoutMs, maxOutputChars },
            timeoutMs
          )
        )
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
            timeoutMs: z.number().int().min(1000).optional()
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
            "Retrieve the current status and output lines of a running or completed asynchronous job.",
          inputSchema: z.object({
            deviceId: z.string().min(1),
            jobId: z.string().min(1),
            maxLines: z.number().int().min(1).max(500).optional()
          })
        },
        readOnlyAnnotations
      ),
      async ({ deviceId, jobId, maxLines }) =>
        textResult(
          await hub.request(deviceId, "job.status", { jobId, maxLines })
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
              "Invoke a tool on any enabled upstream MCP server registered in Nomsod Hub (stdio runs lazily on the specified deviceId; http runs via supervisor). Supports optional fileBase64Fields to read binary files directly from a connected device (or the supervisor machine) and inject base64 (+ optional filename/MIME type) server-side without passing base64 through LLM tokens. Use list_upstream_mcps and describe_upstream_tool first.",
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
          writeAnnotations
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
              tags: z.array(z.string().max(40)).max(12).optional(),
              deviceId: z.string().min(1).max(128).optional()
            })
          },
          writeAnnotations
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

    return server;
  }, {
    legacy: "stateless",
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    onerror: error => console.error("[mcp] handler error:", error)
  });
}

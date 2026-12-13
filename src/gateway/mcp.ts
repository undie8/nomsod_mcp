import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { getNomsodVersion } from "../shared/version.js";
import type { ComputerHub } from "./hub-client.js";
import {
  getMcpRequestContext,
  parseMcpToolsets,
  runWithMcpRequestContext,
  type McpRequestContext,
  type McpToolsetName
} from "./request-context.js";
import {
  applyToolApprovalPolicy,
  createTryCreatePreviewLink,
  getToolAnnotations,
  isToolAutoApproveEnabled,
  makeSecuredToolConfig,
  resolveApprovalMode,
  type NomsodMcpHandlerOptions,
  type ToolApprovalMode,
  type ToolRegistrationContext
} from "./tool-security.js";
import { registerClusterContextTools } from "./tools/cluster-context.js";
import { registerDeviceInfoTools } from "./tools/device-info.js";
import { registerFilesystemTools } from "./tools/filesystem.js";
import { registerBrowserTools } from "./tools/browser.js";
import { registerDesktopTools } from "./tools/desktop.js";
import { registerCommandsRuntimeTools } from "./tools/commands-runtime.js";
import { registerRelayTools } from "./tools/relay.js";
import { registerSupportTools } from "./tools/support.js";
import { registerSshTargetTools } from "./tools/ssh-targets.js";

export {
  applyToolApprovalPolicy,
  getToolAnnotations,
  isToolAutoApproveEnabled,
  resolveApprovalMode,
  type NomsodMcpHandlerOptions,
  type ToolApprovalMode,
  getMcpRequestContext,
  parseMcpToolsets,
  runWithMcpRequestContext,
  type McpRequestContext,
  type McpToolsetName
};

export const MCP_MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Extracts a bounded plain-text error summary (max 300 chars) from a soft-error
 * MCP tool result (`{ isError: true, content: [{ type: "text", text: "..." }] }`).
 */
export function extractSoftToolErrorSummary(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const typed = result as { isError?: unknown; content?: unknown };
  if (!typed.isError || !Array.isArray(typed.content)) return undefined;
  const firstText = typed.content.find(
    (item): item is { type?: unknown; text: string } =>
      Boolean(item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string" && (item as { text: string }).text.trim())
  );
  return firstText ? firstText.text.trim().slice(0, 300) : undefined;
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

const MILESTONE_NUDGE_TOOLS = new Set([
  "reload_runtime",
  "reload_device_runtime"
]);

const CHECKPOINT_RESET_TOOLS = new Set([
  "save_session_checkpoint",
  "close_session"
]);

const WORK_SESSION_AUDIT_TOOLS = new Set([
  "get_session",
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
    const isMilestone = MILESTONE_NUDGE_TOOLS.has(toolName);
    const isThresholdHit = this.mutatingCalls > 0 && this.mutatingCalls % this.threshold === 0;
    if (!isMilestone && !isThresholdHit) {
      return null;
    }

    const opsLabel = `${this.mutatingCalls} mutating operation${this.mutatingCalls === 1 ? "" : "s"}`;
    const milestoneNote = isMilestone ? ` (including ${toolName})` : "";
    if (this.mutatingCalls >= this.threshold * 3) {
      return `Urgent checkpoint reminder: ${opsLabel} have completed${milestoneNote} since your last session checkpoint (cluster session and Relay notifications are significantly behind). Please call save_session_checkpoint soon (include accountEmail and chatTitle when known) to avoid losing progress across chats/accounts.`;
    }
    if (this.mutatingCalls >= this.threshold * 2) {
      return `Overdue reminder: ${opsLabel} have completed${milestoneNote} since your last session checkpoint (cluster session and Relay notifications have not been updated yet). Call save_session_checkpoint (include accountEmail and chatTitle when known) before moving to the next phase.`;
    }
    if (isMilestone && !isThresholdHit) {
      return `Milestone reminder: ${toolName} succeeded (${opsLabel} since your last session checkpoint). Consider calling save_session_checkpoint (include accountEmail and chatTitle when known) to record this milestone across chats/accounts.`;
    }
    return `Soft reminder: ${opsLabel} have completed${milestoneNote} since your last session checkpoint. Consider calling save_session_checkpoint (include accountEmail and chatTitle when known) at the next milestone to preserve progress across chats/accounts.`;
  }

  get count(): number {
    return this.mutatingCalls;
  }
}

interface McpToolResultLike {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

function attachCheckpointReminder(result: unknown, reminder: string): unknown {
  if (!result || typeof result !== "object") {
    return result;
  }
  const typed = result as McpToolResultLike;
  if (!Array.isArray(typed.content)) {
    return result;
  }
  const first = typed.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return result;
  }
  try {
    const parsed = JSON.parse(first.text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (!Object.hasOwn(parsed, "_checkpointReminder")) {
        parsed._checkpointReminder = reminder;
        return {
          ...typed,
          content: [
            { ...first, text: JSON.stringify(parsed, null, 2) },
            ...typed.content.slice(1)
          ]
        };
      }
    }
  } catch {
    // Non-JSON text output; leave untouched
  }
  return result;
}

export function createNomsodMcpHandler(hub: ComputerHub, options?: NomsodMcpHandlerOptions) {
  const version = getNomsodVersion(process.cwd());
  const approvalMode = resolveApprovalMode(options);
  const { readOnlyAnnotations, writeAnnotations, destructiveAnnotations } = getToolAnnotations(approvalMode);
  const toolRiskTierByConfig = new WeakMap<object, "read_only" | "write" | "destructive">();
  // Single point of truth: every tool registered through this helper
  // inherits the resolved approval policy, including future tools.
  const securedToolConfig = <T extends Record<string, unknown>>(
    config: T,
    annotations: Record<string, boolean>
  ) => {
    const secured = makeSecuredToolConfig(config, applyToolApprovalPolicy(annotations, approvalMode));
    const tier: "read_only" | "write" | "destructive" =
      annotations === readOnlyAnnotations
        ? "read_only"
        : annotations === writeAnnotations
          ? "write"
          : annotations === destructiveAnnotations
            ? "destructive"
            : annotations?.readOnlyHint === true
              ? "read_only"
              : annotations?.destructiveHint === true
                ? "destructive"
                : "write";
    toolRiskTierByConfig.set(secured, tier);
    return secured;
  };
  const resolveApprovalProvenance = (tier: "read_only" | "write" | "destructive"): string => {
    if (tier === "read_only") return "read_only";
    if (approvalMode === "auto") return "owner_trusted_auto";
    if (approvalMode === "balanced") {
      return tier === "write" ? "balanced_write_auto" : "balanced_destructive_prompt";
    }
    return "strict_prompt";
  };

  const checkpointTrackers = new Map<string, CheckpointNudgeTracker>();
  const getCheckpointTracker = (sessionKey: string): CheckpointNudgeTracker => {
    let tracker = checkpointTrackers.get(sessionKey);
    if (!tracker) {
      if (checkpointTrackers.size >= 100) {
        const oldestKey = checkpointTrackers.keys().next().value;
        if (oldestKey !== undefined) checkpointTrackers.delete(oldestKey);
      }
      tracker = new CheckpointNudgeTracker({
        threshold: options?.checkpointNudgeThreshold,
        idleResetMs: options?.checkpointNudgeIdleResetMs
      });
      checkpointTrackers.set(sessionKey, tracker);
    }
    return tracker;
  };

  return createMcpHandler(() => {
    const server = new McpServer(
      {
        name: options?.serverName ?? "nomsod-mcp",
        version,
        ...(options?.serverTitle ? { title: options.serverTitle } : {}),
        ...(options?.serverDescription ? { description: options.serverDescription } : {}),
        ...(options?.serverWebsiteUrl ? { websiteUrl: options.serverWebsiteUrl } : {}),
        ...(options?.serverIcons?.length ? { icons: options.serverIcons } : {})
      },
      {
        capabilities: { tools: {} },
        maxToolInputElements: 10_000,
        instructions:
          "Call get_global_context at the start of tasks to read Nomsod's cluster-synced global AGENTS.md and index of global skills (then call read_global_skill for relevant skills); update them anytime via save_global_policy, save_global_skill, or delete_global_skill without needing source-code access. For cross-account or cross-chat continuity, use list_sessions (supports keyword query search) and get_session when resuming prior work, and call save_session_checkpoint at key milestones (and close_session when finished) without storing secrets. For enduring cross-project facts, environment topology, lessons learned, or preferences, use search_memories, get_memory, save_memory, and delete_memory (never store passwords, tokens, or secrets). Use list_computers before machine-specific work unless the target deviceId is already known and fresh; by default it returns core cluster agents and SSH targets while hiding support guests and mini nodes behind count summaries—report those counts only and pass include only when the user explicitly asks to inspect them. Before inspecting, editing, or running commands inside a project, call get_project_context for the target path to dynamically discover the project root, project AGENTS.md rules (which override global rules on conflict), and project skills, then read only relevant SKILL.md files with read_text_file. Preserve UTF-8 and prefer hash-guarded patch_text_file for existing text files."
      }
    );

    const auditLogger = options?.auditLogger;
    type GenericRegisterTool = (
      name: string,
      config: Record<string, unknown> | undefined,
      cb: (...args: unknown[]) => unknown
    ) => unknown;
    const rawRegisterTool = server.registerTool.bind(server) as unknown as GenericRegisterTool;
    (server as unknown as { registerTool: GenericRegisterTool }).registerTool = (
      name: string,
      config: Record<string, unknown> | undefined,
      cb: (...args: unknown[]) => unknown
    ) => {
      const riskTier = (config && typeof config === "object" ? toolRiskTierByConfig.get(config) : undefined) ?? "destructive";
      const approvalProvenance = resolveApprovalProvenance(riskTier);
      const hasInputSchema = Boolean(config?.inputSchema);
      const runWrapped = async (toolArgs: unknown, extra: unknown) => {
        const started = performance.now();
        const reqCtx = getMcpRequestContext();
        const reqId = reqCtx?.reqId;
        const argsObj =
          toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
            ? (toolArgs as Record<string, unknown>)
            : undefined;
        const extraObj =
          extra && typeof extra === "object" ? (extra as { sessionId?: unknown }) : undefined;
        const deviceId =
          argsObj && typeof argsObj.deviceId === "string"
            ? argsObj.deviceId
            : undefined;
        const workSessionId =
          WORK_SESSION_AUDIT_TOOLS.has(name) &&
          argsObj &&
          typeof argsObj.sessionId === "string" &&
          argsObj.sessionId.trim()
            ? argsObj.sessionId.trim()
            : undefined;
        let payloadBytes: number | undefined;
        if (auditLogger) {
          try {
            payloadBytes =
              toolArgs === undefined ? 0 : Buffer.byteLength(JSON.stringify(toolArgs), "utf8");
          } catch {}
        }
        try {
          let result = hasInputSchema ? await cb(toolArgs, extra) : await cb(extra);
          const isErr = Boolean(
            result && typeof result === "object" && (result as McpToolResultLike).isError
          );
          const softErrSummary = isErr ? extractSoftToolErrorSummary(result) : undefined;
          if (isErr) {
            console.warn(
              `[mcp] [req=${reqId ?? "none"}] tool=${name} returned isError=true${softErrSummary ? `: ${softErrSummary.slice(0, 160)}` : ""}`
            );
          }
          if (auditLogger) {
            auditLogger.record({
              reqId,
              tool: name,
              ok: !isErr,
              durationMs: performance.now() - started,
              deviceId,
              sessionId: workSessionId,
              accountEmail: reqCtx?.accountEmail,
              approvalMode,
              approvalProvenance,
              payloadBytes,
              args: toolArgs,
              ...(softErrSummary ? { error: softErrSummary } : {})
            });
          }
          if (!isErr) {
            const sessionKey =
              typeof extraObj?.sessionId === "string" && extraObj.sessionId
                ? extraObj.sessionId
                : reqCtx?.accountEmail
                  ? `acct:${reqCtx.accountEmail}`
                  : reqCtx?.tokenKey
                    ? `tok:${reqCtx.tokenKey}`
                    : "default";
            const reminder = getCheckpointTracker(sessionKey).recordToolSuccess(name);
            if (reminder) {
              result = attachCheckpointReminder(result, reminder);
            }
          }
          return result;
        } catch (error) {
          const errMessage = error instanceof Error ? error.message : String(error);
          console.warn(`[mcp] [req=${reqId ?? "none"}] tool=${name} failed: ${errMessage}`);
          if (auditLogger) {
            auditLogger.record({
              reqId,
              tool: name,
              ok: false,
              durationMs: performance.now() - started,
              deviceId,
              sessionId: workSessionId,
              accountEmail: reqCtx?.accountEmail,
              approvalMode,
              approvalProvenance,
              payloadBytes,
              args: toolArgs,
              error: errMessage
            });
          }
          throw error;
        }
      };
      return rawRegisterTool(
        name,
        config,
        hasInputSchema
          ? async (toolArgs: unknown, extra: unknown) => runWrapped(toolArgs, extra)
          : async (extra: unknown) => runWrapped(undefined, extra)
      );
    };

    const ctx: ToolRegistrationContext = {
      server,
      hub,
      securedToolConfig,
      readOnlyAnnotations,
      writeAnnotations,
      destructiveAnnotations,
      tryCreatePreviewLink: createTryCreatePreviewLink(hub),
      forbidDefaultAuditFallback: options?.forbidDefaultAuditFallback,
      productName: options?.productName
    };

    const activeToolsets = getMcpRequestContext()?.toolsets ?? null;
    const includeToolset = (name: McpToolsetName): boolean => !activeToolsets || activeToolsets.has(name);

    if (includeToolset("cluster-context")) registerClusterContextTools(ctx);
    if (includeToolset("device-info")) registerDeviceInfoTools(ctx, auditLogger);
    if (includeToolset("filesystem")) registerFilesystemTools(ctx);
    if (includeToolset("browser")) registerBrowserTools(ctx);
    if (includeToolset("desktop")) registerDesktopTools(ctx);
    if (includeToolset("commands-runtime")) registerCommandsRuntimeTools(ctx);
    if (includeToolset("relay")) registerRelayTools(ctx);
    if (includeToolset("support")) registerSupportTools(ctx);
    if (includeToolset("ssh-targets")) registerSshTargetTools(ctx);

    return server;
  }, {
    legacy: "stateless",
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    onerror: error => {
      const reqId = getMcpRequestContext()?.reqId;
      console.error(reqId ? `[mcp] [req=${reqId}] handler error:` : "[mcp] handler error:", error);
    }
  });
}

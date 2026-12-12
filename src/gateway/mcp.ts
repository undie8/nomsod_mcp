import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { getNomsodVersion } from "../shared/version.js";
import type { ComputerHub } from "./hub-client.js";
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
  type ToolApprovalMode
};

export const MCP_MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

export type McpToolsetName =
  | "cluster-context"
  | "device-info"
  | "filesystem"
  | "browser"
  | "desktop"
  | "commands-runtime"
  | "relay"
  | "support"
  | "ssh-targets";

const MCP_TOOLSET_ALIASES: Record<string, readonly McpToolsetName[]> = {
  core: ["cluster-context", "device-info", "filesystem", "commands-runtime"],
  slim: ["cluster-context", "device-info", "filesystem", "commands-runtime"],
  "cluster-context": ["cluster-context"],
  cluster: ["cluster-context"],
  context: ["cluster-context"],
  memory: ["cluster-context"],
  sessions: ["cluster-context"],
  "device-info": ["device-info"],
  device: ["device-info"],
  devices: ["device-info"],
  filesystem: ["filesystem"],
  files: ["filesystem"],
  fs: ["filesystem"],
  browser: ["browser"],
  web: ["browser"],
  desktop: ["desktop"],
  gui: ["desktop"],
  cua: ["desktop"],
  "commands-runtime": ["commands-runtime"],
  commands: ["commands-runtime"],
  cmd: ["commands-runtime"],
  shell: ["commands-runtime"],
  runtime: ["commands-runtime"],
  relay: ["relay"],
  relays: ["relay"],
  support: ["support"],
  "ssh-targets": ["ssh-targets"],
  ssh: ["ssh-targets"],
  admin: ["ssh-targets", "relay", "support"]
};

export function parseMcpToolsets(raw: string | string[] | null | undefined): Set<McpToolsetName> | null {
  if (!raw) return null;
  const rawList = Array.isArray(raw) ? raw.join(",") : raw;
  const tokens = rawList
    .split(/[,\s]+/)
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.includes("all") || tokens.includes("*")) return null;

  const selected = new Set<McpToolsetName>();
  for (const token of tokens) {
    const mapped = MCP_TOOLSET_ALIASES[token];
    if (mapped) {
      for (const name of mapped) selected.add(name);
    }
  }
  return selected.size > 0 ? selected : null;
}

export interface McpRequestContext {
  accountEmail?: string;
  tokenKey?: string;
  toolsets?: Set<McpToolsetName> | null;
}

const mcpRequestContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function runWithMcpRequestContext<T>(ctx: McpRequestContext, fn: () => T): T {
  return mcpRequestContextStorage.run(ctx, fn);
}

export function getMcpRequestContext(): McpRequestContext | undefined {
  return mcpRequestContextStorage.getStore();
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
    if (this.mutatingCalls > 0 && this.mutatingCalls % this.threshold === 0) {
      return `Soft reminder: ${this.mutatingCalls} mutating operations have completed since your last session checkpoint. Consider calling save_session_checkpoint (include accountEmail and chatTitle when known) at the next milestone to preserve progress across chats/accounts.`;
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
    (server as any).registerTool = (name: string, config: any, cb: (...args: any[]) => any) => {
      const riskTier = (config && typeof config === "object" ? toolRiskTierByConfig.get(config) : undefined) ?? "destructive";
      const approvalProvenance = resolveApprovalProvenance(riskTier);
      const hasInputSchema = Boolean(config?.inputSchema);
      const runWrapped = async (toolArgs: any, extra: any) => {
        const started = performance.now();
        const reqCtx = getMcpRequestContext();
        const deviceId =
          toolArgs && typeof toolArgs === "object" && typeof toolArgs.deviceId === "string"
            ? toolArgs.deviceId
            : undefined;
        const workSessionId =
          WORK_SESSION_AUDIT_TOOLS.has(name) &&
          toolArgs &&
          typeof toolArgs === "object" &&
          typeof toolArgs.sessionId === "string" &&
          toolArgs.sessionId.trim()
            ? toolArgs.sessionId.trim()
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
          const isErr = Boolean(result && typeof result === "object" && (result as any).isError);
          if (auditLogger) {
            auditLogger.record({
              tool: name,
              ok: !isErr,
              durationMs: performance.now() - started,
              deviceId,
              sessionId: workSessionId,
              accountEmail: reqCtx?.accountEmail,
              approvalMode,
              approvalProvenance,
              payloadBytes,
              args: toolArgs
            });
          }
          if (!isErr) {
            const sessionKey =
              typeof extra?.sessionId === "string" && extra.sessionId
                ? extra.sessionId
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
          if (auditLogger) {
            auditLogger.record({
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
              error: error instanceof Error ? error.message : String(error)
            });
          }
          throw error;
        }
      };
      return rawRegisterTool(
        name,
        config,
        hasInputSchema
          ? async (toolArgs: any, extra: any) => runWrapped(toolArgs, extra)
          : async (extra: any) => runWrapped(undefined, extra)
      );
    };

    const ctx: ToolRegistrationContext = {
      server,
      hub,
      securedToolConfig,
      readOnlyAnnotations,
      writeAnnotations,
      destructiveAnnotations,
      tryCreatePreviewLink: createTryCreatePreviewLink(hub)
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
    onerror: error => console.error("[mcp] handler error:", error)
  });
}

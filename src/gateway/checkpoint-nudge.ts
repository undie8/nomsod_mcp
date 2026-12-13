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

const READ_ONLY_SHELL_TOOLS = new Set([
  "execute_command",
  "execute_command_async"
]);

const MILESTONE_NUDGE_TOOLS = new Set([
  "reload_runtime",
  "reload_device_runtime"
]);

const CHECKPOINT_RESET_TOOLS = new Set([
  "save_session_checkpoint",
  "close_session"
]);

const FILE_PATH_ARG_TOOLS = new Set([
  "write_text_file",
  "write_binary_file",
  "patch_text_file",
  "restore_file_backup",
  "read_text_file",
  "read_text_range",
  "get_file_info"
]);

const WORKSPACE_ROOT_SEGMENTS = new Set([
  "projects",
  "project",
  "repos",
  "repositories",
  "workspace",
  "workspaces",
  "work",
  "code",
  "dev",
  "github",
  "gitlab"
]);

const PROJECT_INTERIOR_SEGMENTS = new Set([
  "src",
  "tests",
  "test",
  "__tests__",
  "scripts",
  "deploy",
  "docs",
  "extensions",
  "packages",
  "apps",
  "lib",
  "public",
  "config",
  ".agents",
  ".git",
  "dist",
  "build",
  "native"
]);

const SHELL_UNSAFE_META_RE = /[\r\n\0|&;<>`]|\$\(/;
const GIT_READ_ONLY_RE =
  /^git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(status|diff|log|show|rev-parse|describe|ls-files)(?:$|\s)/i;
const GIT_DIFF_WRITE_FLAG_RE = /--output(?:=|\s)|--ext-diff/i;
const GIT_REMOTE_V_RE =
  /^git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?remote\s+-v\s*$/i;
const GIT_BRANCH_LIST_RE =
  /^git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?branch(?:\s+(?:-a|--all|-r|--remotes|-v|-vv|--list|--show-current))*\s*$/i;
const SIMPLE_READ_ONLY_CMD_RE =
  /^(?:pwd|ls|dir|cat|head|tail|wc|which|where(?:\.exe)?|whoami|hostname|uname|rg|grep|findstr(?:\.exe)?|stat|file|get-location|get-childitem|get-content|get-date|get-process|select-string|test-path|resolve-path)(?:$|\s)/i;

const MAX_TRACKER_ENTRIES = 100;

export interface CheckpointNudgeResetPayload {
  scopeKeys?: string[];
  accountEmails?: string[];
  resetAtMs?: number;
  tokenKey?: string;
  mcpSessionId?: string;
  resetIdentityIfUnscoped?: boolean;
}

export function isReadOnlyShellCommand(
  toolName: string,
  argsObj?: Record<string, unknown>
): boolean {
  if (!READ_ONLY_SHELL_TOOLS.has(toolName)) return false;
  if (!argsObj || typeof argsObj.command !== "string") return false;
  const cmd = argsObj.command.trim();
  if (!cmd || SHELL_UNSAFE_META_RE.test(cmd)) return false;
  if (GIT_READ_ONLY_RE.test(cmd)) {
    return !GIT_DIFF_WRITE_FLAG_RE.test(cmd);
  }
  if (GIT_REMOTE_V_RE.test(cmd) || GIT_BRANCH_LIST_RE.test(cmd)) {
    return true;
  }
  return SIMPLE_READ_ONLY_CMD_RE.test(cmd);
}

export function normalizeProjectScope(
  rawPath: string,
  options?: { isFilePath?: boolean }
): string | undefined {
  let cleaned = rawPath.trim();
  if (
    (cleaned.startsWith("\"") && cleaned.endsWith("\"")) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return undefined;

  const isUnc = cleaned.startsWith("\\\\") || cleaned.startsWith("//");
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(cleaned) || /^[a-zA-Z]:$/.test(cleaned);
  cleaned = cleaned.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (isUnc) {
    cleaned = "/" + cleaned;
  }
  cleaned = cleaned.replace(/\/+$/, "");
  if (!cleaned || cleaned === "/" || /^[a-zA-Z]:$/.test(cleaned)) {
    return undefined;
  }
  if (isWindowsDrive || isUnc) {
    cleaned = cleaned.toLowerCase();
  }

  if (!cleaned.includes("/")) {
    return options?.isFilePath ? undefined : cleaned.toLowerCase();
  }

  const segments = cleaned.split("/");
  const minContentIdx = isUnc ? 2 : 1;

  const rootSeg = segments[minContentIdx]?.toLowerCase();
  const homeUserIdx =
    !isUnc && (rootSeg === "users" || rootSeg === "home") ? minContentIdx + 1 : -1;

  for (let i = minContentIdx; i < segments.length - 1; i++) {
    if (i === homeUserIdx) continue;
    if (WORKSPACE_ROOT_SEGMENTS.has(segments[i].toLowerCase()) && segments[i + 1]) {
      return segments.slice(0, i + 2).join("/");
    }
  }

  for (let i = minContentIdx + 1; i < segments.length; i++) {
    if (PROJECT_INTERIOR_SEGMENTS.has(segments[i].toLowerCase())) {
      return segments.slice(0, i).join("/");
    }
  }

  if (options?.isFilePath && segments.length > minContentIdx + 1) {
    return segments.slice(0, -1).join("/");
  }

  return cleaned;
}

export function extractToolScope(
  toolName: string,
  argsObj?: Record<string, unknown>
): string | undefined {
  if (!argsObj) return undefined;
  if (typeof argsObj.cwd === "string" && argsObj.cwd.trim()) {
    return normalizeProjectScope(argsObj.cwd, { isFilePath: false });
  }
  if (typeof argsObj.path === "string" && argsObj.path.trim()) {
    return normalizeProjectScope(argsObj.path, { isFilePath: FILE_PATH_ARG_TOOLS.has(toolName) });
  }
  for (const key of ["destinationPath", "targetPath", "sourcePath", "filePath"] as const) {
    const val = argsObj[key];
    if (typeof val === "string" && val.trim()) {
      return normalizeProjectScope(val, { isFilePath: true });
    }
  }
  return undefined;
}

export function extractResetScopes(argsObj?: Record<string, unknown>): string[] {
  if (!argsObj || !Array.isArray(argsObj.relatedRepos)) return [];
  const out = new Set<string>();
  for (const raw of argsObj.relatedRepos) {
    if (typeof raw !== "string") continue;
    const normalized = normalizeProjectScope(raw, { isFilePath: false });
    if (normalized) out.add(normalized);
  }
  return [...out];
}

export function resolveCheckpointTrackerKey(params: {
  mcpSessionId?: string;
  accountEmail?: string;
  tokenKey?: string;
  scope?: string;
}): string {
  const mcpSessionId = params.mcpSessionId?.trim();
  if (mcpSessionId) return mcpSessionId;
  const email = params.accountEmail?.trim().toLowerCase();
  const tokenKey = params.tokenKey?.trim();
  const base = email ? `acct:${email}` : tokenKey ? `tok:${tokenKey}` : "default";
  return params.scope ? `${base}|scope:${params.scope}` : base;
}

function scopesMatch(trackerScope: string, resetScope: string): boolean {
  const a = trackerScope.toLowerCase();
  const b = resetScope.toLowerCase();
  if (a === b) return true;
  if (!b.includes("/")) return a.endsWith(`/${b}`);
  if (!a.includes("/")) return b.endsWith(`/${a}`);
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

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

  recordToolSuccess(toolName: string, argsObj?: Record<string, unknown>): string | null {
    if (this.threshold <= 0) return null;
    const nowMs = this.now();
    if (this.lastActivityMs > 0 && nowMs - this.lastActivityMs >= this.idleResetMs) {
      this.mutatingCalls = 0;
    }

    if (CHECKPOINT_RESET_TOOLS.has(toolName)) {
      this.lastActivityMs = nowMs;
      this.mutatingCalls = 0;
      return null;
    }

    if (!MUTATING_WORK_TOOLS.has(toolName) || isReadOnlyShellCommand(toolName, argsObj)) {
      return null;
    }

    this.lastActivityMs = nowMs;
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

  reset(resetAtMs?: number): boolean {
    if (resetAtMs !== undefined && this.lastActivityMs > resetAtMs) {
      return false;
    }
    const hadPending = this.mutatingCalls > 0;
    this.mutatingCalls = 0;
    return hadPending;
  }

  get count(): number {
    return this.mutatingCalls;
  }
}

interface TrackerEntry {
  tracker: CheckpointNudgeTracker;
  accountEmail?: string;
  tokenKey?: string;
  scope?: string;
}

export class CheckpointNudgeRegistry {
  private readonly trackers = new Map<string, TrackerEntry>();
  private readonly options?: { threshold?: number; idleResetMs?: number; now?: () => number };

  constructor(options?: { threshold?: number; idleResetMs?: number; now?: () => number }) {
    this.options = options;
  }

  record(params: {
    toolName: string;
    argsObj?: Record<string, unknown>;
    mcpSessionId?: string;
    accountEmail?: string;
    tokenKey?: string;
  }): string | null {
    const accountEmail = params.accountEmail?.trim().toLowerCase() || undefined;
    const tokenKey = params.tokenKey?.trim() || undefined;
    const mcpSessionId = params.mcpSessionId?.trim() || undefined;

    if (CHECKPOINT_RESET_TOOLS.has(params.toolName)) {
      const argEmail =
        typeof params.argsObj?.accountEmail === "string" && params.argsObj.accountEmail.trim()
          ? params.argsObj.accountEmail.trim().toLowerCase()
          : undefined;
      const accountEmails = [accountEmail, argEmail].filter((v): v is string => Boolean(v));
      this.reset({
        scopeKeys: extractResetScopes(params.argsObj),
        accountEmails,
        tokenKey,
        mcpSessionId,
        resetIdentityIfUnscoped: true
      });
      return null;
    }

    if (
      !MUTATING_WORK_TOOLS.has(params.toolName) ||
      isReadOnlyShellCommand(params.toolName, params.argsObj)
    ) {
      return null;
    }

    const scope = mcpSessionId ? undefined : extractToolScope(params.toolName, params.argsObj);
    const key = resolveCheckpointTrackerKey({ mcpSessionId, accountEmail, tokenKey, scope });
    let entry = this.trackers.get(key);
    if (!entry) {
      if (this.trackers.size >= MAX_TRACKER_ENTRIES) {
        const oldestKey = this.trackers.keys().next().value;
        if (oldestKey !== undefined) this.trackers.delete(oldestKey);
      }
      entry = {
        tracker: new CheckpointNudgeTracker(this.options),
        accountEmail: mcpSessionId ? undefined : accountEmail,
        tokenKey: mcpSessionId ? undefined : tokenKey,
        scope
      };
      this.trackers.set(key, entry);
    }
    return entry.tracker.recordToolSuccess(params.toolName, params.argsObj);
  }

  reset(payload: CheckpointNudgeResetPayload): number {
    const resetAtMs =
      typeof payload.resetAtMs === "number" &&
      Number.isFinite(payload.resetAtMs) &&
      payload.resetAtMs > 0
        ? payload.resetAtMs
        : undefined;
    const normalizedScopes: string[] = [];
    if (Array.isArray(payload.scopeKeys)) {
      for (const raw of payload.scopeKeys) {
        if (typeof raw !== "string") continue;
        const normalized = normalizeProjectScope(raw, { isFilePath: false });
        if (normalized) normalizedScopes.push(normalized);
      }
    }
    const emails = new Set<string>();
    if (Array.isArray(payload.accountEmails)) {
      for (const raw of payload.accountEmails) {
        if (typeof raw !== "string") continue;
        const cleaned = raw.trim().toLowerCase();
        if (cleaned) emails.add(cleaned);
      }
    }
    const tokenKey = payload.tokenKey?.trim() || undefined;
    const mcpSessionId = payload.mcpSessionId?.trim() || undefined;
    const hasScopes = normalizedScopes.length > 0;

    let resetCount = 0;
    for (const [key, entry] of this.trackers.entries()) {
      const identityMatch =
        (emails.size > 0 && Boolean(entry.accountEmail) && emails.has(entry.accountEmail!)) ||
        (Boolean(tokenKey) && entry.tokenKey === tokenKey) ||
        (payload.resetIdentityIfUnscoped === true &&
          emails.size === 0 &&
          !tokenKey &&
          !entry.accountEmail &&
          !entry.tokenKey);

      const emailConflict =
        emails.size > 0 && Boolean(entry.accountEmail) && !emails.has(entry.accountEmail!);

      let matched = false;
      if (mcpSessionId && key === mcpSessionId) {
        matched = true;
      } else if (hasScopes) {
        if (!emailConflict && entry.scope && normalizedScopes.some(rs => scopesMatch(entry.scope!, rs))) {
          matched = true;
        } else if (!entry.scope && (identityMatch || (!emails.size && !tokenKey))) {
          matched = true;
        }
      } else if (emails.size > 0 || tokenKey) {
        matched = identityMatch;
      } else if (!mcpSessionId) {
        matched = true;
      }

      if (matched && entry.tracker.reset(resetAtMs)) {
        resetCount += 1;
      }
    }
    return resetCount;
  }

  getCount(key: string): number {
    return this.trackers.get(key)?.tracker.count ?? 0;
  }
}

interface McpToolResultLike {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export function attachCheckpointReminder(result: unknown, reminder: string): unknown {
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

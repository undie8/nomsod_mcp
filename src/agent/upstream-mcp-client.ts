import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isBlockedUpstreamEnvVar,
  resolveEnvPlaceholders,
  type UpstreamMcpToolDetail,
  type UpstreamMcpToolSummary
} from "../shared/upstream-mcp-types.js";

export interface StdioMcpSpec {
  id: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  idleTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveStdioSession {
  id: string;
  specHash: string;
  scriptFingerprint: string;
  child: ChildProcessWithoutNullStreams;
  nextRpcId: number;
  pending: Map<number, PendingRpc>;
  stdoutBuf: string;
  stderrTail: string;
  lastUsedAtMs: number;
  idleTimeoutMs: number;
  readyPromise: Promise<void>;
  closed: boolean;
  crashRecorded: boolean;
}

const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const MIN_IDLE_MS = 30 * 1000;
const MAX_IDLE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const MAX_CALL_TIMEOUT_MS = 180_000;
const DEFAULT_BACKOFF_BASE_MS = 2_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const MAX_SIBLING_FILES_PER_DIR = 64;
const SCRIPT_ENTRY_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".py",
  ".sh",
  ".ps1",
  ".rb"
]);
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

interface CrashBackoffState {
  failures: number;
  nextRetryAtMs: number;
  lastError: string;
  scriptFingerprint?: string;
}

export interface PublicCrashBackoffState {
  failures: number;
  nextRetryAtMs: number;
  lastError: string;
}

export interface UpstreamMcpManagerOptions {
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  now?: () => number;
}

function hashSpec(spec: StdioMcpSpec): string {
  return createHash("sha256")
    .update(JSON.stringify({ command: spec.command, args: spec.args || [], env: spec.env || {} }))
    .digest("hex");
}

function normalizePathKey(p: string): string {
  const cleaned = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function hasNodeModulesSegment(p: string): boolean {
  return p.split(/[\\/]+/).some(segment => segment.toLowerCase() === "node_modules");
}

function isUnsafeBroadDir(dir: string): boolean {
  const resolved = path.resolve(dir);
  if (path.dirname(resolved) === resolved) return true;
  const key = normalizePathKey(resolved);
  const broadDirs = [
    os.homedir(),
    os.tmpdir(),
    process.env.WINDIR,
    process.env.SystemRoot,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    "/usr",
    "/usr/bin",
    "/usr/sbin",
    "/usr/local",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/bin",
    "/sbin",
    "/opt",
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/tmp",
    "/private/tmp",
    "/var/tmp"
  ];
  return broadDirs.some(candidate => Boolean(candidate) && normalizePathKey(candidate!) === key);
}

function isWatchedSiblingFilename(name: string): boolean {
  if (!name || name.startsWith(".")) return false;
  const lower = name.toLowerCase();
  return lower === "package.json" || SCRIPT_ENTRY_EXTENSIONS.has(path.extname(lower));
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Computes a deterministic SHA-256 fingerprint from the mtime and size of local
 * script/executable files referenced by a stdio MCP spec, plus up to 64 immediate
 * sibling source files (and package.json) beside script entrypoints.
 * Returns "" when no local candidate file can be stat'd (e.g. bare PATH binaries).
 */
export function computeStdioScriptFingerprint(spec: StdioMcpSpec): string {
  const entries = new Map<string, string>();
  const scannedDirs = new Set<string>();

  const recordFile = (filePath: string): string | undefined => {
    const resolved = path.resolve(filePath);
    if (hasNodeModulesSegment(resolved)) return undefined;
    const key = normalizePathKey(resolved);
    if (entries.has(key)) return resolved;
    try {
      const st = statSync(resolved);
      if (!st.isFile()) return undefined;
      entries.set(key, `${resolved}:${st.mtimeMs}:${st.size}`);
      return resolved;
    } catch {
      return undefined;
    }
  };

  const scanSiblingScripts = (entryFile: string): void => {
    if (!SCRIPT_ENTRY_EXTENSIONS.has(path.extname(entryFile).toLowerCase())) return;
    const parentDir = path.dirname(entryFile);
    if (hasNodeModulesSegment(parentDir) || isUnsafeBroadDir(parentDir)) return;
    const dirKey = normalizePathKey(parentDir);
    if (scannedDirs.has(dirKey)) return;
    scannedDirs.add(dirKey);
    try {
      const dirents = readdirSync(parentDir, { withFileTypes: true }).sort((a, b) =>
        compareAscii(a.name, b.name)
      );
      let siblingCount = 0;
      for (const dirent of dirents) {
        if (!dirent.isFile() && !dirent.isSymbolicLink()) continue;
        if (!isWatchedSiblingFilename(dirent.name)) continue;
        const siblingPath = path.join(parentDir, dirent.name);
        if (entries.has(normalizePathKey(siblingPath))) continue;
        recordFile(siblingPath);
        siblingCount += 1;
        if (siblingCount >= MAX_SIBLING_FILES_PER_DIR) break;
      }
    } catch {
      // Ignore unreadable parent directories
    }
  };

  const command = spec.command?.trim() || "";
  if (command && /[\\/]/.test(command) && !/[\r\n\0]/.test(command)) {
    const resolvedCmd = recordFile(command);
    if (resolvedCmd) scanSiblingScripts(resolvedCmd);
  }

  for (const rawArg of spec.args || []) {
    const arg = rawArg.trim();
    if (!arg || arg.startsWith("-") || URL_SCHEME_RE.test(arg) || /[\r\n\0]/.test(arg)) continue;
    const ext = path.extname(arg).toLowerCase();
    if (!SCRIPT_ENTRY_EXTENSIONS.has(ext) && ext !== ".cmd" && ext !== ".bat") continue;
    const resolvedArg = recordFile(arg);
    if (resolvedArg) scanSiblingScripts(resolvedArg);
  }

  if (entries.size === 0) return "";
  const hash = createHash("sha256");
  for (const key of Array.from(entries.keys()).sort(compareAscii)) {
    hash.update(entries.get(key)!);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function canReuseSession(
  session: ActiveStdioSession,
  specHash: string,
  scriptFingerprint: string
): boolean {
  if (session.closed || session.specHash !== specHash) return false;
  return session.scriptFingerprint === scriptFingerprint || session.pending.size > 0;
}

function clampIdleMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_IDLE_MS;
  return Math.max(MIN_IDLE_MS, Math.min(MAX_IDLE_MS, Math.trunc(raw)));
}

function clampCallTimeoutMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CALL_TIMEOUT_MS;
  return Math.max(1_000, Math.min(MAX_CALL_TIMEOUT_MS, Math.trunc(raw)));
}

function resolveWindowsExecutable(
  command: string,
  env: NodeJS.ProcessEnv
): { executable: string; isBatchShim: boolean } {
  const isBatch = (p: string) => /\.(cmd|bat)$/i.test(p);
  if (/[\\/]/.test(command)) {
    return { executable: command, isBatchShim: isBatch(command) };
  }
  const pathEnv = env.PATH || env.Path || "";
  const dirs = pathEnv.split(";").map(d => d.trim()).filter(Boolean);
  const hasExt = /\.[a-z0-9]+$/i.test(command);
  const rawExts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map(e => e.trim())
    .filter(Boolean);
  const candidates = hasExt ? [command] : rawExts.map(ext => `${command}${ext.startsWith(".") ? ext : `.${ext}`}`);
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.win32.join(dir, candidate);
      try {
        if (existsSync(full)) {
          return { executable: full, isBatchShim: isBatch(full) };
        }
      } catch {}
    }
  }
  return { executable: command, isBatchShim: isBatch(command) };
}

function quoteWinCmdToken(token: string): string {
  if (/[\r\n\0]/.test(token)) {
    throw new Error("Upstream MCP argument contains forbidden control characters (CR/LF/NUL)");
  }
  if (token.includes("\"")) {
    throw new Error("Upstream MCP .cmd/.bat argument cannot contain double quotes; use a direct executable instead");
  }
  if (/[%!]/.test(token) || token.endsWith("\\")) {
    throw new Error("Upstream MCP .cmd/.bat argument cannot contain %, !, or a trailing backslash; use a direct executable instead");
  }
  if (token === "" || /[\s&|<>()^]/.test(token)) {
    return `"${token}"`;
  }
  return token;
}

export function buildWinBatchCommandLine(executable: string, args: string[]): string {
  const parts = [quoteWinCmdToken(executable), ...args.map(quoteWinCmdToken)];
  // With cmd.exe /s /c and windowsVerbatimArguments: true, cmd.exe strips the outer pair of quotes.
  return `"${parts.join(" ")}"`;
}

/**
 * Enrich PATH on macOS/Linux so stdio upstream MCPs spawned under launchd/systemd
 * (which inherit a minimal PATH like /usr/bin:/bin) can locate user-installed CLIs
 * in ~/.local/bin, Homebrew, NVM/local Node installs, etc.
 */
export function buildPosixUpstreamPath(currentPath?: string): string {
  const home = os.homedir();
  const seen = new Set<string>();
  const dirs: string[] = [];
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    dirs.push(trimmed);
  };

  for (const part of (currentPath || "").split(":")) {
    add(part);
  }

  const candidateDirs: string[] = [
    path.posix.join(home, ".local", "bin"),
    path.posix.join(home, ".nomsod", "bin"),
    path.posix.join(home, ".npm-global", "bin"),
    path.posix.join(home, ".volta", "bin"),
    path.posix.join(home, ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin"
  ];

  // Include user-installed Node.js bins under ~/.local/lib/nodejs/*/bin (used on macOS)
  try {
    const localNodeRoot = path.posix.join(home, ".local", "lib", "nodejs");
    if (existsSync(localNodeRoot)) {
      const entries = readdirSync(localNodeRoot).sort().reverse();
      for (const entry of entries) {
        const binDir = path.posix.join(localNodeRoot, entry, "bin");
        if (existsSync(binDir)) {
          candidateDirs.unshift(binDir);
        }
      }
    }
  } catch {
    // ignore filesystem errors
  }

  for (const dir of candidateDirs) {
    try {
      if (existsSync(dir)) add(dir);
    } catch {
      // ignore
    }
  }
  return dirs.join(":");
}

function resolvePosixExecutable(command: string, env: NodeJS.ProcessEnv): string {
  if (command.includes("/")) return command;
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(":").map(d => d.trim()).filter(Boolean)) {
    const full = path.posix.join(dir, command);
    try {
      if (existsSync(full)) return full;
    } catch {}
  }
  return command;
}

export class UpstreamMcpManager {
  private readonly sessions = new Map<string, ActiveStdioSession>();
  private readonly pendingSessions = new Map<string, Promise<ActiveStdioSession>>();
  private readonly crashBackoff = new Map<string, CrashBackoffState>();
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private reaperTimer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(options?: UpstreamMcpManagerOptions) {
    this.backoffBaseMs = Math.max(0, options?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options?.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS);
    this.now = options?.now ?? (() => Date.now());
    this.reaperTimer = setInterval(() => this.reapIdle(), 30_000);
    this.reaperTimer.unref();
  }

  private recordCrash(
    id: string,
    reason: string,
    immediateDelay: boolean,
    scriptFingerprint?: string
  ): void {
    const prev = this.crashBackoff.get(id);
    const failures = (prev?.failures ?? 0) + 1;
    // First unexpected crash after a healthy run recovers immediately on the next call;
    // repeated crashes or startup/init failures apply exponential backoff.
    const shouldDelay = immediateDelay ? failures >= 1 : failures >= 2;
    const exponent = immediateDelay ? failures - 1 : failures - 2;
    const delayMs = shouldDelay
      ? Math.min(this.backoffMaxMs, this.backoffBaseMs * Math.pow(2, Math.max(0, exponent)))
      : 0;
    this.crashBackoff.set(id, {
      failures,
      nextRetryAtMs: delayMs > 0 ? this.now() + delayMs : 0,
      lastError: reason.slice(0, 300),
      ...(scriptFingerprint !== undefined ? { scriptFingerprint } : {})
    });
  }

  private clearCrashBackoff(id: string): void {
    this.crashBackoff.delete(id);
  }

  getBackoffState(id: string): PublicCrashBackoffState | undefined {
    const state = this.crashBackoff.get(id);
    if (!state) return undefined;
    return {
      failures: state.failures,
      nextRetryAtMs: state.nextRetryAtMs,
      lastError: state.lastError
    };
  }

  private reapIdle(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (session.pending.size > 0) continue;
      if (now - session.lastUsedAtMs >= session.idleTimeoutMs) {
        this.closeSession(id, "idle timeout");
      }
    }
  }

  closeSession(id: string, reason = "closed"): boolean {
    if (
      reason === "closed" ||
      reason === "config changed" ||
      reason === "script changed" ||
      reason === "shutdown"
    ) {
      this.clearCrashBackoff(id);
    }
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    session.closed = true;
    for (const [, p] of session.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(`Upstream MCP "${id}" closed (${reason}).`));
    }
    session.pending.clear();
    try {
      session.child.stdin.end();
    } catch {}
    const pid = session.child.pid;
    if (pid && Number.isInteger(pid) && pid > 0) {
      if (process.platform === "win32") {
        try {
          execFile("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => {});
        } catch {
          try { session.child.kill(); } catch {}
        }
      } else {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try { session.child.kill(); } catch {}
        }
        const killTimer = setTimeout(() => {
          let groupAlive = false;
          try {
            process.kill(-pid, 0);
            groupAlive = true;
          } catch (err: unknown) {
            groupAlive = (err as NodeJS.ErrnoException)?.code !== "ESRCH";
          }
          if (groupAlive) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch (err: unknown) {
              if (
                (err as NodeJS.ErrnoException)?.code !== "ESRCH" &&
                session.child.exitCode === null &&
                session.child.signalCode === null
              ) {
                try { session.child.kill("SIGKILL"); } catch {}
              }
            }
          }
        }, 2_500);
        killTimer.unref();
      }
    } else {
      try {
        session.child.kill();
      } catch {}
    }
    return true;
  }

  closeAll(): void {
    this.disposed = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    for (const id of Array.from(this.sessions.keys())) {
      this.closeSession(id, "shutdown");
    }
  }

  private sendRpc(
    session: ActiveStdioSession,
    method: string,
    params: unknown,
    timeoutMs: number
  ): Promise<unknown> {
    if (session.closed) {
      return Promise.reject(new Error(`Upstream MCP "${session.id}" is closed.`));
    }
    const id = session.nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`Upstream MCP "${session.id}" timed out on ${method} after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();
      session.pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      try {
        session.child.stdin.write(payload, "utf8");
      } catch (err) {
        clearTimeout(timer);
        session.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(session: ActiveStdioSession, method: string, params?: unknown): void {
    if (session.closed) return;
    const payload =
      JSON.stringify(params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method }) +
      "\n";
    try {
      session.child.stdin.write(payload, "utf8");
    } catch {}
  }

  private async ensureSession(spec: StdioMcpSpec): Promise<ActiveStdioSession> {
    if (this.disposed) {
      throw new Error(`Upstream MCP manager is shut down (cannot start "${spec.id}")`);
    }
    const specHash = hashSpec(spec);
    const scriptFingerprint = computeStdioScriptFingerprint(spec);
    while (true) {
      if (this.disposed) {
        throw new Error(`Upstream MCP manager is shut down (cannot start "${spec.id}")`);
      }
      const existing = this.sessions.get(spec.id);
      if (existing && canReuseSession(existing, specHash, scriptFingerprint)) {
        existing.lastUsedAtMs = Date.now();
        await existing.readyPromise;
        return existing;
      }

      const inFlight = this.pendingSessions.get(spec.id);
      if (!inFlight) break;
      try {
        const session = await inFlight;
        if (canReuseSession(session, specHash, scriptFingerprint)) {
          session.lastUsedAtMs = Date.now();
          return session;
        }
      } catch {
        // Previous launch failed; loop will check state and retry cleanly
      }
      if (this.pendingSessions.get(spec.id) === inFlight) break;
    }

    const backoff = this.crashBackoff.get(spec.id);
    if (backoff) {
      if (backoff.scriptFingerprint !== undefined && backoff.scriptFingerprint !== scriptFingerprint) {
        this.clearCrashBackoff(spec.id);
      } else if (backoff.nextRetryAtMs > this.now()) {
        const remainingMs = backoff.nextRetryAtMs - this.now();
        throw new Error(
          `Upstream MCP "${spec.id}" is in crash backoff (${remainingMs}ms remaining after ${backoff.failures} consecutive failure(s): ${backoff.lastError}).`
        );
      }
    }

    const launchPromise = this.spawnSession(spec, specHash, scriptFingerprint);
    this.pendingSessions.set(spec.id, launchPromise);
    try {
      const session = await launchPromise;
      if (this.disposed) {
        this.closeSession(spec.id, "shutdown");
        throw new Error(`Upstream MCP manager shut down during startup of "${spec.id}"`);
      }
      return session;
    } finally {
      if (this.pendingSessions.get(spec.id) === launchPromise) {
        this.pendingSessions.delete(spec.id);
      }
    }
  }

  private async spawnSession(
    spec: StdioMcpSpec,
    specHash: string,
    scriptFingerprint: string
  ): Promise<ActiveStdioSession> {
    const existing = this.sessions.get(spec.id);
    if (existing && canReuseSession(existing, specHash, scriptFingerprint)) {
      existing.lastUsedAtMs = Date.now();
      await existing.readyPromise;
      return existing;
    }
    if (existing) {
      this.closeSession(spec.id, existing.specHash !== specHash ? "config changed" : "script changed");
    }

    let { resolved, missingVars, blockedVars } = resolveEnvPlaceholders(spec.env);
    if (blockedVars.length > 0) {
      throw new Error(
        `Upstream MCP "${spec.id}" is not allowed to reference sensitive environment variable(s): ${blockedVars.join(", ")}`
      );
    }
    if (missingVars.length > 0) {
      let dotEnv: { file: string; values: Record<string, string> } | undefined;
      try {
        const { readDotEnvFile } = await import("../shared/env.js");
        dotEnv = await readDotEnvFile();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read .env fallback for upstream MCP "${spec.id}": ${msg}`);
      }
      if (dotEnv) {
        const mergedEnv: NodeJS.ProcessEnv = { ...dotEnv.values };
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined && v !== "") mergedEnv[k] = v;
        }
        ({ resolved, missingVars, blockedVars } = resolveEnvPlaceholders(spec.env, mergedEnv));
        if (blockedVars.length > 0) {
          throw new Error(
            `Upstream MCP "${spec.id}" is not allowed to reference sensitive environment variable(s): ${blockedVars.join(", ")}`
          );
        }
      }
    }
    if (missingVars.length > 0) {
      throw new Error(
        `Upstream MCP "${spec.id}" requires environment variable(s) not set on this node: ${missingVars.join(", ")}`
      );
    }

    if (this.disposed) {
      throw new Error(`Upstream MCP manager is disposed; cannot spawn "${spec.id}"`);
    }

    const sanitizedBaseEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || isBlockedUpstreamEnvVar(k)) continue;
      sanitizedBaseEnv[k] = v;
    }
    const childEnv: NodeJS.ProcessEnv = { ...sanitizedBaseEnv, ...resolved };
    const isWin = process.platform === "win32";
    if (!isWin) {
      childEnv.PATH = buildPosixUpstreamPath(childEnv.PATH);
    }
    const winResolved = isWin ? resolveWindowsExecutable(spec.command, childEnv) : undefined;
    const posixExecutable = !isWin ? resolvePosixExecutable(spec.command, childEnv) : spec.command;
    const child = isWin && winResolved?.isBatchShim
      ? spawn("cmd.exe", ["/d", "/s", "/c", buildWinBatchCommandLine(winResolved.executable, spec.args || [])], {
          stdio: ["pipe", "pipe", "pipe"],
          env: childEnv,
          windowsHide: true,
          windowsVerbatimArguments: true
        })
      : spawn(winResolved ? winResolved.executable : posixExecutable, spec.args || [], {
          stdio: ["pipe", "pipe", "pipe"],
          env: childEnv,
          detached: !isWin,
          windowsHide: true
        });
    child.stdin.on("error", () => {});

    const session: ActiveStdioSession = {
      id: spec.id,
      specHash,
      scriptFingerprint,
      child,
      nextRpcId: 1,
      pending: new Map(),
      stdoutBuf: "",
      stderrTail: "",
      lastUsedAtMs: Date.now(),
      idleTimeoutMs: clampIdleMs(spec.idleTimeoutMs),
      readyPromise: Promise.resolve(),
      closed: false,
      crashRecorded: false
    };

    const failSession = (reason: string) => {
      if (session.closed) return;
      session.closed = true;
      if (this.sessions.get(spec.id) === session) {
        this.sessions.delete(spec.id);
      }
      const tail = session.stderrTail.trim();
      const fullMsg = tail ? `${reason} (stderr: ${tail.slice(-300)})` : reason;
      for (const [, p] of session.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(fullMsg));
      }
      session.pending.clear();
    };

    const MAX_STDOUT_BUF_BYTES = 16 * 1024 * 1024;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      session.stdoutBuf += chunk;
      if (session.stdoutBuf.length > MAX_STDOUT_BUF_BYTES) {
        session.stdoutBuf = "";
        this.closeSession(spec.id, `Upstream MCP "${spec.id}" exceeded maximum stdout buffer (${MAX_STDOUT_BUF_BYTES} bytes)`);
        return;
      }
      let idx: number;
      while ((idx = session.stdoutBuf.indexOf("\n")) >= 0) {
        const line = session.stdoutBuf.slice(0, idx).trim();
        session.stdoutBuf = session.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: unknown; error?: { message?: string; code?: unknown }; result?: unknown } | null = null;
        try {
          msg = JSON.parse(line) as { id?: unknown; error?: { message?: string; code?: unknown }; result?: unknown };
        } catch {
          continue;
        }
        if (msg && typeof msg.id === "number" && session.pending.has(msg.id)) {
          const pending = session.pending.get(msg.id)!;
          session.pending.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.error) {
            pending.reject(
              new Error(msg.error.message || `Upstream MCP error (${msg.error.code ?? "unknown"})`)
            );
          } else {
            pending.resolve(msg.result);
          }
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      session.stderrTail = (session.stderrTail + chunk).slice(-2000);
    });

    child.on("error", err => {
      const msg = `Failed to spawn upstream MCP "${spec.id}": ${err.message}`;
      if (!session.crashRecorded && (!this.sessions.has(spec.id) || this.sessions.get(spec.id) === session)) {
        session.crashRecorded = true;
        this.recordCrash(spec.id, msg, true, scriptFingerprint);
      }
      failSession(msg);
    });
    child.on("exit", (code, signal) => {
      const msg = `Upstream MCP "${spec.id}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      if (
        !session.closed &&
        !session.crashRecorded &&
        this.sessions.get(spec.id) === session &&
        (code !== 0 || signal !== null)
      ) {
        session.crashRecorded = true;
        this.recordCrash(spec.id, msg, false, scriptFingerprint);
      }
      failSession(msg);
    });

    this.sessions.set(spec.id, session);
    session.readyPromise = (async () => {
      await this.sendRpc(
        session,
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "nomsod-mcp-hub", version: "1.0.0" }
        },
        30_000
      );
      this.sendNotification(session, "notifications/initialized");
    })().catch(err => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!session.crashRecorded && (!this.sessions.has(spec.id) || this.sessions.get(spec.id) === session)) {
        session.crashRecorded = true;
        this.recordCrash(spec.id, msg, true, scriptFingerprint);
      }
      this.closeSession(spec.id, "initialize failed");
      throw err;
    });

    await session.readyPromise;
    this.clearCrashBackoff(spec.id);
    return session;
  }

  async listTools(spec: StdioMcpSpec, timeoutMs?: number): Promise<UpstreamMcpToolSummary[]> {
    const session = await this.ensureSession(spec);
    session.lastUsedAtMs = Date.now();
    const res = (await this.sendRpc(session, "tools/list", {}, clampCallTimeoutMs(timeoutMs))) as {
      tools?: Array<{ name?: string; description?: string }>;
    };
    return (res?.tools || [])
      .filter(t => typeof t?.name === "string")
      .map(t => ({
        name: t.name!,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 200) } : {})
      }));
  }

  async describeTool(
    spec: StdioMcpSpec,
    toolName: string,
    timeoutMs?: number
  ): Promise<UpstreamMcpToolDetail | null> {
    const session = await this.ensureSession(spec);
    session.lastUsedAtMs = Date.now();
    const res = (await this.sendRpc(session, "tools/list", {}, clampCallTimeoutMs(timeoutMs))) as {
      tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>;
    };
    const match = (res?.tools || []).find(t => t?.name === toolName);
    if (!match || !match.name) return null;
    return {
      name: match.name,
      ...(typeof match.description === "string" ? { description: match.description } : {}),
      ...(match.inputSchema && typeof match.inputSchema === "object"
        ? { inputSchema: match.inputSchema }
        : {})
    };
  }

  async callTool(
    spec: StdioMcpSpec,
    toolName: string,
    args: Record<string, unknown> | undefined,
    timeoutMs?: number
  ): Promise<unknown> {
    const session = await this.ensureSession(spec);
    session.lastUsedAtMs = Date.now();
    return this.sendRpc(
      session,
      "tools/call",
      { name: toolName, arguments: args || {} },
      clampCallTimeoutMs(timeoutMs)
    );
  }
}

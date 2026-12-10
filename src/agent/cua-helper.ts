import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { buildWinBatchCommandLine } from "./upstream-mcp-client.js";
import type {
  CuaClickParams,
  CuaImageBlock,
  CuaInvokeMenuParams,
  CuaKeyPressParams,
  CuaListWindowsParams,
  CuaListWindowsResult,
  CuaMoveCursorParams,
  CuaRawCallParams,
  CuaRunScriptParams,
  CuaRunStepsParams,
  CuaSetValueParams,
  CuaStatusParams,
  CuaStatusResult,
  CuaToolCallResult,
  CuaToolInfo,
  CuaTypeTextParams,
  CuaVerifyStateParams,
  CuaWindowStateParams
} from "../shared/cua-types.js";
import { getNomsodVersion } from "../shared/version.js";

const execFileAsync = promisify(execFile);

const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_CALL_TIMEOUT_MS = 240_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_STDERR_TAIL_BYTES = 8 * 1024;
const CLOSE_GRACE_MS = 1_500;
const SAFE_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface CuaDriverManagerOptions {
  binaryPath?: string;
  spawnArgs?: string[];
  socket?: string;
  idleTimeoutMs?: number;
  clientVersion?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  enabled?: boolean;
  connectTimeoutMs?: number;
}

export function isCuaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.NOMSOD_CUA_ENABLED || "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export function getCuaInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return "Install Cua Driver in PowerShell: irm https://cua.ai/driver/install.ps1 | iex (then verify with `cua-driver permissions status`, or set NOMSOD_CUA_BIN).";
  }
  if (platform === "darwin") {
    return "Install Cua Driver in Terminal: /bin/bash -c \"$(curl -fsSL https://cua.ai/driver/install.sh)\" && cua-driver permissions grant (enable Accessibility & Screen Recording, or set NOMSOD_CUA_BIN).";
  }
  return "Install Cua Driver: /bin/bash -c \"$(curl -fsSL https://cua.ai/driver/install.sh)\" && cua-driver serve (or set NOMSOD_CUA_BIN).";
}

function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function findCuaDriverBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const override = env.NOMSOD_CUA_BIN?.trim();
  if (override) {
    return isExistingFile(override) ? override : null;
  }

  const exeNames =
    platform === "win32"
      ? ["cua-driver.exe", "cua-driver.cmd", "cua-driver.bat", "cua-driver"]
      : ["cua-driver"];

  const rawPath = env.PATH || env.Path || "";
  if (rawPath) {
    const dirs = rawPath.split(path.delimiter).map(d => d.trim()).filter(Boolean);
    for (const dir of dirs) {
      for (const name of exeNames) {
        const candidate = path.join(dir, name);
        if (isExistingFile(candidate)) return candidate;
      }
    }
  }

  const home = os.homedir();
  const fallbacks: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const userProfile = env.USERPROFILE || home;
    fallbacks.push(
      path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
      path.join(userProfile, ".cua-driver", "packages", "current", "cua-driver.exe"),
      path.join(localAppData, "cua-driver", "cua-driver.exe"),
      path.join(localAppData, "Programs", "cua-driver", "cua-driver.exe"),
      path.join(userProfile, ".local", "bin", "cua-driver.exe"),
      path.join(userProfile, ".cargo", "bin", "cua-driver.exe")
    );
  } else if (platform === "darwin") {
    fallbacks.push(
      path.join(home, ".local", "bin", "cua-driver"),
      "/opt/homebrew/bin/cua-driver",
      "/usr/local/bin/cua-driver",
      "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
      path.join(home, "Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
      "/Applications/Cua Spaces.app/Contents/Resources/cua-driver",
      path.join(home, ".cargo", "bin", "cua-driver")
    );
  } else {
    fallbacks.push(
      path.join(home, ".local", "bin", "cua-driver"),
      "/usr/local/bin/cua-driver",
      "/usr/bin/cua-driver",
      path.join(home, ".cargo", "bin", "cua-driver")
    );
  }

  for (const candidate of fallbacks) {
    if (isExistingFile(candidate)) return candidate;
  }

  return null;
}

function compactArgs(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1_000), MAX_CALL_TIMEOUT_MS);
}

function parseIdleTimeout(env: NodeJS.ProcessEnv): number {
  const raw = env.NOMSOD_CUA_IDLE_MS?.trim();
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.trunc(parsed);
}

function summarizeActionDescription(description?: string): string | undefined {
  if (!description) return undefined;
  const firstLine = description.trim().split(/\r?\n/)[0]?.trim() || "";
  if (!firstLine) return undefined;
  const sentenceMatch = firstLine.match(/^(.+?[.!?])(?:\s|$)/);
  const candidate = sentenceMatch ? sentenceMatch[1].trim() : firstLine;
  if (candidate.length <= 120) return candidate;
  return `${candidate.slice(0, 117).trimEnd()}...`;
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function normalizeMcpToolResult(
  tool: string,
  raw: unknown,
  durationMs: number
): CuaToolCallResult {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const isError = obj.isError === true;
  const content = Array.isArray(obj.content) ? obj.content : [];
  const textParts: string[] = [];
  const images: CuaImageBlock[] = [];

  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "image" && typeof block.data === "string") {
      const mimeType =
        typeof block.mimeType === "string" && block.mimeType
          ? block.mimeType
          : "image/png";
      images.push({
        data: block.data,
        mimeType,
        bytes: Buffer.byteLength(block.data, "base64")
      });
    }
  }

  const text = textParts.join("\n").trim();
  const parsedText = text ? tryParseJson(text) : undefined;
  const structuredContent = obj.structuredContent !== undefined ? obj.structuredContent : undefined;

  return {
    ok: !isError,
    tool,
    isError,
    text,
    ...(parsedText !== undefined ? { parsedText } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    images,
    durationMs,
    ...(isError ? { error: text || `Cua Driver tool '${tool}' returned an error.` } : {})
  };
}

export class CuaDriverManager {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private connectPromise: Promise<void> | null = null;
  private closing = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private idleTimer: NodeJS.Timeout | null = null;
  private stderrTail = "";
  private activeBinaryPath: string | null = null;
  private serverInfo: { name?: string; version?: string } | undefined;

  constructor(private readonly options: CuaDriverManagerOptions = {}) {}

  private getEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private getPlatform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private getArch(): string {
    return this.options.arch ?? process.arch;
  }

  private isEnabled(): boolean {
    if (this.options.enabled !== undefined) return this.options.enabled;
    return isCuaEnabled(this.getEnv());
  }

  private getSocket(): string | null {
    const raw = (this.options.socket ?? this.getEnv().NOMSOD_CUA_SOCKET ?? "").trim();
    return raw || null;
  }

  private getIdleTimeoutMs(): number {
    if (this.options.idleTimeoutMs !== undefined) return this.options.idleTimeoutMs;
    return parseIdleTimeout(this.getEnv());
  }

  private resolveBinary(): string | null {
    if (this.options.binaryPath !== undefined) {
      return isExistingFile(this.options.binaryPath) ? this.options.binaryPath : null;
    }
    return findCuaDriverBinary(this.getEnv(), this.getPlatform());
  }

  private buildSpawnArgs(): string[] {
    if (this.options.spawnArgs) {
      return [...this.options.spawnArgs];
    }
    const args = ["mcp"];
    const socket = this.getSocket();
    if (socket) {
      args.push("--socket", socket);
    }
    return args;
  }

  private appendStderr(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.stderrTail += text;
    if (this.stderrTail.length > DEFAULT_STDERR_TAIL_BYTES) {
      this.stderrTail = this.stderrTail.slice(-DEFAULT_STDERR_TAIL_BYTES);
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (this.pending.size > 0 || !this.child || this.closing) return;
    const idleMs = this.getIdleTimeoutMs();
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.child && !this.closing) {
        void this.close();
      }
    }, idleMs);
    this.idleTimer.unref();
  }

  private rejectAllPending(reason: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      this.pending.delete(id);
    }
  }

  private resetProcessState(exitMessage?: string): void {
    this.clearIdleTimer();
    if (this.rl) {
      this.rl.removeAllListeners();
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    if (this.child) {
      this.child.removeAllListeners();
      this.child.on("error", () => {});
      this.child.stderr.removeAllListeners();
      this.child.stdout.removeAllListeners();
      this.child.stdin.removeAllListeners();
      this.child.stdin.on("error", () => {});
      this.child = null;
    }
    this.serverInfo = undefined;
    if (exitMessage && this.pending.size > 0) {
      this.rejectAllPending(new Error(exitMessage));
    }
  }

  private formatStderrSuffix(): string {
    const tail = this.stderrTail.trim();
    if (!tail) return "";
    const compact = tail.length > 600 ? tail.slice(-600) : tail;
    return ` | stderr: ${compact}`;
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("Cua Driver stdio pipe is not writable.");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
  }

  private sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null) {
      return Promise.reject(new Error("Cua Driver process is not running."));
    }
    const id = this.nextId++;
    this.clearIdleTimer();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.scheduleIdleClose();
        reject(new Error(`Cua Driver request '${method}' timed out after ${timeoutMs}ms${this.formatStderrSuffix()}`));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, { method, resolve, reject, timer });

      try {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {})
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.scheduleIdleClose();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const rawId = msg.id;
    const id = typeof rawId === "number" ? rawId : undefined;
    if (id === undefined) {
      return;
    }

    const entry = this.pending.get(id);
    if (!entry) return;

    clearTimeout(entry.timer);
    this.pending.delete(id);
    this.scheduleIdleClose();

    if (msg.error && typeof msg.error === "object") {
      const errObj = msg.error as Record<string, unknown>;
      const code = errObj.code !== undefined ? ` (code ${String(errObj.code)})` : "";
      const message = typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj);
      entry.reject(new Error(`Cua Driver RPC error on '${entry.method}'${code}: ${message}`));
      return;
    }

    entry.resolve(msg.result);
  }

  private async ensureConnected(): Promise<void> {
    if (!this.isEnabled()) {
      throw new Error("Cua Driver integration is disabled (NOMSOD_CUA_ENABLED=0).");
    }

    if (this.child && this.child.exitCode === null && this.serverInfo) {
      return;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    const binary = this.resolveBinary();
    if (!binary) {
      throw new Error(`cua-driver binary not found. ${getCuaInstallHint(this.getPlatform())}`);
    }

    this.connectPromise = (async () => {
      this.closing = false;
      this.stderrTail = "";
      this.activeBinaryPath = binary;

      const args = this.buildSpawnArgs();
      const useWinCmdShim = this.getPlatform() === "win32" && /\.(cmd|bat)$/i.test(binary);
      const child = useWinCmdShim
        ? spawn("cmd.exe", ["/d", "/s", "/c", buildWinBatchCommandLine(binary, args)], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: true,
            env: { ...this.getEnv() }
          })
        : spawn(binary, args, {
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
            env: { ...this.getEnv() }
          });

      this.child = child;
      child.stderr.on("data", chunk => this.appendStderr(chunk));
      child.stdin.on("error", () => {});

      const rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity
      });
      this.rl = rl;
      rl.on("line", line => this.handleStdoutLine(line));

      child.once("error", err => {
        this.resetProcessState(`Failed to run cua-driver (${binary}): ${err.message}${this.formatStderrSuffix()}`);
      });

      child.once("exit", (code, signal) => {
        const expected = this.closing;
        const detail = expected
          ? "Cua Driver closed."
          : `Cua Driver exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${this.formatStderrSuffix()}`;
        this.resetProcessState(detail);
      });

      const version = this.options.clientVersion ?? getNomsodVersion(process.cwd());
      const connectTimeoutMs = clampTimeout(this.options.connectTimeoutMs, 15_000);

      try {
        const initResult = await this.sendRequest(
          "initialize",
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: {
              name: "nomsod-mcp-agent",
              version
            }
          },
          connectTimeoutMs
        );

        const initObj =
          initResult && typeof initResult === "object"
            ? (initResult as Record<string, unknown>)
            : {};
        const info =
          initObj.serverInfo && typeof initObj.serverInfo === "object"
            ? (initObj.serverInfo as Record<string, unknown>)
            : {};
        this.serverInfo = {
          name: typeof info.name === "string" ? info.name : "cua-driver",
          version: typeof info.version === "string" ? info.version : undefined
        };

        this.sendRaw({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        });
        this.scheduleIdleClose();
      } catch (error) {
        await this.close();
        throw error;
      }
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async listTools(timeoutMs = 15_000): Promise<CuaToolInfo[]> {
    await this.ensureConnected();
    const raw = await this.sendRequest("tools/list", {}, clampTimeout(timeoutMs, 15_000));
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const tools = Array.isArray(obj.tools) ? obj.tools : [];
    return tools
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
      .map(t => ({
        name: typeof t.name === "string" ? t.name : "",
        ...(typeof t.description === "string" ? { description: t.description } : {}),
        ...(t.inputSchema && typeof t.inputSchema === "object"
          ? { inputSchema: t.inputSchema as Record<string, unknown> }
          : {})
      }))
      .filter(t => t.name.length > 0);
  }

  async callTool(
    tool: string,
    args: Record<string, unknown> = {},
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS
  ): Promise<CuaToolCallResult> {
    if (!SAFE_TOOL_NAME_RE.test(tool)) {
      throw new Error(`Invalid Cua Driver tool name: '${tool}'.`);
    }
    await this.ensureConnected();
    const started = Date.now();
    const cleaned = compactArgs(args);
    const raw = await this.sendRequest(
      "tools/call",
      {
        name: tool,
        arguments: cleaned
      },
      clampTimeout(timeoutMs, DEFAULT_CALL_TIMEOUT_MS)
    );
    return normalizeMcpToolResult(tool, raw, Date.now() - started);
  }

  private async readCliVersion(binary: string): Promise<string | null> {
    if (this.options.spawnArgs) return null;
    try {
      const useCmdShim = this.getPlatform() === "win32" && /\.(cmd|bat)$/i.test(binary);
      const { stdout } = await execFileAsync(
        useCmdShim ? "cmd.exe" : binary,
        useCmdShim ? ["/d", "/s", "/c", buildWinBatchCommandLine(binary, ["--version"])] : ["--version"],
        {
          encoding: "utf8",
          windowsHide: true,
          ...(useCmdShim ? { windowsVerbatimArguments: true } : {}),
          timeout: 3_000
        }
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async status(params: CuaStatusParams = {}): Promise<CuaStatusResult> {
    const platform = this.getPlatform();
    const arch = this.getArch();
    const socket = this.getSocket();
    const enabled = this.isEnabled();

    if (!enabled) {
      return {
        ok: false,
        enabled: false,
        installed: false,
        connected: false,
        platform,
        arch,
        binaryPath: null,
        socket,
        error: "Cua Driver integration is disabled (NOMSOD_CUA_ENABLED=0)."
      };
    }

    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      return {
        ok: false,
        enabled: true,
        installed: false,
        connected: false,
        platform,
        arch,
        binaryPath: null,
        socket,
        installHint: getCuaInstallHint(platform),
        error: "cua-driver binary not found on this device."
      };
    }

    try {
      await this.ensureConnected();
      const [permissions, cliVersion] = await Promise.all([
        this.callTool("check_permissions", {}, 15_000).catch(err => ({
          ok: false,
          tool: "check_permissions",
          isError: true,
          text: err instanceof Error ? err.message : String(err),
          images: [],
          durationMs: 0,
          error: err instanceof Error ? err.message : String(err)
        })),
        this.serverInfo?.version ? Promise.resolve(this.serverInfo.version) : this.readCliVersion(binaryPath)
      ]);

      let healthReport: CuaToolCallResult | undefined;
      if (params.includeHealthReport) {
        healthReport = await this.callTool("health_report", {}, 20_000).catch(err => ({
          ok: false,
          tool: "health_report",
          isError: true,
          text: err instanceof Error ? err.message : String(err),
          images: [],
          durationMs: 0,
          error: err instanceof Error ? err.message : String(err)
        }));
      }

      let tools: CuaStatusResult["tools"];
      let toolCount: number | undefined;
      if (params.includeTools) {
        const listed = await this.listTools(15_000);
        toolCount = listed.length;
        if (params.includeActionSchemas) {
          tools = listed.map(t => ({
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            ...(t.inputSchema ? { inputSchema: t.inputSchema } : {})
          }));
        } else {
          tools = listed.map(t => {
            const summary = summarizeActionDescription(t.description);
            return {
              name: t.name,
              ...(summary ? { summary } : {})
            };
          });
        }
      }

      return {
        ok: permissions.ok,
        enabled: true,
        installed: true,
        connected: true,
        platform,
        arch,
        binaryPath: this.activeBinaryPath ?? binaryPath,
        socket,
        serverInfo: this.serverInfo,
        cliVersion,
        permissions,
        ...(healthReport ? { healthReport } : {}),
        ...(toolCount !== undefined ? { toolCount, tools } : {})
      };
    } catch (error) {
      return {
        ok: false,
        enabled: true,
        installed: true,
        connected: false,
        platform,
        arch,
        binaryPath,
        socket,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async listWindows(params: CuaListWindowsParams = {}): Promise<CuaListWindowsResult> {
    const winArgs = compactArgs({
      app: params.app,
      pid: params.pid,
      on_screen_only: params.onScreenOnly,
      session: params.session
    });
    const windows = await this.callTool("list_windows", winArgs, 20_000);
    let apps: CuaToolCallResult | undefined;
    if (params.includeApps) {
      apps = await this.callTool(
        "list_apps",
        compactArgs({ session: params.session }),
        20_000
      );
    }
    const ok = windows.ok && (!apps || apps.ok);
    return {
      ok,
      windows,
      ...(apps ? { apps } : {}),
      ...(!ok ? { error: windows.error || apps?.error } : {})
    };
  }

  async windowState(params: CuaWindowStateParams): Promise<CuaToolCallResult> {
    if (params.includeScreenshot === false && params.includeAccessibilityTree === false) {
      throw new Error("includeScreenshot and includeAccessibilityTree cannot both be false.");
    }
    return this.callTool(
      "get_window_state",
      compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        include_screenshot: params.includeScreenshot,
        include_accessibility_tree: params.includeAccessibilityTree,
        tree_format: params.treeFormat,
        query: params.query,
        since: params.since,
        max_elements: params.maxElements,
        max_depth: params.maxDepth,
        max_image_dimension: params.maxImageDimension,
        session: params.session
      }),
      30_000
    );
  }

  async verifyState(params: CuaVerifyStateParams): Promise<CuaToolCallResult> {
    if (!Array.isArray(params.expect) || params.expect.length === 0 || params.expect.length > 8) {
      throw new Error("expect must contain 1 to 8 predicates.");
    }
    const rpcTimeout = clampTimeout((params.timeoutMs ?? 15_000) + 10_000, 25_000);
    return this.callTool(
      "verify_state",
      compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        expect: params.expect,
        include_screenshot: params.includeScreenshot,
        stable_samples: params.stableSamples,
        timeout_ms: params.timeoutMs,
        session: params.session
      }),
      rpcTimeout
    );
  }

  async click(params: CuaClickParams): Promise<CuaToolCallResult> {
    const tool = params.action ?? "click";
    if (!params.elementToken && (params.x === undefined || params.y === undefined)) {
      throw new Error("Provide either elementToken or both x and y coordinates.");
    }
    const args: Record<string, unknown> = {
      element_token: params.elementToken,
      x: params.x,
      y: params.y,
      delivery_mode: params.deliveryMode,
      session: params.session
    };

    if (tool === "click") {
      if (params.button !== undefined) {
        args.button = params.button;
      }
      // `click` supports structured `target`; never mix with legacy top-level `pid`/`window_id`
      if (params.targetKind === "desktop") {
        args.target = { kind: "desktop", display_id: "primary" };
      } else if (params.pid !== undefined && params.windowId !== undefined) {
        args.target = { kind: "window", pid: params.pid, window_id: params.windowId };
      } else if (params.pid !== undefined) {
        args.pid = params.pid;
      } else {
        throw new Error("Provide pid (with optional windowId) or set targetKind='desktop'.");
      }
    } else {
      // `double_click` and `right_click` have closed schemas accepting `pid` and optional `window_id` (no `target`)
      if (params.pid === undefined) {
        throw new Error(`${tool} requires pid (targetKind='desktop' is only supported with action='click').`);
      }
      args.pid = params.pid;
      if (params.windowId !== undefined) {
        args.window_id = params.windowId;
      }
    }

    return this.callTool(tool, args, 30_000);
  }

  async typeText(params: CuaTypeTextParams): Promise<CuaToolCallResult> {
    if (params.pid === undefined && !params.elementToken) {
      throw new Error("Provide pid or elementToken for background desktop_type.");
    }
    return this.callTool(
      "type_text",
      compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        element_token: params.elementToken,
        text: params.text,
        delivery_mode: params.deliveryMode,
        session: params.session
      }),
      30_000
    );
  }

  async keyPress(params: CuaKeyPressParams): Promise<CuaToolCallResult> {
    if (params.pid === undefined && !params.elementToken) {
      throw new Error("Provide pid or elementToken for background desktop_key_press.");
    }
    const rawKey = params.key.trim().toLowerCase();
    const normKey = rawKey === "enter" ? "return" : rawKey;
    const modifiers = Array.isArray(params.modifiers) ? params.modifiers : [];
    if (modifiers.length > 0) {
      const normMods = modifiers.map(m => {
        const lower = String(m).trim().toLowerCase();
        if (lower === "meta") return "cmd";
        if (lower === "alt") return "option";
        return lower;
      });
      return this.callTool(
        "hotkey",
        compactArgs({
          pid: params.pid,
          window_id: params.windowId,
          element_token: params.elementToken,
          keys: [...normMods, normKey],
          delivery_mode: params.deliveryMode,
          session: params.session
        }),
        30_000
      );
    }
    return this.callTool(
      "press_key",
      compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        element_token: params.elementToken,
        key: normKey,
        delivery_mode: params.deliveryMode,
        session: params.session
      }),
      30_000
    );
  }

  async moveCursor(params: CuaMoveCursorParams): Promise<CuaToolCallResult> {
    const args: Record<string, unknown> = {
      x: params.x,
      y: params.y,
      delivery_mode: params.deliveryMode,
      session: params.session
    };
    if (params.pid !== undefined && params.windowId !== undefined) {
      args.target = { kind: "window", pid: params.pid, window_id: params.windowId };
    } else if (params.pid !== undefined) {
      args.pid = params.pid;
    }
    return this.callTool("move_cursor", compactArgs(args), 30_000);
  }

  async setValue(params: CuaSetValueParams): Promise<CuaToolCallResult> {
    return this.callTool(
      "set_value",
      compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        element_token: params.elementToken,
        value: params.value,
        delivery_mode: params.deliveryMode,
        session: params.session
      }),
      30_000
    );
  }

  async invokeMenu(params: CuaInvokeMenuParams): Promise<CuaToolCallResult> {
    if (!Array.isArray(params.path) || params.path.length === 0 || params.path.length > 16) {
      throw new Error("path must contain 1 to 16 menu labels.");
    }
    return this.callTool(
      "invoke_menu",
      compactArgs({
        pid: params.pid,
        window_id: params.windowId,
        path: params.path,
        delivery_mode: params.deliveryMode,
        session: params.session
      }),
      30_000
    );
  }

  async runSteps(params: CuaRunStepsParams): Promise<CuaToolCallResult> {
    if (!Array.isArray(params.steps) || params.steps.length === 0 || params.steps.length > 64) {
      throw new Error("steps must contain 1 to 64 items.");
    }
    const timeoutMs = clampTimeout(params.timeoutMs, 150_000);
    return this.callTool(
      "run_steps",
      compactArgs({
        steps: params.steps,
        app: params.app,
        window: params.window,
        pid: params.pid,
        window_id: params.windowId,
        delivery_mode: params.deliveryMode,
        foreground_fallback: params.foregroundFallback,
        delay_ms: params.delayMs,
        observe: params.observe,
        session: params.session
      }),
      timeoutMs
    );
  }

  async runScript(params: CuaRunScriptParams): Promise<CuaToolCallResult> {
    if (!params.script || Buffer.byteLength(params.script, "utf8") > 65_536) {
      throw new Error("script must be non-empty and at most 65536 UTF-8 bytes.");
    }
    const scriptTimeout = params.timeoutMs !== undefined
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 1_000), 120_000)
      : undefined;
    const rpcTimeout = clampTimeout((scriptTimeout ?? 30_000) + 30_000, 60_000);
    return this.callTool(
      "run_script",
      compactArgs({
        script: params.script,
        timeout_ms: scriptTimeout,
        max_calls: params.maxCalls,
        session: params.session
      }),
      rpcTimeout
    );
  }

  async rawCall(params: CuaRawCallParams): Promise<CuaToolCallResult> {
    return this.callTool(
      params.tool,
      params.arguments ?? {},
      clampTimeout(params.timeoutMs, 60_000)
    );
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null);
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    if (!child) {
      this.resetProcessState();
      return;
    }

    this.closing = true;
    this.rejectAllPending(new Error("Cua Driver client closed."));

    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    if (!alreadyExited) {
      await new Promise<void>(resolve => {
        let done = false;
        let killEscalationTimer: NodeJS.Timeout | undefined;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceTimer);
          if (killEscalationTimer) clearTimeout(killEscalationTimer);
          child.off("exit", finish);
          resolve();
        };

        child.once("exit", finish);
        try {
          child.stdin.end();
        } catch {}

        const signalChildTree = (sig: NodeJS.Signals) => {
          if (process.platform !== "win32" && child.pid && Number.isInteger(child.pid) && child.pid > 0) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch (err: any) {
              if (err?.code === "ESRCH") return;
            }
          }
          try {
            child.kill(sig);
          } catch {}
        };

        const forceTimer = setTimeout(() => {
          if (process.platform === "win32" && child.pid && Number.isInteger(child.pid) && child.pid > 0) {
            execFile(
              "taskkill",
              ["/pid", String(child.pid), "/t", "/f"],
              { windowsHide: true, timeout: 5_000 },
              () => {
                if (child.exitCode === null && child.signalCode === null) {
                  try { child.kill("SIGKILL"); } catch {}
                }
                finish();
              }
            );
            return;
          }
          signalChildTree("SIGTERM");
          killEscalationTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              signalChildTree("SIGKILL");
            }
            finish();
          }, 300);
          killEscalationTimer.unref();
        }, CLOSE_GRACE_MS);
        forceTimer.unref();
      });
    }

    this.resetProcessState();
    this.closing = false;
  }
}

export const cuaManager = new CuaDriverManager();

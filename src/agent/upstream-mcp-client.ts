import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readDotEnvFile } from "../bootstrap/env.js";
import {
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
  child: ChildProcessWithoutNullStreams;
  nextRpcId: number;
  pending: Map<number, PendingRpc>;
  stdoutBuf: string;
  stderrTail: string;
  lastUsedAtMs: number;
  idleTimeoutMs: number;
  readyPromise: Promise<void>;
  closed: boolean;
}

const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const MIN_IDLE_MS = 30 * 1000;
const MAX_IDLE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const MAX_CALL_TIMEOUT_MS = 180_000;

function hashSpec(spec: StdioMcpSpec): string {
  return createHash("sha256")
    .update(JSON.stringify({ command: spec.command, args: spec.args || [], env: spec.env || {} }))
    .digest("hex");
}

function clampIdleMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_IDLE_MS;
  return Math.max(MIN_IDLE_MS, Math.min(MAX_IDLE_MS, Math.trunc(raw)));
}

function clampCallTimeoutMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CALL_TIMEOUT_MS;
  return Math.max(1_000, Math.min(MAX_CALL_TIMEOUT_MS, Math.trunc(raw)));
}

export class UpstreamMcpManager {
  private readonly sessions = new Map<string, ActiveStdioSession>();
  private readonly pendingSessions = new Map<string, Promise<ActiveStdioSession>>();
  private reaperTimer: NodeJS.Timeout | undefined;

  constructor() {
    this.reaperTimer = setInterval(() => this.reapIdle(), 30_000);
    this.reaperTimer.unref();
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
      }
    } else {
      try {
        session.child.kill();
      } catch {}
    }
    return true;
  }

  closeAll(): void {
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
    const specHash = hashSpec(spec);
    const existing = this.sessions.get(spec.id);
    if (existing && !existing.closed && existing.specHash === specHash) {
      existing.lastUsedAtMs = Date.now();
      await existing.readyPromise;
      return existing;
    }

    const inFlight = this.pendingSessions.get(spec.id);
    if (inFlight) {
      const session = await inFlight;
      if (!session.closed && session.specHash === specHash) {
        session.lastUsedAtMs = Date.now();
        return session;
      }
    }

    const launchPromise = this.spawnSession(spec, specHash);
    this.pendingSessions.set(spec.id, launchPromise);
    try {
      return await launchPromise;
    } finally {
      if (this.pendingSessions.get(spec.id) === launchPromise) {
        this.pendingSessions.delete(spec.id);
      }
    }
  }

  private async spawnSession(spec: StdioMcpSpec, specHash: string): Promise<ActiveStdioSession> {
    const existing = this.sessions.get(spec.id);
    if (existing && !existing.closed && existing.specHash === specHash) {
      existing.lastUsedAtMs = Date.now();
      await existing.readyPromise;
      return existing;
    }
    if (existing) {
      this.closeSession(spec.id, "config changed");
    }

    let { resolved, missingVars } = resolveEnvPlaceholders(spec.env);
    if (missingVars.length > 0) {
      let dotEnv: { file: string; values: Record<string, string> } | undefined;
      try {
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
        ({ resolved, missingVars } = resolveEnvPlaceholders(spec.env, mergedEnv));
      }
    }
    if (missingVars.length > 0) {
      throw new Error(
        `Upstream MCP "${spec.id}" requires environment variable(s) not set on this node: ${missingVars.join(", ")}`
      );
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...resolved };
    const isWin = process.platform === "win32";
    const useWinCmd = isWin && !/[\\/]/.test(spec.command);
    const child = useWinCmd
      ? spawn("cmd.exe", ["/d", "/s", "/c", spec.command, ...(spec.args || [])], {
          stdio: ["pipe", "pipe", "pipe"],
          env: childEnv,
          windowsHide: true
        })
      : spawn(spec.command, spec.args || [], {
          stdio: ["pipe", "pipe", "pipe"],
          env: childEnv,
          detached: !isWin,
          windowsHide: true
        });
    child.stdin.on("error", () => {});

    const session: ActiveStdioSession = {
      id: spec.id,
      specHash,
      child,
      nextRpcId: 1,
      pending: new Map(),
      stdoutBuf: "",
      stderrTail: "",
      lastUsedAtMs: Date.now(),
      idleTimeoutMs: clampIdleMs(spec.idleTimeoutMs),
      readyPromise: Promise.resolve(),
      closed: false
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

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      session.stdoutBuf += chunk;
      let idx: number;
      while ((idx = session.stdoutBuf.indexOf("\n")) >= 0) {
        const line = session.stdoutBuf.slice(0, idx).trim();
        session.stdoutBuf = session.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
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

    child.on("error", err => failSession(`Failed to spawn upstream MCP "${spec.id}": ${err.message}`));
    child.on("exit", (code, signal) =>
      failSession(`Upstream MCP "${spec.id}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})`)
    );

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
      this.closeSession(spec.id, "initialize failed");
      throw err;
    });

    await session.readyPromise;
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

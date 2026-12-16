import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export interface WorkersExtensionManagerOptions {
  root: string;
  port?: number;
  host?: string;
  enabled?: boolean;
  healthCheckIntervalMs?: number;
  discoverPeerIps?: () => Promise<string[]>;
}

const DISABLED_VALUES = new Set(["0", "false", "no", "off"]);

export function isWorkersExtensionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.NOMSOD_WORKERS_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

export function resolveWorkersDashboardScript(root: string): string {
  return path.join(root, "extensions", "gemini-workers", "dashboard.mjs");
}

// Prefer the stable system Node.js binary on Windows so versioned Nomsod MCP Agent.exe paths
// do not trigger a new Windows Defender Firewall prompt on every release.
export function resolveDashboardNodeExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (targetPath: string) => boolean = fs.existsSync,
  execPath: string = process.execPath
): string {
  if (platform === "win32") {
    const programFiles = (env.ProgramFiles || "C:\\Program Files").trim() || "C:\\Program Files";
    const stableNode = path.win32.join(programFiles, "nodejs", "node.exe");
    if (existsSync(stableNode)) {
      return stableNode;
    }
  }
  return execPath;
}

interface LocalHealthProbe {
  healthy: boolean;
  pid?: number;
  scriptPath?: string;
  runtimeVersion?: string;
}

function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readExpectedVersion(root: string): string {
  try {
    return fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
  } catch {
    return "";
  }
}

function probeLocalHealth(port: number, timeoutMs = 2_000): Promise<LocalHealthProbe> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: LocalHealthProbe) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/health",
        timeout: timeoutMs
      },
      res => {
        const healthy = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
        if (!healthy) {
          res.resume();
          finish({ healthy: false });
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes <= 65_536) {
            chunks.push(buf);
          } else {
            overflowed = true;
          }
        });
        res.on("end", () => {
          if (overflowed || chunks.length === 0) {
            finish({ healthy: true });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            finish({
              healthy: true,
              ...(typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
                ? { pid: parsed.pid }
                : {}),
              ...(typeof parsed.scriptPath === "string" && parsed.scriptPath.trim()
                ? { scriptPath: parsed.scriptPath.trim() }
                : {}),
              ...(typeof parsed.runtimeVersion === "string" && parsed.runtimeVersion.trim()
                ? { runtimeVersion: parsed.runtimeVersion.trim() }
                : {})
            });
          } catch {
            finish({ healthy: true });
          }
        });
        res.on("error", () => finish({ healthy: true }));
      }
    );
    req.once("timeout", () => {
      req.destroy();
      finish({ healthy: false });
    });
    req.once("error", () => finish({ healthy: false }));
  });
}

async function stopStaleExternalDashboard(pid: number, port: number, timeoutMs = 3_000): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, "SIGTERM");
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ESRCH") {
      return false;
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeLocalHealth(port, 500);
    if (!probe.healthy) return true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return !(await probeLocalHealth(port, 500)).healthy;
}

export class WorkersExtensionManager {
  private readonly root: string;
  private readonly port: number;
  private readonly host: string;
  private readonly enabled: boolean;
  private readonly healthCheckIntervalMs: number;
  private readonly discoverPeerIps?: () => Promise<string[]>;

  private child: ChildProcess | null = null;
  private stopping = false;
  private started = false;
  private restartAttempt = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private monitorTimer: NodeJS.Timeout | undefined;
  private ensureInFlight = false;
  private externalAdoptedLogged = false;

  constructor(options: WorkersExtensionManagerOptions) {
    this.root = path.resolve(options.root);
    this.port =
      options.port ||
      Number(process.env.NOMSOD_WORKERS_DASHBOARD_PORT || process.env.NOMSOD_WORKERS_UI_PORT || 8771) ||
      8771;
    this.host = options.host || process.env.NOMSOD_WORKERS_DASHBOARD_HOST || "0.0.0.0";
    this.enabled = options.enabled ?? isWorkersExtensionEnabled();
    this.healthCheckIntervalMs = Math.max(10_000, options.healthCheckIntervalMs ?? 30_000);
    this.discoverPeerIps = options.discoverPeerIps;
  }

  get scriptPath(): string {
    return resolveWorkersDashboardScript(this.root);
  }

  get isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  start(): void {
    if (this.started || this.stopping) return;
    if (!this.enabled) {
      console.log("[workers-ext] disabled via NOMSOD_WORKERS_ENABLED");
      return;
    }
    if (!fs.existsSync(this.scriptPath)) {
      return;
    }
    this.started = true;
    void this.ensureRunning();
    this.monitorTimer = setInterval(() => {
      if (!this.stopping && !this.isRunning && !this.restartTimer) {
        void this.ensureRunning();
      }
    }, this.healthCheckIntervalMs);
    this.monitorTimer.unref();
  }

  private async resolvePeerUrlsEnv(): Promise<string> {
    const existing = (process.env.NOMSOD_WORKERS_PEERS || "").trim();
    const urls = new Set<string>(
      existing
        .split(/[;,\s]+/)
        .map(v => v.trim())
        .filter(Boolean)
    );
    if (this.discoverPeerIps) {
      try {
        const ips = await this.discoverPeerIps();
        for (const ip of ips) {
          const clean = ip.trim();
          if (clean) urls.add(`http://${clean}:${this.port}`);
        }
      } catch {
        // Tailscale discovery is best-effort
      }
    }
    return Array.from(urls).join(",");
  }

  private async ensureRunning(): Promise<void> {
    if (this.stopping || this.ensureInFlight || this.isRunning) return;
    if (!fs.existsSync(this.scriptPath)) return;
    this.ensureInFlight = true;
    try {
      const health = await probeLocalHealth(this.port);
      if (health.healthy) {
        const expectedVersion = readExpectedVersion(this.root);
        const pathMismatch =
          Boolean(health.scriptPath) && normalizeFsPath(health.scriptPath!) !== normalizeFsPath(this.scriptPath);
        const versionMismatch =
          Boolean(expectedVersion) && Boolean(health.runtimeVersion) && health.runtimeVersion !== expectedVersion;
        if ((pathMismatch || versionMismatch) && health.pid) {
          const reason = pathMismatch
            ? `script path mismatch (${health.scriptPath} != ${this.scriptPath})`
            : `version mismatch (${health.runtimeVersion} != ${expectedVersion})`;
          console.log(`[workers-ext] replacing stale dashboard (pid ${health.pid}) on :${this.port} due to ${reason}`);
          const stopped = await stopStaleExternalDashboard(health.pid, this.port);
          if (!stopped) {
            console.warn(`[workers-ext] stale dashboard (pid ${health.pid}) did not exit in time; will retry on next check`);
            return;
          }
          if (this.stopping) return;
        } else {
          if (!this.externalAdoptedLogged) {
            this.externalAdoptedLogged = true;
            console.log(`[workers-ext] Gemini Workers Dashboard already healthy on :${this.port}; monitoring`);
          }
          this.restartAttempt = 0;
          return;
        }
      }
      this.externalAdoptedLogged = false;
      const peerUrls = await this.resolvePeerUrlsEnv();
      if (this.stopping) return;

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NOMSOD_WORKERS_DASHBOARD_PORT: String(this.port),
        NOMSOD_WORKERS_DASHBOARD_HOST: this.host
      };
      if (peerUrls) {
        env.NOMSOD_WORKERS_PEERS = peerUrls;
      }

      const child = spawn(resolveDashboardNodeExecutable(), [this.scriptPath], {
        cwd: this.root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      this.child = child;
      this.restartAttempt = 0;
      console.log(`[workers-ext] started Gemini Workers Dashboard (pid ${child.pid ?? "?"}) on ${this.host}:${this.port}`);

      child.stdout?.on("data", chunk => {
        const line = chunk.toString("utf8").trim();
        if (line) console.log(`[workers-ext] ${line}`);
      });
      child.stderr?.on("data", chunk => {
        const line = chunk.toString("utf8").trim();
        if (line) console.warn(`[workers-ext] ${line}`);
      });
      child.once("error", err => {
        console.warn(`[workers-ext] spawn error: ${err.message}`);
      });
      child.once("exit", (code, signal) => {
        if (this.child === child) {
          this.child = null;
        }
        if (this.stopping) return;
        this.restartAttempt += 1;
        const delayMs = Math.min(30_000, 3_000 * Math.pow(2, Math.min(this.restartAttempt - 1, 4)));
        console.warn(
          `[workers-ext] dashboard exited (code=${code ?? "null"}, signal=${signal ?? "null"}); restarting in ${Math.round(delayMs / 1000)}s`
        );
        this.restartTimer = setTimeout(() => {
          this.restartTimer = undefined;
          void this.ensureRunning();
        }, delayMs);
        this.restartTimer.unref();
      });
    } finally {
      this.ensureInFlight = false;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = undefined;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.killed) {
      return;
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 2_500);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

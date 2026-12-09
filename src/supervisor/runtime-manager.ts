import { spawn, type ChildProcess } from "node:child_process";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { RuntimeRelease } from "./release-manager.js";
import { ReleaseManager } from "./release-manager.js";

interface ManagedRuntime extends RuntimeRelease {
  port: number;
  process: ChildProcess;
  inFlight: number;
  draining: boolean;
  plannedStop: boolean;
}

export class RuntimeManager {
  private active?: ManagedRuntime;
  private readonly draining = new Map<string, ManagedRuntime>();
  private reloadPromise?: Promise<any>;
  private restarting = false;
  private shuttingDown = false;

  constructor(
    private readonly root: string,
    private readonly controlPort: number,
    private readonly controlKey: string,
    private readonly runtimePorts: [number, number],
    private readonly releaseManager: ReleaseManager,
    private readonly drainTimeoutMs = 300_000
  ) {}

  private restartTimer?: NodeJS.Timeout;

  private summary(runtime: ManagedRuntime | undefined) {
    if (!runtime) return null;
    return {
      id: runtime.id,
      port: runtime.port,
      pid: runtime.process.pid ?? null,
      createdAt: runtime.createdAt,
      inFlight: runtime.inFlight,
      draining: runtime.draining,
      alive: runtime.process.exitCode === null && !runtime.process.killed
    };
  }

  status() {
    return {
      active: this.summary(this.active),
      draining: [...this.draining.values()].map(runtime => this.summary(runtime)),
      reloadInProgress: !!this.reloadPromise
    };
  }

  private startRuntime(release: RuntimeRelease, runtimePort: number): ManagedRuntime {
    const gatewayExecutable =
      process.env.NOMSOD_GATEWAY_EXECUTABLE?.trim() || process.execPath;

    const proc = spawn(
      gatewayExecutable,
      [release.main],
      {
        cwd: this.root,
        windowsHide: true,
        env: {
          ...process.env,
          NOMSOD_INTERNAL_PORT: String(runtimePort),
          NOMSOD_CONTROL_URL: `http://127.0.0.1:${this.controlPort}`,
          NOMSOD_CONTROL_KEY: this.controlKey
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"]
      }
    );

    const runtime: ManagedRuntime = {
      ...release,
      port: runtimePort,
      process: proc,
      inFlight: 0,
      draining: false,
      plannedStop: false
    };

    proc.stdout?.on("data", chunk => process.stdout.write(`[runtime:${release.id}] ${chunk.toString("utf8")}`));
    proc.stderr?.on("data", chunk => process.stderr.write(`[runtime:${release.id}] ${chunk.toString("utf8")}`));
    proc.on("error", err => {
      console.error(`[supervisor] runtime ${release.id} process error: ${err.message}`);
    });

    proc.on("exit", (code, signal) => {
      if (runtime.plannedStop || this.shuttingDown) {
        console.log(`[supervisor] runtime ${release.id} stopped (planned) code=${code} signal=${signal || "-"}`);
        return;
      }
      console.warn(`[supervisor] runtime ${release.id} exited code=${code} signal=${signal || "-"}`);
      if (this.active?.id !== runtime.id) return;

      this.active = undefined;
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        void this.restartLastGood(release, runtimePort);
      }, 1_000);
      this.restartTimer.unref();
    });

    return runtime;
  }

  private async restartLastGood(release: RuntimeRelease, port: number): Promise<void> {
    if (this.shuttingDown || this.active || this.restarting || this.reloadPromise) return;
    this.restarting = true;
    const backoffMs = [0, 2_000, 5_000, 10_000, 20_000];
    try {
      for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
        if (this.shuttingDown || this.active || this.reloadPromise) return;
        const delay = backoffMs[attempt];
        if (delay > 0) {
          await new Promise(resolve => {
            const t = setTimeout(resolve, delay);
            t.unref();
          });
          if (this.shuttingDown || this.active || this.reloadPromise) return;
        }

        console.warn(`[supervisor] restarting last-good runtime ${release.id} (attempt ${attempt + 1}/${backoffMs.length})`);
        const restarted = this.startRuntime(release, port);

        if (await this.waitHealthy(restarted, 15_000)) {
          if (this.shuttingDown || this.active || this.reloadPromise) {
            restarted.plannedStop = true;
            try { restarted.process.kill("SIGKILL"); } catch {}
            return;
          }
          this.active = restarted;
          console.log(`[supervisor] runtime ${release.id} recovered`);
          return;
        }

        restarted.plannedStop = true;
        try { restarted.process.kill("SIGKILL"); } catch {}
      }
      console.error("[supervisor] runtime recovery failed after bounded retries; public gateway remains online");
    } finally {
      this.restarting = false;
    }
  }

  private async waitHealthy(runtime: ManagedRuntime, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (runtime.process.exitCode !== null) return false;
      try {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/health`, {
          signal: AbortSignal.timeout(1_000)
        });
        if (response.ok) {
          const body = await response.json() as any;
          if (
            body?.ok === true &&
            (typeof body?.pid !== "number" || runtime.process.pid == null || body.pid === runtime.process.pid)
          ) {
            return true;
          }
        }
      } catch {}

      await new Promise(resolve => setTimeout(resolve, 250));
    }

    return false;
  }

  private async clearDrainingOnPort(port: number): Promise<void> {
    const victims = [...this.draining.values()].filter(rt => rt.port === port);
    if (victims.length === 0) return;

    await Promise.all(
      victims.map(async rt => {
        rt.plannedStop = true;
        this.draining.delete(rt.id);
        if (rt.process.exitCode !== null) return;
        try { rt.process.kill("SIGTERM"); } catch {}
        const exited = await new Promise<boolean>(resolve => {
          let done = false;
          const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(ok);
          };
          rt.process.once("exit", () => finish(true));
          const timer = setTimeout(() => finish(false), 2_000);
          timer.unref();
        });
        if (!exited && rt.process.exitCode === null) {
          try { rt.process.kill("SIGKILL"); } catch {}
        }
      })
    );
  }

  private drainAndStop(runtime: ManagedRuntime): void {
    runtime.draining = true;
    this.draining.set(runtime.id, runtime);
    const deadline = Date.now() + this.drainTimeoutMs;

    const check = () => {
      if (runtime.inFlight <= 0 || runtime.process.exitCode !== null || Date.now() >= deadline || this.shuttingDown) {
        runtime.plannedStop = true;
        if (runtime.process.exitCode === null) {
          try { runtime.process.kill("SIGTERM"); } catch {}

          setTimeout(() => {
            if (runtime.process.exitCode === null) {
              try { runtime.process.kill("SIGKILL"); } catch {}
            }
          }, 5_000).unref();
        }

        this.draining.delete(runtime.id);
        return;
      }

      setTimeout(check, 500).unref();
    };

    setTimeout(check, 500).unref();
  }

  async initialize(): Promise<void> {
    await this.releaseManager.initialize();

    let release = await this.releaseManager.getLastGood();
    if (!release) {
      const checked = await this.releaseManager.runTypecheck();
      if (!checked.ok) {
        throw new Error("Initial runtime typecheck failed:\n" + checked.stderr.slice(-8_000));
      }
      release = await this.releaseManager.createSnapshot();
    }

    let runtime = this.startRuntime(release, this.runtimePorts[0]);

    if (!(await this.waitHealthy(runtime, 20_000))) {
      runtime.plannedStop = true;
      try { runtime.process.kill("SIGKILL"); } catch {}

      console.warn("[supervisor] last-good runtime failed; trying current workspace");
      const checked = await this.releaseManager.runTypecheck();
      if (!checked.ok) throw new Error("Workspace typecheck failed and last-good runtime could not start.");

      release = await this.releaseManager.createSnapshot();
      runtime = this.startRuntime(release, this.runtimePorts[0]);

      if (!(await this.waitHealthy(runtime, 20_000))) {
        runtime.plannedStop = true;
        try { runtime.process.kill("SIGKILL"); } catch {}
        throw new Error("No healthy runtime could be started.");
      }
    }

    this.active = runtime;
    await this.releaseManager.markLastGood(release);
    console.log(`[supervisor] active runtime ${runtime.id} pid=${runtime.process.pid}`);
  }

  async reload(): Promise<any> {
    if (this.reloadPromise) return this.reloadPromise;

    this.reloadPromise = (async () => {
      console.log("[supervisor] runtime reload requested; running typecheck");
      const checked = await this.releaseManager.runTypecheck();

      if (!checked.ok) {
        return {
          ok: false,
          switched: false,
          stage: "typecheck",
          active: this.summary(this.active),
          stdout: checked.stdout.slice(-8_000),
          stderr: checked.stderr.slice(-8_000)
        };
      }

      const candidateRelease = await this.releaseManager.createSnapshot();
      const candidatePort = this.active?.port === this.runtimePorts[0]
        ? this.runtimePorts[1]
        : this.runtimePorts[0];
      await this.clearDrainingOnPort(candidatePort);
      const candidate = this.startRuntime(candidateRelease, candidatePort);

      if (!(await this.waitHealthy(candidate, 20_000))) {
        candidate.plannedStop = true;
        try { candidate.process.kill("SIGKILL"); } catch {}

        return {
          ok: false,
          switched: false,
          stage: "candidate-health",
          candidate: candidateRelease.id,
          active: this.summary(this.active)
        };
      }

      const previous = this.active;
      this.active = candidate;
      try {
        await this.releaseManager.markLastGood(candidateRelease, previous);
      } finally {
        if (previous) this.drainAndStop(previous);
      }

      console.log(`[supervisor] cut-over complete: ${previous?.id || "none"} -> ${candidate.id}`);

      return {
        ok: true,
        switched: true,
        previous: this.summary(previous),
        active: this.summary(candidate),
        rollbackAvailable: !!previous
      };
    })();

    try {
      return await this.reloadPromise;
    } finally {
      this.reloadPromise = undefined;
    }
  }

  async rollback(): Promise<any> {
    if (this.reloadPromise) return this.reloadPromise;

    this.reloadPromise = (async () => {
      const target = await this.releaseManager.getPreviousGood();
      if (!target) {
        return {
          ok: false,
          switched: false,
          stage: "no-rollback-release",
          active: this.summary(this.active)
        };
      }

      if (this.active?.id === target.id) {
        return {
          ok: true,
          switched: false,
          stage: "already-active",
          active: this.summary(this.active)
        };
      }

      const candidatePort = this.active?.port === this.runtimePorts[0]
        ? this.runtimePorts[1]
        : this.runtimePorts[0];
      await this.clearDrainingOnPort(candidatePort);
      const candidate = this.startRuntime(target, candidatePort);

      if (!(await this.waitHealthy(candidate, 20_000))) {
        candidate.plannedStop = true;
        try { candidate.process.kill("SIGKILL"); } catch {}

        return {
          ok: false,
          switched: false,
          stage: "rollback-health",
          target: target.id,
          active: this.summary(this.active)
        };
      }

      const previous = this.active;
      this.active = candidate;
      try {
        await this.releaseManager.markLastGood(target, previous);
      } finally {
        if (previous) this.drainAndStop(previous);
      }

      console.log(`[supervisor] rollback complete: ${previous?.id || "none"} -> ${candidate.id}`);

      return {
        ok: true,
        switched: true,
        previous: this.summary(previous),
        active: this.summary(candidate)
      };
    })();

    try {
      return await this.reloadPromise;
    } finally {
      this.reloadPromise = undefined;
    }
  }

  proxy(req: IncomingMessage, res: ServerResponse): void {
    const runtime = this.active;

    if (!runtime) {
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({
        error: "runtime_unavailable",
        message: "Nomsod supervisor is online but no healthy runtime is active."
      }));
      return;
    }

    runtime.inFlight += 1;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      runtime.inFlight = Math.max(0, runtime.inFlight - 1);
    };

    const headers = { ...req.headers };
    delete headers.host;
    delete headers.authorization;

    const upstream = http.request({
      hostname: "127.0.0.1",
      port: runtime.port,
      path: req.url,
      method: req.method,
      headers: {
        ...headers,
        host: `127.0.0.1:${runtime.port}`
      }
    }, upstreamRes => {
      const contentType = String(upstreamRes.headers["content-type"] || "");
      const isSse = contentType.includes("text/event-stream");

      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);

      let sseTimer: NodeJS.Timeout | undefined = undefined;
      let sseAtBoundary = true;
      let sseTail = "";

      if (isSse) {
        const resetSseTimer = () => {
          if (sseTimer) {
            clearTimeout(sseTimer);
            sseTimer = undefined;
          }
          if (!finished) {
            sseTimer = setTimeout(() => {
              if (!finished && !res.writableEnded && !res.destroyed) {
                if (sseAtBoundary) {
                  try {
                    res.write(": ping\n\n");
                  } catch {
                    return;
                  }
                }
                resetSseTimer();
              }
            }, 15_000);
            if (typeof sseTimer.unref === "function") {
              sseTimer.unref();
            }
          }
        };
        resetSseTimer();

        upstreamRes.on("data", chunk => {
          const text = Buffer.isBuffer(chunk) ? chunk.toString("latin1") : String(chunk);
          sseTail = (sseTail + text).slice(-4);
          sseAtBoundary = sseTail.endsWith("\n\n") || sseTail.endsWith("\r\n\r\n");
          resetSseTimer();
        });

        const clearSseTimer = () => {
          if (sseTimer) {
            clearTimeout(sseTimer);
            sseTimer = undefined;
          }
        };

        upstreamRes.on("end", clearSseTimer);
        upstreamRes.on("close", clearSseTimer);
        upstreamRes.on("error", clearSseTimer);
        res.on("finish", clearSseTimer);
        res.on("close", clearSseTimer);
      }

      upstreamRes.on("error", err => {
        finish();
        if (!res.destroyed) res.destroy(err);
      });
      upstreamRes.pipe(res);
      upstreamRes.on("end", finish);
      upstreamRes.on("close", finish);
    });

    upstream.on("error", error => {
      finish();
      console.warn(`[supervisor] runtime proxy error: ${error.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "runtime_proxy_error" }));
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy(error);
      }
    });

    const abortUpstream = () => {
      finish();
      if (!upstream.destroyed) upstream.destroy();
    };

    req.on("aborted", abortUpstream);
    req.on("error", abortUpstream);
    res.on("finish", finish);
    res.on("close", () => {
      if (!res.writableEnded) abortUpstream();
      else finish();
    });
    req.pipe(upstream);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }

    const targets = [this.active, ...this.draining.values()].filter(
      (r): r is ManagedRuntime => Boolean(r)
    );
    const waiters = targets.map(runtime => {
      runtime.plannedStop = true;
      if (runtime.process.exitCode !== null) return Promise.resolve();
      return new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { runtime.process.kill("SIGKILL"); } catch {}
          resolve();
        }, 3_000);
        timer.unref();
        runtime.process.once("exit", done);
        try { runtime.process.kill("SIGTERM"); } catch { done(); }
      });
    });
    await Promise.all(waiters);
  }
}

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
  stopping?: boolean;
}

export class RuntimeManager {
  private active?: ManagedRuntime;
  private readonly draining = new Map<string, ManagedRuntime>();
  private readonly candidates = new Set<ManagedRuntime>();
  private reloadPromise?: Promise<Record<string, unknown>>;
  private activeOp: "reload" | "rollback" | null = null;
  private restartPromise?: Promise<void>;
  private restartAbort?: () => void;
  private lastGoodRelease?: RuntimeRelease;
  private lastGoodPort?: number;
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
      this.lastGoodRelease = release;
      this.lastGoodPort = runtimePort;
      this.scheduleRestartLastGood(release, runtimePort, 1_000);
    });

    return runtime;
  }

  private scheduleRestartLastGood(
    release: RuntimeRelease,
    port: number,
    delayMs = 1_000
  ): void {
    if (this.shuttingDown || this.active || this.reloadPromise || this.restartPromise) return;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.restartLastGood(release, port);
    }, delayMs);
    this.restartTimer.unref();
  }

  private async recoverIfStranded(): Promise<void> {
    if (this.shuttingDown || this.active || this.reloadPromise || this.restartPromise) return;
    const release =
      this.lastGoodRelease ?? (await this.releaseManager.getLastGood().catch(() => null));
    if (!release || this.shuttingDown || this.active || this.reloadPromise || this.restartPromise) {
      return;
    }
    this.scheduleRestartLastGood(release, this.lastGoodPort ?? this.runtimePorts[0], 0);
  }

  private cancelPendingRestart(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    if (this.restartAbort) {
      const abort = this.restartAbort;
      this.restartAbort = undefined;
      abort();
    }
  }

  private async restartLastGood(release: RuntimeRelease, port: number): Promise<void> {
    if (this.shuttingDown || this.active || this.restarting || this.reloadPromise) return;
    this.restarting = true;
    const backoffMs = [0, 2_000, 5_000, 10_000, 20_000];
    let run!: Promise<void>;
    run = (async () => {
      try {
        for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
          if (this.shuttingDown || this.active || this.reloadPromise) return;
          const delay = backoffMs[attempt];
          if (delay > 0) {
            await new Promise<void>(resolve => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(t);
                if (this.restartAbort === finish) this.restartAbort = undefined;
                resolve();
              };
              this.restartAbort = finish;
              const t = setTimeout(finish, delay);
              t.unref();
            });
            if (this.shuttingDown || this.active || this.reloadPromise) return;
          }

          console.warn(`[supervisor] restarting last-good runtime ${release.id} (attempt ${attempt + 1}/${backoffMs.length})`);
          const restarted = this.startRuntime(release, port);
          this.candidates.add(restarted);

          const healthy = await this.waitHealthy(
            restarted,
            15_000,
            () => Boolean(this.active || this.reloadPromise)
          );
          if (healthy) {
            if (this.shuttingDown || this.active || this.reloadPromise) {
              restarted.plannedStop = true;
              this.candidates.delete(restarted);
              try { restarted.process.kill("SIGKILL"); } catch {}
              await this.waitForExit(restarted, 2_000);
              return;
            }
            this.candidates.delete(restarted);
            this.active = restarted;
            this.lastGoodRelease = release;
            this.lastGoodPort = port;
            console.log(`[supervisor] runtime ${release.id} recovered`);
            return;
          }

          restarted.plannedStop = true;
          this.candidates.delete(restarted);
          try { restarted.process.kill("SIGKILL"); } catch {}
          await this.waitForExit(restarted, 2_000);
        }
        console.error("[supervisor] runtime recovery failed after bounded retries; public gateway remains online");
      } finally {
        this.restarting = false;
        this.restartAbort = undefined;
        if (this.restartPromise === run) {
          this.restartPromise = undefined;
        }
      }
    })();
    this.restartPromise = run;
    await run;
  }

  private async waitHealthy(
    runtime: ManagedRuntime,
    timeoutMs: number,
    shouldAbort?: () => boolean
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (this.shuttingDown || shouldAbort?.()) return false;
      if (runtime.process.exitCode !== null) return false;
      try {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/health`, {
          signal: AbortSignal.timeout(1_000)
        });
        if (response.ok) {
          const body = (await response.json()) as { ok?: unknown; pid?: unknown };
          if (
            body?.ok === true &&
            (typeof body?.pid !== "number" || runtime.process.pid == null || body.pid === runtime.process.pid)
          ) {
            return true;
          }
        }
      } catch {}

      if (this.shuttingDown || shouldAbort?.()) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }

    return false;
  }

  private waitForExit(runtime: ManagedRuntime, timeoutMs = 2_000): Promise<boolean> {
    if (runtime.process.exitCode !== null || runtime.process.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        runtime.process.off("exit", onExit);
        resolve(ok);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
      runtime.process.once("exit", onExit);
    });
  }

  private disconnectIpc(proc: ChildProcess): void {
    if (proc.connected && typeof proc.disconnect === "function") {
      try { proc.disconnect(); } catch {}
    }
  }

  private async clearDrainingOnPort(port: number): Promise<void> {
    const victims = [...this.draining.values()].filter(rt => rt.port === port);
    if (victims.length === 0) return;

    await Promise.all(
      victims.map(async rt => {
        rt.plannedStop = true;
        if (rt.process.exitCode !== null || rt.process.signalCode !== null) {
          this.draining.delete(rt.id);
          return;
        }
        if (!rt.stopping) {
          rt.stopping = true;
          this.disconnectIpc(rt.process);
          try { rt.process.kill("SIGTERM"); } catch {}
        }
        const exited = await this.waitForExit(rt, 2_000);
        if (!exited && rt.process.exitCode === null && rt.process.signalCode === null) {
          try { rt.process.kill("SIGKILL"); } catch {}
          await this.waitForExit(rt, 2_000);
        }
        this.draining.delete(rt.id);
      })
    );
  }

  private drainAndStop(runtime: ManagedRuntime): void {
    runtime.draining = true;
    if (runtime.process.exitCode !== null || runtime.process.signalCode !== null) {
      this.draining.delete(runtime.id);
      return;
    }
    this.draining.set(runtime.id, runtime);
    const deadline = Date.now() + this.drainTimeoutMs;
    let checkTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanupOnExit = () => {
      if (checkTimer) {
        clearTimeout(checkTimer);
        checkTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      this.draining.delete(runtime.id);
    };

    runtime.process.once("exit", cleanupOnExit);

    const check = () => {
      checkTimer = undefined;
      if (runtime.process.exitCode !== null || runtime.process.signalCode !== null) {
        runtime.process.off("exit", cleanupOnExit);
        cleanupOnExit();
        return;
      }
      if (runtime.stopping) {
        return;
      }
      if (runtime.inFlight <= 0 || Date.now() >= deadline || this.shuttingDown) {
        runtime.plannedStop = true;
        runtime.stopping = true;
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (runtime.process.exitCode === null && runtime.process.signalCode === null) {
            try { runtime.process.kill("SIGKILL"); } catch {}
          }
        }, 5_000);
        killTimer.unref?.();

        try {
          this.disconnectIpc(runtime.process);
          runtime.process.kill("SIGTERM");
        } catch {
          runtime.process.off("exit", cleanupOnExit);
          cleanupOnExit();
        }
        return;
      }

      checkTimer = setTimeout(check, 500);
      checkTimer.unref?.();
    };

    checkTimer = setTimeout(check, 500);
    checkTimer.unref?.();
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
    this.candidates.add(runtime);

    if (!(await this.waitHealthy(runtime, 20_000))) {
      runtime.plannedStop = true;
      this.candidates.delete(runtime);
      try { runtime.process.kill("SIGKILL"); } catch {}
      await this.waitForExit(runtime, 2_000);

      console.warn("[supervisor] last-good runtime failed; trying current workspace");
      const checked = await this.releaseManager.runTypecheck();
      if (!checked.ok) throw new Error("Workspace typecheck failed and last-good runtime could not start.");

      release = await this.releaseManager.createSnapshot();
      runtime = this.startRuntime(release, this.runtimePorts[0]);
      this.candidates.add(runtime);

      if (!(await this.waitHealthy(runtime, 20_000))) {
        runtime.plannedStop = true;
        this.candidates.delete(runtime);
        try { runtime.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(runtime, 2_000);
        throw new Error("No healthy runtime could be started.");
      }
    }

    this.candidates.delete(runtime);
    if (this.shuttingDown) {
      runtime.plannedStop = true;
      try { runtime.process.kill("SIGKILL"); } catch {}
      await this.waitForExit(runtime, 2_000);
      return;
    }
    this.active = runtime;
    this.lastGoodRelease = release;
    this.lastGoodPort = runtime.port;
    await this.releaseManager.markLastGood(release);
    console.log(`[supervisor] active runtime ${runtime.id} pid=${runtime.process.pid}`);
  }

  async reload(): Promise<Record<string, unknown>> {
    if (this.shuttingDown) {
      return {
        ok: false,
        switched: false,
        stage: "shutting-down",
        active: this.summary(this.active)
      };
    }
    if (this.reloadPromise) {
      if (this.activeOp === "reload") return this.reloadPromise;
      return {
        ok: false,
        switched: false,
        stage: "operation-in-progress",
        error: `Cannot start reload while ${this.activeOp ?? "another operation"} is already in progress.`,
        active: this.summary(this.active)
      };
    }

    this.activeOp = "reload";
    this.reloadPromise = (async () => {
      this.cancelPendingRestart();
      if (this.restartPromise) {
        await this.restartPromise.catch(() => undefined);
      }
      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      console.log("[supervisor] runtime reload requested; running typecheck");
      const checked = await this.releaseManager.runTypecheck();

      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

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
      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      const candidatePort = this.active?.port === this.runtimePorts[0]
        ? this.runtimePorts[1]
        : this.runtimePorts[0];
      await this.clearDrainingOnPort(candidatePort);
      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      const candidate = this.startRuntime(candidateRelease, candidatePort);
      this.candidates.add(candidate);

      if (!(await this.waitHealthy(candidate, 20_000))) {
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);

        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "candidate-health",
          candidate: candidateRelease.id,
          active: this.summary(this.active)
        };
      }

      if (this.shuttingDown) {
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      const previous = this.active;
      try {
        await this.releaseManager.markLastGood(candidateRelease, previous);
      } catch (err) {
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);
        throw err;
      }

      if (this.shuttingDown || candidate.process.exitCode !== null || candidate.process.killed) {
        if (previous) {
          await this.releaseManager.markLastGood(previous).catch(() => {});
        }
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);
        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "candidate-exited",
          candidate: candidateRelease.id,
          active: this.summary(this.active)
        };
      }

      this.candidates.delete(candidate);
      this.active = candidate;
      this.lastGoodRelease = candidateRelease;
      this.lastGoodPort = candidate.port;
      if (previous) this.drainAndStop(previous);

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
      this.activeOp = null;
      if (!this.active && !this.shuttingDown) {
        void this.recoverIfStranded();
      }
    }
  }

  async rollback(): Promise<Record<string, unknown>> {
    if (this.shuttingDown) {
      return {
        ok: false,
        switched: false,
        stage: "shutting-down",
        active: this.summary(this.active)
      };
    }
    if (this.reloadPromise) {
      if (this.activeOp === "rollback") return this.reloadPromise;
      return {
        ok: false,
        switched: false,
        stage: "operation-in-progress",
        error: `Cannot start rollback while ${this.activeOp ?? "another operation"} is already in progress.`,
        active: this.summary(this.active)
      };
    }

    this.activeOp = "rollback";
    this.reloadPromise = (async () => {
      this.cancelPendingRestart();
      if (this.restartPromise) {
        await this.restartPromise.catch(() => undefined);
      }
      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      const target = await this.releaseManager.getPreviousGood();
      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }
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
      if (this.shuttingDown) {
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      const candidate = this.startRuntime(target, candidatePort);
      this.candidates.add(candidate);

      if (!(await this.waitHealthy(candidate, 20_000))) {
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);

        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "rollback-health",
          target: target.id,
          active: this.summary(this.active)
        };
      }

      if (this.shuttingDown) {
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);
        return {
          ok: false,
          switched: false,
          stage: "shutting-down",
          active: this.summary(this.active)
        };
      }

      const previous = this.active;
      try {
        await this.releaseManager.markLastGood(target, previous);
      } catch (err) {
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);
        throw err;
      }

      if (this.shuttingDown || candidate.process.exitCode !== null || candidate.process.killed) {
        if (previous) {
          await this.releaseManager.markLastGood(previous).catch(() => {});
        }
        candidate.plannedStop = true;
        this.candidates.delete(candidate);
        try { candidate.process.kill("SIGKILL"); } catch {}
        await this.waitForExit(candidate, 2_000);
        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "rollback-exited",
          target: target.id,
          active: this.summary(this.active)
        };
      }

      this.candidates.delete(candidate);
      this.active = candidate;
      this.lastGoodRelease = target;
      this.lastGoodPort = candidate.port;
      if (previous) this.drainAndStop(previous);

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
      this.activeOp = null;
      if (!this.active && !this.shuttingDown) {
        void this.recoverIfStranded();
      }
    }
  }

  notifyCheckpointReset(payload: {
    scopeKeys?: string[];
    accountEmails?: string[];
    resetAtMs?: number;
  }): void {
    const runtime = this.active;
    if (!runtime) return;
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: runtime.port,
        path: "/internal/checkpoint-nudge/reset",
        method: "POST",
        headers: {
          host: `127.0.0.1:${runtime.port}`,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.byteLength),
          "x-nomsod-runtime-key": this.controlKey
        },
        timeout: 1_500
      },
      res => {
        res.resume();
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => {});
    req.end(body);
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
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "x-nomsod-runtime-key") {
        delete headers[key];
      }
    }

    const upstream = http.request({
      hostname: "127.0.0.1",
      port: runtime.port,
      path: req.url,
      method: req.method,
      headers: {
        ...headers,
        host: `127.0.0.1:${runtime.port}`,
        "x-nomsod-runtime-key": this.controlKey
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
        upstreamRes.on("aborted", clearSseTimer);
        upstreamRes.on("close", clearSseTimer);
        upstreamRes.on("error", clearSseTimer);
        res.on("finish", clearSseTimer);
        res.on("close", clearSseTimer);
      }

      upstreamRes.on("error", err => {
        finish();
        if (!res.destroyed) res.destroy(err);
      });
      upstreamRes.on("aborted", () => {
        finish();
        if (!res.writableEnded && !res.destroyed) {
          res.destroy(new Error("Upstream runtime response aborted mid-stream."));
        }
      });
      upstreamRes.pipe(res);
      upstreamRes.on("end", finish);
      upstreamRes.on("close", () => {
        finish();
        if (!upstreamRes.complete && !res.writableEnded && !res.destroyed) {
          res.destroy(new Error("Upstream runtime response closed prematurely."));
        }
      });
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
    this.cancelPendingRestart();
    this.releaseManager.cancelActiveProcesses?.();

    const targets = Array.from(
      new Set<ManagedRuntime>(
        [this.active, ...this.draining.values(), ...this.candidates.values()].filter(
          (r): r is ManagedRuntime => Boolean(r)
        )
      )
    );
    this.candidates.clear();
    const waiters = targets.map(runtime => {
      runtime.plannedStop = true;
      if (runtime.process.exitCode !== null || runtime.process.signalCode !== null) {
        this.draining.delete(runtime.id);
        return Promise.resolve();
      }
      return new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          this.draining.delete(runtime.id);
          resolve();
        };
        const timer = setTimeout(() => {
          try { runtime.process.kill("SIGKILL"); } catch {}
          this.draining.delete(runtime.id);
          resolve();
        }, 3_000);
        timer.unref();
        runtime.process.once("exit", done);
        if (!runtime.stopping) {
          runtime.stopping = true;
          this.disconnectIpc(runtime.process);
          try { runtime.process.kill("SIGTERM"); } catch { done(); }
        }
      });
    });
    await Promise.all(waiters);
  }
}

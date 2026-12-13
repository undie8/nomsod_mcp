import crypto from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ReleaseManager, type RuntimeRelease } from "../shared/release-manager.js";

const execFileAsync = promisify(execFile);

interface ManagedWorker extends RuntimeRelease {
  port: number;
  authToken: string;
  process: ChildProcess;
  inFlight: number;
  draining: boolean;
  stopping: boolean;
  plannedStop: boolean;
}

export class AgentWorkerManager {
  private active?: ManagedWorker;
  private readonly draining = new Map<string, ManagedWorker>();
  private readonly startingWorkers = new Set<ManagedWorker>();
  private operationPromise?: Promise<unknown>;
  private shuttingDown = false;
  private restartTimer: NodeJS.Timeout | null = null;

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  constructor(
    private readonly root: string,
    private readonly ports: [number, number],
    private readonly releaseManager = new ReleaseManager(root, {
      releasesDirName: "agent-releases",
      stateFileName: "agent-runtime-state.json",
      entryRelativePath: path.join("src", "agent", "worker-main.ts")
    }),
    private readonly drainTimeoutMs = 300_000
  ) {}

  private summary(worker: ManagedWorker | undefined) {
    if (!worker) return null;
    return {
      id: worker.id,
      port: worker.port,
      pid: worker.process.pid ?? null,
      createdAt: worker.createdAt,
      inFlight: worker.inFlight,
      draining: worker.draining,
      alive: worker.process.exitCode === null && !worker.process.killed
    };
  }

  status() {
    return {
      guardianPid: process.pid,
      active: this.summary(this.active),
      draining: [...this.draining.values()].map(worker => this.summary(worker)),
      operationInProgress: !!this.operationPromise
    };
  }

  private startWorker(release: RuntimeRelease, port: number): ManagedWorker {
    const workerExecutable =
      process.env.NOMSOD_WORKER_EXECUTABLE?.trim() || process.execPath;
    const authToken = crypto.randomBytes(32).toString("hex");

    const processHandle = spawn(
      workerExecutable,
      [release.main],
      {
        cwd: this.root,
        detached: process.platform !== "win32",
        windowsHide: true,
        env: {
          ...process.env,
          NOMSOD_AGENT_WORKER_PORT: String(port),
          NOMSOD_AGENT_WORKER_TOKEN: authToken
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"]
      }
    );

    const worker: ManagedWorker = {
      ...release,
      port,
      authToken,
      process: processHandle,
      inFlight: 0,
      draining: false,
      stopping: false,
      plannedStop: false
    };

    processHandle.stdout?.on("data", chunk =>
      process.stdout.write(`[agent-worker:${release.id}] ${chunk.toString("utf8")}`)
    );
    processHandle.stderr?.on("data", chunk =>
      process.stderr.write(`[agent-worker:${release.id}] ${chunk.toString("utf8")}`)
    );

    processHandle.on("error", err => {
      console.error(`[agent-guardian] worker ${release.id} spawn/process error: ${err.message}`);
    });

    processHandle.on("exit", (code, signal) => {
      if (worker.plannedStop || this.shuttingDown) {
        console.log(`[agent-guardian] worker ${release.id} stopped (planned) code=${code} signal=${signal || "-"}`);
        return;
      }
      console.warn(`[agent-guardian] worker ${release.id} exited code=${code} signal=${signal || "-"}`);
      if (this.active?.id !== worker.id) return;

      this.active = undefined;
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.shuttingDown) return;
        void this.restartLastGood(release, port);
      }, 1_000);
      this.restartTimer.unref();
    });

    return worker;
  }

  private async waitHealthy(worker: ManagedWorker, timeoutMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (worker.process.exitCode !== null) return false;

      try {
        const response = await fetch(`http://127.0.0.1:${worker.port}/health`, {
          signal: AbortSignal.timeout(1_000)
        });
        if (response.ok) {
          const body = (await response.json()) as { ok?: unknown; pid?: unknown };
          if (
            body?.ok === true &&
            (typeof body?.pid !== "number" || worker.process.pid == null || body.pid === worker.process.pid)
          ) {
            return true;
          }
        }
      } catch {}

      await new Promise(resolve => setTimeout(resolve, 250));
    }

    return false;
  }

  private async restartLastGood(release: RuntimeRelease, port: number, attempt = 0): Promise<void> {
    if (this.shuttingDown || this.active) return;

    const recovered = await this.runExclusive(async () => {
      if (this.shuttingDown || this.active) return true;

      console.warn(`[agent-guardian] restarting last-good worker ${release.id} (attempt ${attempt + 1}/5)`);
      await this.clearDrainingOnPort(port);
      const worker = this.startWorker(release, port);
      this.startingWorkers.add(worker);
      try {
        const healthy = await this.waitHealthy(worker, 15_000);
        if (healthy && !this.shuttingDown && !this.active) {
          this.active = worker;
          console.log(`[agent-guardian] worker ${release.id} recovered`);
          return true;
        }
      } finally {
        this.startingWorkers.delete(worker);
      }

      worker.plannedStop = true;
      await this.forceKillWorkerTree(worker);
      await this.waitForWorkerExit(worker, 2_000);
      return false;
    });

    if (recovered) return;

    if (attempt + 1 < 5 && !this.shuttingDown && !this.active) {
      const delayMs = Math.min(30_000, 2_000 * (attempt + 1));
      console.warn(`[agent-guardian] worker recovery attempt ${attempt + 1} failed; retrying in ${delayMs}ms`);
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.shuttingDown) return;
        void this.restartLastGood(release, port, attempt + 1);
      }, delayMs);
      this.restartTimer.unref();
      return;
    }
    if (!this.shuttingDown && !this.active) {
      console.error("[agent-guardian] worker recovery failed after 5 attempts; device connection remains online but actions are unavailable");
    }
  }

  private async forceKillWorkerTree(worker: ManagedWorker): Promise<void> {
    const proc = worker.process;
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const pid = proc.pid;
    if (pid && Number.isInteger(pid) && pid > 0) {
      if (process.platform === "win32") {
        try {
          await execFileAsync("taskkill", ["/pid", String(pid), "/t", "/f"], {
            windowsHide: true,
            timeout: 5_000
          });
          return;
        } catch {
          // Fall back to direct kill if taskkill fails or process already exited
        }
      } else {
        try {
          process.kill(-pid, "SIGKILL");
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ESRCH") return;
        }
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {}
  }

  private waitForWorkerExit(worker: ManagedWorker, timeoutMs: number): Promise<boolean> {
    if (worker.process.exitCode !== null || worker.process.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.process.off("exit", onExit);
        resolve(ok);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
      worker.process.once("exit", onExit);
    });
  }

  private requestGracefulStop(worker: ManagedWorker): void {
    if (worker.process.connected) {
      try { worker.process.disconnect(); } catch {}
    }
    if (process.platform !== "win32") {
      try { worker.process.kill("SIGTERM"); } catch {}
    }
  }

  private async clearDrainingOnPort(port: number): Promise<void> {
    const victims = [...this.draining.values()].filter(w => w.port === port);
    if (victims.length === 0) return;

    await Promise.all(
      victims.map(async w => {
        if (w.stopping) {
          await this.waitForWorkerExit(w, 5_000);
          this.draining.delete(w.id);
          return;
        }
        w.stopping = true;
        w.plannedStop = true;
        this.draining.delete(w.id);
        if (w.process.exitCode !== null || w.process.signalCode !== null) return;
        this.requestGracefulStop(w);
        const exited = await this.waitForWorkerExit(w, 3_000);
        if (!exited && w.process.exitCode === null && w.process.signalCode === null) {
          await this.forceKillWorkerTree(w);
          await this.waitForWorkerExit(w, 2_000);
        }
      })
    );
  }

  private drainAndStop(worker: ManagedWorker): void {
    if (worker.draining || worker.stopping) return;
    worker.draining = true;
    this.draining.set(worker.id, worker);
    const deadline = Date.now() + this.drainTimeoutMs;
    let pollTimer: NodeJS.Timeout | null = null;

    const clearPollTimer = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const onEarlyExit = () => {
      clearPollTimer();
      this.draining.delete(worker.id);
    };
    worker.process.once("exit", onEarlyExit);

    const check = () => {
      pollTimer = null;
      if (worker.stopping || worker.process.exitCode !== null || worker.process.signalCode !== null) {
        worker.process.off("exit", onEarlyExit);
        this.draining.delete(worker.id);
        return;
      }
      if (worker.inFlight <= 0 || Date.now() >= deadline || this.shuttingDown) {
        worker.stopping = true;
        worker.plannedStop = true;
        worker.process.off("exit", onEarlyExit);
        const cleanup = () => {
          clearTimeout(killTimer);
          this.draining.delete(worker.id);
        };
        const killTimer = setTimeout(() => {
          if (worker.process.exitCode === null && worker.process.signalCode === null) {
            void this.forceKillWorkerTree(worker);
          }
          this.draining.delete(worker.id);
        }, 5_000);
        killTimer.unref();
        worker.process.once("exit", cleanup);
        this.requestGracefulStop(worker);
        return;
      }

      pollTimer = setTimeout(check, 500);
      pollTimer.unref();
    };

    pollTimer = setTimeout(check, 500);
    pollTimer.unref();
  }

  async initialize(): Promise<void> {
    await this.releaseManager.initialize();

    let release = await this.releaseManager.getLastGood();
    if (!release) {
      const checked = await this.releaseManager.runTypecheck();
      if (!checked.ok) {
        throw new Error("Initial agent worker typecheck failed:\n" + checked.stderr.slice(-8_000));
      }
      release = await this.releaseManager.createSnapshot();
    }

    let worker = this.startWorker(release, this.ports[0]);
    this.startingWorkers.add(worker);
    let healthy = false;
    try {
      healthy = await this.waitHealthy(worker, 20_000);
    } finally {
      this.startingWorkers.delete(worker);
    }

    if (this.shuttingDown) {
      worker.plannedStop = true;
      await this.forceKillWorkerTree(worker);
      await this.waitForWorkerExit(worker, 2_000);
      throw new Error("Agent worker manager is shutting down.");
    }

    if (!healthy) {
      worker.plannedStop = true;
      await this.forceKillWorkerTree(worker);
      await this.waitForWorkerExit(worker, 2_000);

      const checked = await this.releaseManager.runTypecheck();
      if (!checked.ok) throw new Error("Agent workspace typecheck failed and last-good worker could not start.");

      release = await this.releaseManager.createSnapshot();
      worker = this.startWorker(release, this.ports[0]);
      this.startingWorkers.add(worker);
      let fallbackHealthy = false;
      try {
        fallbackHealthy = await this.waitHealthy(worker, 20_000);
      } finally {
        this.startingWorkers.delete(worker);
      }

      if (this.shuttingDown) {
        worker.plannedStop = true;
        await this.forceKillWorkerTree(worker);
        await this.waitForWorkerExit(worker, 2_000);
        throw new Error("Agent worker manager is shutting down.");
      }

      if (!fallbackHealthy) {
        worker.plannedStop = true;
        await this.forceKillWorkerTree(worker);
        await this.waitForWorkerExit(worker, 2_000);
        throw new Error("No healthy agent worker could be started.");
      }
    }

    this.active = worker;
    await this.releaseManager.markLastGood(release);
    console.log(`[agent-guardian] active worker ${release.id} pid=${worker.process.pid}`);
  }

  async execute(method: string, params?: unknown, timeoutMs = 120_000): Promise<unknown> {
    const worker = this.active;
    if (!worker) throw new Error("Agent action worker is unavailable");

    worker.inFlight += 1;

    try {
      const response = await fetch(`http://127.0.0.1:${worker.port}/execute`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "authorization": `Bearer ${worker.authToken}`
        },
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout(Math.min(Math.max(timeoutMs, 1_000), 330_000))
      });

      const text = await response.text();
      let body: { error?: string; result?: unknown };
      try { body = text ? JSON.parse(text) : {}; }
      catch { body = { error: text || `HTTP ${response.status}` }; }

      if (!response.ok) {
        throw new Error(body?.error || `Worker request failed: HTTP ${response.status}`);
      }

      return body.result;
    } finally {
      worker.inFlight = Math.max(0, worker.inFlight - 1);
    }
  }

  async reload(): Promise<Record<string, unknown>> {
    return this.runExclusive(async () => {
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
      const candidatePort = this.active?.port === this.ports[0] ? this.ports[1] : this.ports[0];
      await this.clearDrainingOnPort(candidatePort);
      const candidate = this.startWorker(candidateRelease, candidatePort);
      this.startingWorkers.add(candidate);
      let candidateHealthy = false;
      try {
        candidateHealthy = await this.waitHealthy(candidate, 20_000);
      } finally {
        this.startingWorkers.delete(candidate);
      }

      if (this.shuttingDown || !candidateHealthy) {
        candidate.plannedStop = true;
        await this.forceKillWorkerTree(candidate);
        await this.waitForWorkerExit(candidate, 2_000);

        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "candidate-health",
          candidate: candidateRelease.id,
          active: this.summary(this.active)
        };
      }

      const previous = this.active;
      this.startingWorkers.add(candidate);
      try {
        await this.releaseManager.markLastGood(candidateRelease, previous);
      } catch (err) {
        candidate.plannedStop = true;
        await this.forceKillWorkerTree(candidate);
        await this.waitForWorkerExit(candidate, 2_000);
        throw err;
      } finally {
        this.startingWorkers.delete(candidate);
      }

      if (this.shuttingDown || candidate.process.exitCode !== null || candidate.process.killed) {
        if (previous) {
          await this.releaseManager.markLastGood(previous).catch(() => {});
        }
        candidate.plannedStop = true;
        await this.forceKillWorkerTree(candidate);
        await this.waitForWorkerExit(candidate, 2_000);
        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "candidate-exited",
          candidate: candidateRelease.id,
          active: this.summary(this.active)
        };
      }

      this.active = candidate;
      if (previous) this.drainAndStop(previous);

      return {
        ok: true,
        switched: true,
        previous: this.summary(previous),
        active: this.summary(candidate),
        connectionPreserved: true
      };
    });
  }

  async rollback(): Promise<Record<string, unknown>> {
    return this.runExclusive(async () => {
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

      const candidatePort = this.active?.port === this.ports[0] ? this.ports[1] : this.ports[0];
      await this.clearDrainingOnPort(candidatePort);
      const candidate = this.startWorker(target, candidatePort);
      this.startingWorkers.add(candidate);
      let candidateHealthy = false;
      try {
        candidateHealthy = await this.waitHealthy(candidate, 20_000);
      } finally {
        this.startingWorkers.delete(candidate);
      }

      if (this.shuttingDown || !candidateHealthy) {
        candidate.plannedStop = true;
        await this.forceKillWorkerTree(candidate);
        await this.waitForWorkerExit(candidate, 2_000);

        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "rollback-health",
          target: target.id,
          active: this.summary(this.active)
        };
      }

      const previous = this.active;
      this.startingWorkers.add(candidate);
      try {
        await this.releaseManager.markLastGood(target, previous);
      } catch (err) {
        candidate.plannedStop = true;
        await this.forceKillWorkerTree(candidate);
        await this.waitForWorkerExit(candidate, 2_000);
        throw err;
      } finally {
        this.startingWorkers.delete(candidate);
      }

      if (this.shuttingDown || candidate.process.exitCode !== null || candidate.process.killed) {
        if (previous) {
          await this.releaseManager.markLastGood(previous).catch(() => {});
        }
        candidate.plannedStop = true;
        await this.forceKillWorkerTree(candidate);
        await this.waitForWorkerExit(candidate, 2_000);
        return {
          ok: false,
          switched: false,
          stage: this.shuttingDown ? "shutting-down" : "rollback-exited",
          target: target.id,
          active: this.summary(this.active)
        };
      }

      this.active = candidate;
      if (previous) this.drainAndStop(previous);

      return {
        ok: true,
        switched: true,
        previous: this.summary(previous),
        active: this.summary(candidate),
        connectionPreserved: true
      };
    });
  }

  private operationTail: Promise<unknown> = Promise.resolve();

  private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const prev = this.operationTail;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    this.operationTail = prev.then(() => gate, () => gate);
    await prev.catch(() => {});

    const current = operation();
    this.operationPromise = current;
    try {
      return await current;
    } finally {
      if (this.operationPromise === current) {
        this.operationPromise = undefined;
      }
      release();
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearRestartTimer();

    const workers = [
      ...new Set(
        [this.active, ...this.draining.values(), ...this.startingWorkers.values()].filter(
          (w): w is ManagedWorker => Boolean(w)
        )
      )
    ];
    await Promise.all(
      workers.map(async worker => {
        worker.plannedStop = true;
        if (worker.process.exitCode !== null || worker.process.signalCode !== null) return;
        this.requestGracefulStop(worker);
        const exited = await this.waitForWorkerExit(worker, 3_000);
        if (!exited && worker.process.exitCode === null && worker.process.signalCode === null) {
          await this.forceKillWorkerTree(worker);
          await this.waitForWorkerExit(worker, 2_000);
        }
      })
    );
  }
}

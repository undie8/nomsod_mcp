import { spawn, ChildProcess, execFile } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import crypto from "node:crypto";
import {
  JobStatus,
  JobRecord,
  StartJobParams,
  StartJobResult,
  CancelJobResult,
  SendJobInputResult
} from "../shared/job-types.js";
import { buildScrubbedShellEnv, headTailSplitLines, prepareShellInvocation } from "./shell-helper.js";

const execFileAsync = promisify(execFile);

export interface ActionRecord {
  action: string;
  detail: string;
  durationMs: number;
  timestamp: number;
  status: "completed" | "failed";
}

interface InternalJob extends JobRecord {
  process?: ChildProcess;
  stdoutLines: string[];
  stderrLines: string[];
  stdoutLineBytes: number[];
  stderrLineBytes: number[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutPartial: string;
  stderrPartial: string;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  waiters: Set<() => void>;
  captureFullOutput: boolean;
  fullStdoutChunks: Buffer[];
  fullStderrChunks: Buffer[];
  fullStdoutBytes: number;
  fullStderrBytes: number;
  stdinQueue: Promise<unknown>;
  timeoutTimer?: NodeJS.Timeout;
}

const MAX_STDIN_INPUT_CHARS = 65_536;
const STDIN_WRITE_TIMEOUT_MS = 10_000;
const MAX_PARTIAL_LINE_CHARS = 256 * 1024;
const MAX_FULL_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;

export class JobManager {
  private jobs = new Map<string, InternalJob>();
  private maxBufferLines: number;
  private maxRunningJobs: number;
  private startingJobs = 0;
  private maxBufferBytes = 256 * 1024; // 256KB
  private ttlMs = 60 * 60 * 1000; // 1 hour
  private maxCompletedJobs = 200;

  constructor(options?: { maxBufferLines?: number; maxRunningJobs?: number }) {
    this.maxBufferLines = options?.maxBufferLines && options.maxBufferLines > 0
      ? Math.trunc(options.maxBufferLines)
      : 1000;
    this.maxRunningJobs = options?.maxRunningJobs && options.maxRunningJobs > 0
      ? Math.trunc(options.maxRunningJobs)
      : 32;
    // Periodically clean up old jobs
    setInterval(() => this.pruneJobs(), 5 * 60 * 1000).unref();
  }

  private countRunningJobs(): number {
    let running = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running") running += 1;
    }
    return running;
  }

  private waitForProcessExit(proc: ChildProcess | undefined, timeoutMs: number): Promise<boolean> {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.resolve(true);
    }
    if (timeoutMs <= 0) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>(resolve => {
      let settled = false;
      const done = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off("exit", onExit);
        proc.off("close", onExit);
        resolve(exited);
      };
      const onExit = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref();
      proc.once("exit", onExit);
      proc.once("close", onExit);
    });
  }

  public async start(
    params: StartJobParams,
    internalOptions?: { captureFullOutput?: boolean }
  ): Promise<StartJobResult> {
    if (this.countRunningJobs() + this.startingJobs >= this.maxRunningJobs) {
      throw new Error(`Maximum concurrent running jobs (${this.maxRunningJobs}) reached`);
    }
    this.startingJobs += 1;
    const jobId = `job_${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const command = params.command;
    const cwd = params.cwd;
    const shellParam = params.shell;
    const captureFullOutput = internalOptions?.captureFullOutput === true;

    const isWin = process.platform === "win32";
    let invocation: Awaited<ReturnType<typeof prepareShellInvocation>>;
    let child: ChildProcess;
    try {
      invocation = await prepareShellInvocation({
        command,
        requestedShell: shellParam,
        asyncMode: true
      });
      const shell = invocation.executable;
      const spawnArgs = invocation.args;

      try {
        child = spawn(shell, spawnArgs, {
          cwd,
          detached: !isWin,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments === true,
          stdio: ["pipe", "pipe", "pipe"],
          env: buildScrubbedShellEnv(process.env, {
            NO_COLOR: "1",
            LANG: "en_US.UTF-8",
            LC_ALL: "en_US.UTF-8"
          })
        });
      } catch (err) {
        await invocation.cleanup().catch(() => undefined);
        throw err;
      }
    } catch (err) {
      this.startingJobs = Math.max(0, this.startingJobs - 1);
      throw err;
    }
    const shell = invocation.executable;

    // Guard against unhandled EPIPE / ERR_STREAM_DESTROYED if child exits while stdin is open
    child.stdin?.on("error", () => {});

    const internalJob: InternalJob = {
      jobId,
      command,
      cwd,
      shell,
      pid: child.pid,
      status: "running",
      exitCode: undefined,
      signal: undefined,
      startedAt,
      durationMs: 0,
      stdoutTail: "",
      stderrTail: "",
      totalStdoutLines: 0,
      totalStderrLines: 0,
      process: child,
      stdoutLines: [],
      stderrLines: [],
      stdoutLineBytes: [],
      stderrLineBytes: [],
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutPartial: "",
      stderrPartial: "",
      stdoutDecoder: new StringDecoder("utf8"),
      stderrDecoder: new StringDecoder("utf8"),
      waiters: new Set(),
      captureFullOutput,
      fullStdoutChunks: [],
      fullStderrChunks: [],
      fullStdoutBytes: 0,
      fullStderrBytes: 0,
      stdinQueue: Promise.resolve()
    };

    if (typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0) {
      const effectiveTimeoutMs = Math.min(Math.trunc(params.timeoutMs), MAX_TIMEOUT_MS);
      internalJob.timeoutTimer = setTimeout(async () => {
        try {
          await this.cancel(jobId, {
            finalStatus: "failed",
            reason: `Command timed out after ${effectiveTimeoutMs}ms`
          });
        } catch {}
      }, effectiveTimeoutMs);
      internalJob.timeoutTimer.unref();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (internalJob.captureFullOutput && internalJob.fullStdoutBytes < MAX_FULL_OUTPUT_BYTES) {
        const remaining = MAX_FULL_OUTPUT_BYTES - internalJob.fullStdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        internalJob.fullStdoutChunks.push(slice);
        internalJob.fullStdoutBytes += slice.length;
      }
      this.appendOutput(internalJob, chunk, false);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (internalJob.captureFullOutput && internalJob.fullStderrBytes < MAX_FULL_OUTPUT_BYTES) {
        const remaining = MAX_FULL_OUTPUT_BYTES - internalJob.fullStderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        internalJob.fullStderrChunks.push(slice);
        internalJob.fullStderrBytes += slice.length;
      }
      this.appendOutput(internalJob, chunk, true);
    });

    child.on("error", (err) => {
      void invocation.cleanup();
      if (internalJob.timeoutTimer) clearTimeout(internalJob.timeoutTimer);
      this.flushPartialOutput(internalJob);
      internalJob.status = "failed";
      internalJob.finishedAt = Date.now();
      internalJob.durationMs = internalJob.finishedAt - internalJob.startedAt;
      internalJob.stderrLines.push(`[job error] ${err.message}`);
      internalJob.totalStderrLines++;
      internalJob.stderrTail = internalJob.stderrLines.join("\n");
      internalJob.process = undefined;
      if (!internalJob.captureFullOutput) {
        internalJob.fullStdoutChunks = [];
        internalJob.fullStderrChunks = [];
      }
      this.notifyWaiters(internalJob);
    });

    child.on("close", (code, signal) => {
      void invocation.cleanup();
      if (internalJob.timeoutTimer) clearTimeout(internalJob.timeoutTimer);
      this.flushPartialOutput(internalJob);
      internalJob.finishedAt = Date.now();
      internalJob.durationMs = internalJob.finishedAt - internalJob.startedAt;
      internalJob.exitCode = code;
      internalJob.signal = signal;
      if (internalJob.status === "running") {
        internalJob.status = code === 0 ? "completed" : "failed";
      }
      internalJob.process = undefined;
      if (!internalJob.captureFullOutput) {
        internalJob.fullStdoutChunks = [];
        internalJob.fullStderrChunks = [];
      }
      this.notifyWaiters(internalJob);
      this.enforceCompletedLimit();
    });

    this.jobs.set(jobId, internalJob);
    this.startingJobs = Math.max(0, this.startingJobs - 1);

    return {
      jobId,
      status: "running",
      pid: child.pid,
      startedAt
    };
  }

  public async executeSync(params: StartJobParams): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    shell: string;
    encoding: string;
  }> {
    const started = await this.start(params, { captureFullOutput: true });
    const job = this.jobs.get(started.jobId);
    if (!job) {
      throw new Error(`Failed to start command: ${params.command}`);
    }

    const drainFullOutput = () => {
      const fullStdout = Buffer.concat(job.fullStdoutChunks).toString("utf8");
      const fullStderr = Buffer.concat(job.fullStderrChunks).toString("utf8");
      job.fullStdoutChunks = [];
      job.fullStderrChunks = [];
      job.fullStdoutBytes = 0;
      job.fullStderrBytes = 0;
      return { fullStdout, fullStderr };
    };

    if (job.status !== "running" || !job.process) {
      const { fullStdout, fullStderr } = drainFullOutput();
      return {
        exitCode: typeof job.exitCode === "number" ? job.exitCode : job.status === "completed" ? 0 : 1,
        stdout: fullStdout,
        stderr: fullStderr || job.stderrTail,
        shell: job.shell,
        encoding: "utf-8"
      };
    }

    const child = job.process;
    // Close stdin immediately so sync commands never hang waiting for interactive input / EOF
    try {
      child.stdin?.end();
    } catch {}
    return new Promise((resolve) => {
      let settled = false;
      let cancelGraceTimer: NodeJS.Timeout | undefined;
      const finish = (exitCode: number, fallbackStderr?: string) => {
        if (settled) return;
        settled = true;
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
        job.waiters.delete(onJobNotify);
        child.off("close", onClose);
        child.off("error", onError);
        const { fullStdout, fullStderr } = drainFullOutput();
        resolve({
          exitCode,
          stdout: fullStdout,
          stderr: fullStderr || fallbackStderr || "",
          shell: job.shell,
          encoding: "utf-8"
        });
      };

      const onClose = (code: number | null) => {
        finish(typeof code === "number" ? code : job.status === "completed" ? 0 : 1);
      };

      const onError = (err: Error) => {
        finish(1, err.message);
      };

      const onJobNotify = () => {
        if (settled || job.status === "running" || cancelGraceTimer) return;
        const graceMs = process.platform === "win32" ? 500 : 2_500;
        cancelGraceTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finish(typeof job.exitCode === "number" ? job.exitCode : 1, job.stderrTail);
        }, graceMs);
        cancelGraceTimer.unref();
      };

      job.waiters.add(onJobNotify);
      child.once("close", onClose);
      child.once("error", onError);
    });
  }

  private lastAction?: ActionRecord;

  public recordAction(action: string, detail: string, durationMs: number, status: "completed" | "failed" = "completed"): void {
    this.lastAction = {
      action,
      detail,
      durationMs,
      timestamp: Date.now(),
      status
    };
  }

  public getLastAction(): ActionRecord | undefined {
    return this.lastAction;
  }

  public getStatus(
    jobId: string,
    maxLines?: number,
    outputMode: "tail" | "head_tail" = "tail"
  ): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;

    const limit = maxLines && maxLines > 0 ? maxLines : this.maxBufferLines;

    const stdoutLines =
      outputMode === "head_tail"
        ? headTailSplitLines(job.stdoutLines, limit)
        : job.stdoutLines.slice(-limit);
    const stderrLines =
      outputMode === "head_tail"
        ? headTailSplitLines(job.stderrLines, limit)
        : job.stderrLines.slice(-limit);

    const record: JobRecord = {
      jobId: job.jobId,
      command: job.command,
      cwd: job.cwd,
      shell: job.shell,
      pid: job.pid,
      status: job.status,
      exitCode: job.exitCode,
      signal: job.signal,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.finishedAt ? job.finishedAt - job.startedAt : Date.now() - job.startedAt,
      stdoutTail: stdoutLines.join("\n"),
      stderrTail: stderrLines.join("\n"),
      totalStdoutLines: job.totalStdoutLines,
      totalStderrLines: job.totalStderrLines
    };

    return record;
  }

  public async waitForStatus(
    jobId: string,
    maxLines?: number,
    waitMs = 0,
    outputMode: "tail" | "head_tail" = "tail"
  ): Promise<JobRecord | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (job.status !== "running" || waitMs <= 0) {
      return this.getStatus(jobId, maxLines, outputMode);
    }

    const boundedWait = Math.min(Math.max(Math.trunc(waitMs), 0), 25_000);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, boundedWait);
      timer.unref();
      job.waiters.add(done);
    });

    return this.getStatus(jobId, maxLines, outputMode);
  }

  public async cancel(
    jobId: string,
    options?: { finalStatus?: "cancelled" | "failed"; reason?: string; waitForExitMs?: number }
  ): Promise<CancelJobResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    if (job.timeoutTimer) clearTimeout(job.timeoutTimer);

    if (job.status !== "running" || !job.pid) {
      return {
        jobId,
        status: "cancelled",
        message: `Job ${jobId} was already ${job.status}`
      };
    }

    const targetStatus = options?.finalStatus ?? "cancelled";
    job.status = targetStatus;
    if (options?.reason) {
      this.pushLines(job, [options.reason], true);
      if (job.captureFullOutput) {
        const prefix = job.fullStderrChunks.length > 0 ? "\n" : "";
        job.fullStderrChunks.push(Buffer.from(`${prefix}${options.reason}\n`, "utf8"));
      }
    }

    const pid = job.pid;
    const proc = job.process;
    const waitForExitMs =
      typeof options?.waitForExitMs === "number" && Number.isFinite(options.waitForExitMs) && options.waitForExitMs > 0
        ? Math.trunc(options.waitForExitMs)
        : 0;

    const escalatePosixSigkill = () => {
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
            (!proc || (proc.exitCode === null && proc.signalCode === null))
          ) {
            try { process.kill(pid, "SIGKILL"); } catch {}
          }
        }
      }
      try { proc?.stdout?.destroy(); } catch {}
      try { proc?.stderr?.destroy(); } catch {}
    };

    try {
      if (process.platform === "win32") {
        try {
          await execFileAsync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, timeout: 5_000 });
        } finally {
          if (waitForExitMs > 0) {
            await this.waitForProcessExit(proc, Math.min(waitForExitMs, 1_000));
            try { proc?.stdout?.destroy(); } catch {}
            try { proc?.stderr?.destroy(); } catch {}
          } else {
            const stdioTimer = setTimeout(() => {
              try { proc?.stdout?.destroy(); } catch {}
              try { proc?.stderr?.destroy(); } catch {}
            }, 250);
            stdioTimer.unref();
          }
        }
      } else {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try { process.kill(pid, "SIGTERM"); } catch {}
        }
        if (waitForExitMs > 0) {
          const graceMs = Math.min(2_000, Math.max(50, Math.floor(waitForExitMs * 0.7)));
          const exited = await this.waitForProcessExit(proc, graceMs);
          escalatePosixSigkill();
          if (!exited) {
            await this.waitForProcessExit(proc, Math.max(200, waitForExitMs - graceMs));
          }
        } else {
          const killTimer = setTimeout(escalatePosixSigkill, 2_000);
          killTimer.unref();
        }
      }
    } catch {
      // Ignore if process already exited
    }

    try {
      proc?.stdin?.destroy();
    } catch {}
    job.finishedAt = Date.now();
    job.durationMs = job.finishedAt - job.startedAt;
    job.process = undefined;
    if (!job.captureFullOutput) {
      job.fullStdoutChunks = [];
      job.fullStderrChunks = [];
    }
    this.notifyWaiters(job);
    this.enforceCompletedLimit();

    return {
      jobId,
      status: "cancelled",
      message: options?.reason || `Job ${jobId} cancelled successfully`
    };
  }

  public async cancelAll(waitForExitMs = 2_500): Promise<void> {
    const runningIds: string[] = [];
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === "running") runningIds.push(id);
    }
    await Promise.all(runningIds.map(id => this.cancel(id, { waitForExitMs }).catch(() => {})));
  }

  public async sendInput(
    jobId: string,
    input: string,
    options?: { appendNewline?: boolean; closeStdin?: boolean }
  ): Promise<SendJobInputResult> {
    if (input.length > MAX_STDIN_INPUT_CHARS) {
      throw new Error(`Input exceeds maximum length of ${MAX_STDIN_INPUT_CHARS} characters`);
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    const run = async (): Promise<SendJobInputResult> => {
      if (job.status !== "running" || !job.process) {
        throw new Error(`Job ${jobId} is not running (status: ${job.status})`);
      }

      const child = job.process;
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
        throw new Error(`Job ${jobId} stdin is closed or not writable`);
      }

      const appendNewline = options?.appendNewline ?? true;
      const closeStdin = options?.closeStdin ?? false;
      const payload = appendNewline ? `${input}\n` : input;
      const bytesWritten = Buffer.byteLength(payload, "utf8");

      if (bytesWritten > 0) {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            stdin.off("error", onError);
            stdin.off("close", onClose);
            child.off("exit", onExit);
            if (err) reject(err);
            else resolve();
          };
          const onError = (err: Error) => finish(err);
          const onClose = () => finish(new Error(`Job ${jobId} stdin closed while writing`));
          const onExit = () => finish(new Error(`Job ${jobId} exited while writing to stdin`));
          const timer = setTimeout(() => {
            finish(new Error(`Timed out writing to stdin for job ${jobId}`));
          }, STDIN_WRITE_TIMEOUT_MS);
          timer.unref();

          stdin.once("error", onError);
          stdin.once("close", onClose);
          child.once("exit", onExit);
          stdin.write(payload, "utf8", (err) => finish(err));
        });
      }

      if (closeStdin) {
        await new Promise<void>((resolve) => {
          if (stdin.destroyed || stdin.writableEnded) {
            resolve();
            return;
          }
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            stdin.off("error", done);
            stdin.off("close", done);
            child.off("exit", done);
            resolve();
          };
          const timer = setTimeout(done, STDIN_WRITE_TIMEOUT_MS);
          timer.unref();

          stdin.once("error", done);
          stdin.once("close", done);
          child.once("exit", done);
          stdin.end(done);
        });
      }

      return {
        ok: true,
        jobId,
        bytesWritten,
        stdinClosed: closeStdin || stdin.writableEnded || stdin.destroyed
      };
    };

    const queued = job.stdinQueue.then(run, run);
    job.stdinQueue = queued.catch(() => {});
    return queued;
  }

  public listJobs(): JobRecord[] {
    const records: JobRecord[] = [];
    for (const job of this.jobs.values()) {
      records.push(this.getStatus(job.jobId) as JobRecord);
    }
    return records;
  }

  private notifyWaiters(job: InternalJob) {
    if (job.waiters.size === 0) return;
    const list = [...job.waiters];
    job.waiters.clear();
    for (const fn of list) {
      try {
        fn();
      } catch {}
    }
  }

  private pushLines(job: InternalJob, lines: string[], isStderr: boolean) {
    if (lines.length === 0) return;
    const targetLines = isStderr ? job.stderrLines : job.stdoutLines;
    const targetLineBytes = isStderr ? job.stderrLineBytes : job.stdoutLineBytes;
    let totalBytes = isStderr ? job.stderrBytes : job.stdoutBytes;

    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line, "utf8");
      targetLines.push(line);
      targetLineBytes.push(lineBytes);
      totalBytes += lineBytes;
      if (isStderr) {
        job.totalStderrLines++;
      } else {
        job.totalStdoutLines++;
      }
    }

    while (targetLines.length > this.maxBufferLines) {
      targetLines.shift();
      totalBytes -= targetLineBytes.shift() ?? 0;
    }

    while (
      targetLines.length > 0 &&
      totalBytes + Math.max(0, targetLines.length - 1) > this.maxBufferBytes
    ) {
      targetLines.shift();
      totalBytes -= targetLineBytes.shift() ?? 0;
    }

    if (totalBytes < 0) totalBytes = 0;

    const tailStr = targetLines.join("\n");
    if (isStderr) {
      job.stderrBytes = totalBytes;
      job.stderrTail = tailStr;
    } else {
      job.stdoutBytes = totalBytes;
      job.stdoutTail = tailStr;
    }
  }

  private appendOutput(job: InternalJob, chunk: Buffer, isStderr: boolean) {
    const decoder = isStderr ? job.stderrDecoder : job.stdoutDecoder;
    const decoded = decoder.write(chunk);
    if (!decoded) return;

    const combined = (isStderr ? job.stderrPartial : job.stdoutPartial) + decoded;
    const parts = combined.split("\n");
    let remainder = parts.pop() ?? "";
    const completedLines = parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

    if (remainder.length > MAX_PARTIAL_LINE_CHARS) {
      completedLines.push(remainder.endsWith("\r") ? remainder.slice(0, -1) : remainder);
      remainder = "";
    }

    if (isStderr) {
      job.stderrPartial = remainder;
    } else {
      job.stdoutPartial = remainder;
    }

    if (completedLines.length > 0) {
      this.pushLines(job, completedLines, isStderr);
    }
  }

  private flushPartialOutput(job: InternalJob) {
    for (const isStderr of [false, true]) {
      const decoder = isStderr ? job.stderrDecoder : job.stdoutDecoder;
      const tail = decoder.end();
      const combined = (isStderr ? job.stderrPartial : job.stdoutPartial) + tail;
      if (isStderr) {
        job.stderrPartial = "";
      } else {
        job.stdoutPartial = "";
      }
      if (!combined) continue;
      const parts = combined.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
      // Drop trailing empty segment only when stream ended with a newline
      if (parts.length > 0 && parts[parts.length - 1] === "") {
        parts.pop();
      }
      if (parts.length > 0) {
        this.pushLines(job, parts, isStderr);
      }
    }
  }

  private pruneJobs() {
    const now = Date.now();
    for (const [jobId, job] of this.jobs.entries()) {
      if (job.status !== "running" && job.finishedAt && now - job.finishedAt > this.ttlMs) {
        this.jobs.delete(jobId);
      }
    }
  }

  private enforceCompletedLimit() {
    const completedOrEnded: [string, InternalJob][] = [];
    for (const entry of this.jobs.entries()) {
      if (entry[1].status !== "running") {
        completedOrEnded.push(entry);
      }
    }

    if (completedOrEnded.length > this.maxCompletedJobs) {
      // Sort by finishedAt ascending (oldest first)
      completedOrEnded.sort((a, b) => (a[1].finishedAt || 0) - (b[1].finishedAt || 0));
      const excess = completedOrEnded.length - this.maxCompletedJobs;
      for (let i = 0; i < excess; i++) {
        this.jobs.delete(completedOrEnded[i][0]);
      }
    }
  }
}

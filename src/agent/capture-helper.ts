import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const CAPTURE_BIN_NAME = process.platform === "win32" ? "nomsod-capture.exe" : "nomsod-capture";
const MODULE_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface CaptureNormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CaptureMonitorInfo {
  index: number;
  deviceName: string;
  left: number;
  top: number;
  width: number;
  height: number;
  isPrimary: boolean;
}

export interface CaptureHelperProbe {
  available: boolean;
  binaryPath?: string;
  version?: string;
  backend?: string;
  capabilities: string[];
}

export interface StartCaptureStreamOptions {
  displayIndex?: number;
  maxHeight?: number;
  jpegQuality?: number;
  idleFps?: number;
  burstFps?: number;
  minChangeRatio?: number;
}

export interface CapturedFrameResult {
  changed: boolean;
  seq: number;
  timedOut?: boolean;
  waiting?: boolean;
  capturedAtMs?: number;
  displayIndex?: number;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  hash64?: string;
  changedTiles?: number;
  changedRatio?: number;
  dirtyRectCount?: number;
  dirtyBox?: CaptureNormalizedRect | null;
  jpegBytes?: number;
  mimeType?: string;
  imageBase64?: string;
}

export interface CroppedFrameResult {
  seq: number;
  width: number;
  height: number;
  jpegBytes: number;
  mimeType: string;
  imageBase64: string;
}

export interface CaptureStreamStatus {
  running: boolean;
  backend: string;
  displayIndex?: number;
  latestSeq?: number;
  bufferedFrames?: number;
  resetCount?: number;
  inBurst?: boolean;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DaemonResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export function resolveCaptureHelperBinary(rootDir = process.cwd()): string | null {
  const override = process.env.NOMSOD_CAPTURE_BIN?.trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === "0" || lower === "false" || lower === "off" || lower === "none") {
      return null;
    }
    return existsSync(override) ? override : null;
  }

  const platformDir =
    process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  const roots = Array.from(new Set([path.resolve(rootDir), MODULE_ROOT_DIR]));
  const candidates: string[] = [];

  for (const base of roots) {
    candidates.push(
      path.join(base, "native", "nomsod-capture", "target", "release", CAPTURE_BIN_NAME),
      path.join(base, "build", platformDir, CAPTURE_BIN_NAME),
      path.join(base, "build", CAPTURE_BIN_NAME)
    );
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(path.join(localAppData, "Nomsod MCP", CAPTURE_BIN_NAME));
  } else {
    candidates.push(path.join(os.homedir(), ".local", "share", "nomsod-mcp", CAPTURE_BIN_NAME));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class CaptureDaemonClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private streamActive = false;
  private streamConfigKey: string | null = null;
  private primaryOrigin = { x: 0, y: 0 };

  public isDaemonRunning(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  public isStreamActive(): boolean {
    return this.isDaemonRunning() && this.streamActive;
  }

  public markStreamState(active: boolean, configKey?: string | null): void {
    this.streamActive = active;
    if (configKey !== undefined) {
      this.streamConfigKey = configKey;
    }
  }

  public getStreamConfigKey(): string | null {
    return this.streamConfigKey;
  }

  public setPrimaryOrigin(x: number, y: number): void {
    this.primaryOrigin = { x, y };
  }

  public getPrimaryOrigin(): { x: number; y: number } {
    return this.primaryOrigin;
  }

  private ensureStarted(rootDir?: string): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    const binaryPath = resolveCaptureHelperBinary(rootDir);
    if (!binaryPath) {
      throw new Error("nomsod-capture binary not found");
    }

    const child = spawn(binaryPath, ["daemon"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: DaemonResponse;
      try {
        parsed = JSON.parse(trimmed) as DaemonResponse;
      } catch {
        return;
      }
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.ok) {
        entry.resolve(parsed.result);
      } else {
        entry.reject(new Error(parsed.error || "nomsod-capture command failed"));
      }
    });

    const rejectAll = (reason: string) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
      this.rl?.close();
      this.rl = null;
      this.child = null;
      this.streamActive = false;
      this.streamConfigKey = null;
    };

    child.on("error", (err) => rejectAll(`nomsod-capture error: ${err.message}`));
    child.on("exit", (code, signal) =>
      rejectAll(`nomsod-capture exited (code=${code ?? "null"}, signal=${signal ?? "null"})`)
    );
    child.stdin.on("error", () => {});

    this.child = child;
    this.rl = rl;
    return child;
  }

  public request<T>(
    payload: Record<string, unknown>,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    rootDir?: string
  ): Promise<T> {
    const child = this.ensureStarted(rootDir);
    const id = this.nextId++;
    const line = JSON.stringify({ id, ...payload }) + "\n";

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`nomsod-capture request timed out after ${timeoutMs}ms`));
      }, Math.max(200, timeoutMs));
      timer.unref?.();

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      });

      child.stdin.write(line, "utf8", (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            reject(err);
          }
        }
      });
    });
  }

  public async shutdown(): Promise<void> {
    const child = this.child;
    if (!child) return;

    try {
      await this.request({ cmd: "shutdown" }, 1_000);
    } catch {
      // Fall through to hard kill if unresponsive.
    }

    try {
      child.stdin.end();
    } catch {}

    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }

    this.rl?.close();
    this.rl = null;
    this.child = null;
    this.streamActive = false;
    this.streamConfigKey = null;
  }
}

const sharedClient = new CaptureDaemonClient();

export async function probeCaptureHelper(rootDir = process.cwd()): Promise<CaptureHelperProbe> {
  const binaryPath = resolveCaptureHelperBinary(rootDir);
  if (!binaryPath) {
    return { available: false, capabilities: [] };
  }
  try {
    const res = await sharedClient.request<{
      version?: string;
      backend?: string;
      capabilities?: unknown;
    }>({ cmd: "version" }, 2_000, rootDir);
    return {
      available: true,
      binaryPath,
      version: typeof res.version === "string" ? res.version : undefined,
      backend: typeof res.backend === "string" ? res.backend : undefined,
      capabilities: Array.isArray(res.capabilities)
        ? res.capabilities.filter((c): c is string => typeof c === "string")
        : []
    };
  } catch {
    return { available: false, binaryPath, capabilities: [] };
  }
}

export async function listCaptureMonitors(rootDir?: string): Promise<CaptureMonitorInfo[]> {
  const res = await sharedClient.request<{ monitors?: CaptureMonitorInfo[] }>(
    { cmd: "list_monitors" },
    5_000,
    rootDir
  );
  return Array.isArray(res.monitors) ? res.monitors : [];
}

export async function startCaptureStream(
  options: StartCaptureStreamOptions = {},
  rootDir?: string
): Promise<{ started: boolean; displayIndex: number; backend: string }> {
  const res = await sharedClient.request<{ started: boolean; displayIndex: number; backend: string }>(
    {
      cmd: "start_stream",
      ...(options.displayIndex !== undefined ? { displayIndex: options.displayIndex } : {}),
      ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
      ...(options.jpegQuality !== undefined ? { jpegQuality: options.jpegQuality } : {}),
      ...(options.idleFps !== undefined ? { idleFps: options.idleFps } : {}),
      ...(options.burstFps !== undefined ? { burstFps: options.burstFps } : {}),
      ...(options.minChangeRatio !== undefined ? { minChangeRatio: options.minChangeRatio } : {})
    },
    10_000,
    rootDir
  );
  if (res.started) {
    const key = `${options.displayIndex ?? 0}:${options.maxHeight ?? 900}:${options.jpegQuality ?? 78}`;
    sharedClient.markStreamState(true, key);
  }
  return res;
}

export async function getLatestCapturedFrame(
  options: { sinceSeq?: number; includeImage?: boolean } = {},
  rootDir?: string
): Promise<CapturedFrameResult> {
  return sharedClient.request(
    {
      cmd: "get_latest",
      ...(options.sinceSeq !== undefined ? { sinceSeq: options.sinceSeq } : {}),
      ...(options.includeImage !== undefined ? { includeImage: options.includeImage } : {})
    },
    5_000,
    rootDir
  );
}

export async function waitForScreenChange(
  options: {
    sinceSeq: number;
    timeoutMs?: number;
    minChangeRatio?: number;
    includeImage?: boolean;
  },
  rootDir?: string
): Promise<CapturedFrameResult> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  return sharedClient.request(
    {
      cmd: "wait_for_change",
      sinceSeq: options.sinceSeq,
      timeoutMs,
      ...(options.minChangeRatio !== undefined ? { minChangeRatio: options.minChangeRatio } : {}),
      ...(options.includeImage !== undefined ? { includeImage: options.includeImage } : {})
    },
    timeoutMs + 2_000,
    rootDir
  );
}

export async function cropLatestCapturedFrame(
  rect: CaptureNormalizedRect,
  jpegQuality = 85,
  rootDir?: string
): Promise<CroppedFrameResult> {
  return sharedClient.request(
    { cmd: "crop_latest", rect, jpegQuality },
    5_000,
    rootDir
  );
}

export async function setCaptureBurst(
  durationMs = 1_500,
  rootDir?: string
): Promise<{ burstUntilMs: number }> {
  return sharedClient.request({ cmd: "set_burst", durationMs }, 2_000, rootDir);
}

export async function getCaptureStreamStatus(rootDir?: string): Promise<CaptureStreamStatus> {
  return sharedClient.request({ cmd: "status" }, 2_000, rootDir);
}

export async function stopCaptureStream(rootDir?: string): Promise<{ stopped: boolean }> {
  const res = await sharedClient.request<{ stopped: boolean }>({ cmd: "stop_stream" }, 3_000, rootDir);
  sharedClient.markStreamState(false, null);
  return res;
}

export async function shutdownCaptureHelper(): Promise<void> {
  await sharedClient.shutdown();
}

export interface FastCaptureSnapshot {
  base64: string;
  mimeType: "image/jpeg";
  bytes: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  originX: number;
  originY: number;
  seq: number;
  capturedAtMs: number;
}

export async function tryFastPrimaryJpegScreenshot(options: {
  maxEdge?: number;
  quality?: number;
  rootDir?: string;
}): Promise<FastCaptureSnapshot | null> {
  if (!resolveCaptureHelperBinary(options.rootDir)) {
    return null;
  }

  const maxEdge = typeof options.maxEdge === "number" && options.maxEdge > 0 ? Math.trunc(options.maxEdge) : 0;
  const jpegQuality =
    typeof options.quality === "number" && Number.isFinite(options.quality)
      ? Math.max(20, Math.min(98, Math.trunc(options.quality)))
      : 82;
  // Map maxEdge to maxHeight cleanly; when maxEdge is unset (0), capture full resolution (maxHeight=0).
  const maxHeight = maxEdge > 0 ? Math.min(maxEdge, 900) : 0;
  const desiredKey = `0:${maxHeight}:${jpegQuality}`;

  try {
    if (!sharedClient.isStreamActive() || sharedClient.getStreamConfigKey() !== desiredKey) {
      const monitors = await listCaptureMonitors(options.rootDir).catch(() => []);
      const primary = monitors.find((m) => m.isPrimary) ?? monitors[0];
      const displayIndex = primary?.index ?? 0;
      if (primary) {
        sharedClient.setPrimaryOrigin(primary.left, primary.top);
      }
      await startCaptureStream(
        {
          displayIndex,
          maxHeight,
          jpegQuality,
          idleFps: 2,
          burstFps: 8
        },
        options.rootDir
      );
    }

    let frame = await getLatestCapturedFrame({ includeImage: true }, options.rootDir);
    if (frame.waiting || !frame.imageBase64) {
      frame = await waitForScreenChange(
        { sinceSeq: 0, timeoutMs: 1_500, includeImage: true },
        options.rootDir
      );
    }

    if (
      !frame.imageBase64 ||
      !frame.width ||
      !frame.height ||
      !frame.originalWidth ||
      !frame.originalHeight
    ) {
      return null;
    }

    // If caller asked for a stricter maxEdge than the downscaled width/height, fall back to legacy path.
    if (maxEdge > 0 && Math.max(frame.width, frame.height) > maxEdge) {
      return null;
    }

    const origin = sharedClient.getPrimaryOrigin();
    return {
      base64: frame.imageBase64,
      mimeType: "image/jpeg",
      bytes: frame.jpegBytes ?? Buffer.byteLength(frame.imageBase64, "base64"),
      width: frame.width,
      height: frame.height,
      originalWidth: frame.originalWidth,
      originalHeight: frame.originalHeight,
      originX: origin.x,
      originY: origin.y,
      seq: frame.seq,
      capturedAtMs: frame.capturedAtMs ?? Date.now()
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort non-blocking burst trigger for active capture streams after desktop input actions.
 * Never spawns the daemon if it is not already streaming.
 */
export function triggerCaptureBurstBestEffort(durationMs = 1_500): void {
  if (!sharedClient.isStreamActive()) {
    return;
  }
  void setCaptureBurst(durationMs).catch(() => {});
}

async function ensureStreamForTool(
  options: {
    displayIndex?: number;
    maxHeight?: number;
    jpegQuality?: number;
    rootDir?: string;
  } = {}
): Promise<void> {
  if (!resolveCaptureHelperBinary(options.rootDir)) {
    throw new Error(
      "nomsod-capture binary is not available on this device. Build it with 'npm run build:capture-helper'."
    );
  }
  const hasExplicitConfig =
    options.displayIndex !== undefined ||
    options.maxHeight !== undefined ||
    options.jpegQuality !== undefined;

  if (sharedClient.isStreamActive() && !hasExplicitConfig) {
    return;
  }

  let displayIndex = options.displayIndex;
  if (displayIndex === undefined) {
    const monitors = await listCaptureMonitors(options.rootDir).catch(() => []);
    const primary = monitors.find((m) => m.isPrimary) ?? monitors[0];
    displayIndex = primary?.index ?? 0;
    if (primary) {
      sharedClient.setPrimaryOrigin(primary.left, primary.top);
    }
  }
  const maxHeight = options.maxHeight ?? 900;
  const jpegQuality = options.jpegQuality ?? 80;
  const desiredKey = `${displayIndex}:${maxHeight}:${jpegQuality}`;
  if (sharedClient.isStreamActive() && sharedClient.getStreamConfigKey() === desiredKey) {
    return;
  }

  await startCaptureStream(
    {
      displayIndex,
      maxHeight,
      jpegQuality,
      idleFps: 2,
      burstFps: 8
    },
    options.rootDir
  );
}

export async function waitForScreenChangeAction(options: {
  sinceSeq?: number;
  timeoutMs?: number;
  minChangeRatio?: number;
  includeImage?: boolean;
  displayIndex?: number;
  maxHeight?: number;
  jpegQuality?: number;
  rootDir?: string;
}): Promise<CapturedFrameResult> {
  await ensureStreamForTool({
    displayIndex: options.displayIndex,
    maxHeight: options.maxHeight,
    jpegQuality: options.jpegQuality,
    rootDir: options.rootDir
  });
  const sinceSeq =
    typeof options.sinceSeq === "number" && Number.isFinite(options.sinceSeq) && options.sinceSeq >= 0
      ? Math.trunc(options.sinceSeq)
      : 0;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.max(50, Math.min(30_000, Math.trunc(options.timeoutMs)))
      : 2_000;
  return waitForScreenChange(
    {
      sinceSeq,
      timeoutMs,
      minChangeRatio: options.minChangeRatio,
      includeImage: options.includeImage ?? true
    },
    options.rootDir
  );
}

export async function cropScreenAction(options: {
  x: number;
  y: number;
  w: number;
  h: number;
  jpegQuality?: number;
  displayIndex?: number;
  rootDir?: string;
}): Promise<CroppedFrameResult> {
  await ensureStreamForTool({
    displayIndex: options.displayIndex,
    rootDir: options.rootDir
  });

  const latest = await getLatestCapturedFrame({ includeImage: false }, options.rootDir);
  if (latest.waiting || latest.seq === 0) {
    await waitForScreenChange(
      { sinceSeq: 0, timeoutMs: 2_000, includeImage: false },
      options.rootDir
    );
  }

  const rect: CaptureNormalizedRect = {
    x: Math.max(0, Math.min(999, Math.trunc(options.x))),
    y: Math.max(0, Math.min(999, Math.trunc(options.y))),
    w: Math.max(1, Math.min(1000, Math.trunc(options.w))),
    h: Math.max(1, Math.min(1000, Math.trunc(options.h)))
  };
  const jpegQuality =
    typeof options.jpegQuality === "number" && Number.isFinite(options.jpegQuality)
      ? Math.max(20, Math.min(98, Math.trunc(options.jpegQuality)))
      : 85;
  return cropLatestCapturedFrame(rect, jpegQuality, options.rootDir);
}

import { spawn, execFile, ChildProcess } from "node:child_process";
import { promises as fsp } from "node:fs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { resolveAgentTempDir } from "./temp-dir.js";

const execFileAsync = promisify(execFile);

export interface BrowserLauncherOptions {
  browser?: "chrome" | "edge" | "chromium" | "any";
  executablePath?: string;
  extraArgs?: string[];
  startupTimeoutMs?: number;
  headless?: boolean;
  userDataDir?: string;
  isEphemeral?: boolean;
  diskCacheSizeBytes?: number;
}

export interface LaunchedBrowser {
  process: ChildProcess;
  pid: number;
  port: number;
  webSocketDebuggerUrl: string;
  userDataDir: string;
  isEphemeral: boolean;
  headless: boolean;
  close(options?: { gracefulClose?: () => Promise<void> }): Promise<void>;
}

function getCandidatePaths(browser: "chrome" | "edge" | "chromium" | "any"): string[] {
  const platform = os.platform();
  const candidates: string[] = [];

  if (platform === "win32") {
    const pf = process.env["PROGRAMFILES"] || "C:\\Program Files";
    const pfX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env["LOCALAPPDATA"] || path.join(os.homedir(), "AppData", "Local");

    if (browser === "chrome" || browser === "any") {
      candidates.push(
        path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(pfX86, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")
      );
    }
    if (browser === "edge" || browser === "any") {
      candidates.push(
        path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(pfX86, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe")
      );
    }
    if (browser === "chromium" || browser === "any") {
      candidates.push(
        path.join(localAppData, "Chromium", "Application", "chrome.exe"),
        path.join(pf, "Chromium", "Application", "chrome.exe")
      );
    }
  } else if (platform === "darwin") {
    const homeApps = path.join(os.homedir(), "Applications");
    if (browser === "chrome" || browser === "any") {
      candidates.push(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        path.join(homeApps, "Google Chrome.app/Contents/MacOS/Google Chrome")
      );
    }
    if (browser === "edge" || browser === "any") {
      candidates.push(
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        path.join(homeApps, "Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
      );
    }
    if (browser === "chromium" || browser === "any") {
      candidates.push(
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        path.join(homeApps, "Chromium.app/Contents/MacOS/Chromium")
      );
    }
  } else {
    if (browser === "chrome" || browser === "any") {
      candidates.push(
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/local/bin/google-chrome"
      );
    }
    if (browser === "edge" || browser === "any") {
      candidates.push(
        "/usr/bin/microsoft-edge",
        "/usr/bin/microsoft-edge-stable"
      );
    }
    if (browser === "chromium" || browser === "any") {
      candidates.push(
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium"
      );
    }
  }

  return candidates;
}

export async function locateBrowser(options: BrowserLauncherOptions = {}): Promise<string> {
  if (options.executablePath) {
    try {
      await fsp.access(options.executablePath, fs.constants.X_OK);
      return options.executablePath;
    } catch {
      throw new Error(`Provided browser executable not found or not executable: ${options.executablePath}`);
    }
  }

  const browserType = options.browser || "any";
  const candidates = getCandidatePaths(browserType);

  for (const candidate of candidates) {
    try {
      await fsp.access(candidate, fs.constants.F_OK);
      return candidate;
    } catch {}
  }

  const binaryNames =
    browserType === "chrome"
      ? ["google-chrome", "google-chrome-stable", "chrome"]
      : browserType === "edge"
      ? ["microsoft-edge", "msedge"]
      : browserType === "chromium"
      ? ["chromium", "chromium-browser"]
      : ["google-chrome", "google-chrome-stable", "microsoft-edge", "chromium", "chromium-browser", "chrome", "msedge"];

  for (const bin of binaryNames) {
    try {
      const cmd = os.platform() === "win32" ? "where" : "which";
      const { stdout } = await execFileAsync(cmd, [bin], { windowsHide: true, timeout: 5_000 });
      const resolved = stdout.trim().split(/\r?\n/)[0];
      if (resolved) {
        await fsp.access(resolved, fs.constants.F_OK);
        return resolved;
      }
    } catch {}
  }

  throw new Error(
    `No suitable browser executable found for type "${browserType}" on platform "${os.platform()}". Please install Chrome or Edge.`
  );
}

async function removeEphemeralDirSafely(userDataDir: string, isEphemeral: boolean): Promise<void> {
  if (!isEphemeral) return;
  const tmpRoot = path.resolve(resolveAgentTempDir());
  const resolved = path.resolve(userDataDir);
  const prefix = tmpRoot.endsWith(path.sep) ? tmpRoot : `${tmpRoot}${path.sep}`;
  if (!resolved.startsWith(prefix)) return;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rm(resolved, { recursive: true, force: true });
      return;
    } catch {
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(value);
    };
    const onExit = () => done(true);
    child.once("exit", onExit);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref();
  });
}

export function buildBrowserLaunchArgs(opts: {
  headless: boolean;
  userDataDir: string;
  cacheBytes?: number;
  extraArgs?: string[];
}): string[] {
  return [
    opts.headless ? "--headless=new" : "",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-features=Translate",
    "--disable-blink-features=AutomationControlled",
    !opts.headless ? "--window-size=1280,900" : "",
    opts.cacheBytes ? `--disk-cache-size=${opts.cacheBytes}` : "",
    `--user-data-dir=${opts.userDataDir}`,
    ...(opts.extraArgs || [])
  ].filter(Boolean);
}

export async function launchBrowser(options: BrowserLauncherOptions = {}): Promise<LaunchedBrowser> {
  const executablePath = await locateBrowser(options);
  const headless = options.headless !== false;
  const isEphemeral = options.userDataDir ? options.isEphemeral === true : true;
  const userDataDir = options.userDataDir
    ? path.resolve(options.userDataDir)
    : path.join(resolveAgentTempDir(), `nomsod-browser-profile-${crypto.randomUUID()}`);
  await fsp.mkdir(userDataDir, { recursive: true, mode: 0o700 });

  const cacheBytes =
    typeof options.diskCacheSizeBytes === "number" && options.diskCacheSizeBytes > 0
      ? Math.trunc(options.diskCacheSizeBytes)
      : isEphemeral
        ? undefined
        : 52_428_800;

  const args = buildBrowserLaunchArgs({
    headless,
    userDataDir,
    cacheBytes,
    extraArgs: options.extraArgs
  });

  const child = spawn(executablePath, args, {
    detached: false,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: headless
  });

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderrBuf = (stderrBuf + text).slice(-4096);
  });

  let spawnError: Error | null = null;
  child.on("error", (err) => {
    spawnError = err;
  });

  const formatStderrHint = () => {
    const trimmed = stderrBuf.trim();
    return trimmed ? ` | stderr: ${trimmed.slice(-500)}` : "";
  };

  if (!child.pid) {
    await removeEphemeralDirSafely(userDataDir, isEphemeral);
    throw new Error(`Failed to spawn browser process from ${executablePath}${spawnError ? `: ${(spawnError as Error).message}` : ""}${formatStderrHint()}`);
  }

  const timeoutMs = options.startupTimeoutMs || 12000;
  const startTime = Date.now();
  const activePortFile = path.join(userDataDir, "DevToolsActivePort");

  let port = 0;
  let wsPath = "";

  while (Date.now() - startTime < timeoutMs) {
    if (spawnError) {
      await removeEphemeralDirSafely(userDataDir, isEphemeral);
      throw new Error(`Failed to spawn browser process from ${executablePath}: ${(spawnError as Error).message}${formatStderrHint()}`);
    }
    if (child.exitCode !== null) {
      await removeEphemeralDirSafely(userDataDir, isEphemeral);
      throw new Error(`Browser process exited prematurely with code ${child.exitCode}${formatStderrHint()}`);
    }

    try {
      if (fs.existsSync(activePortFile)) {
        const content = await fsp.readFile(activePortFile, "utf8");
        const lines = content.trim().split(/\r?\n/);
        if (lines.length >= 2 && lines[0] && lines[1]) {
          const parsedPort = parseInt(lines[0], 10);
          if (!isNaN(parsedPort) && parsedPort > 0) {
            port = parsedPort;
            wsPath = lines[1];
            break;
          }
        }
      }
    } catch {}

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (!port) {
    await terminateProcess(child);
    await removeEphemeralDirSafely(userDataDir, isEphemeral);
    throw new Error(`Timed out after ${timeoutMs}ms waiting for browser DevTools port.${formatStderrHint()}`);
  }

  const webSocketDebuggerUrl = `ws://127.0.0.1:${port}${wsPath}`;

  let closed = false;
  const close = async (closeOpts?: { gracefulClose?: () => Promise<void> }) => {
    if (closed) return;
    closed = true;
    try {
      if (closeOpts?.gracefulClose && child.exitCode === null) {
        try {
          await closeOpts.gracefulClose();
        } catch {}
        await waitForChildExit(child, 4_000);
      }
      await terminateProcess(child);
    } finally {
      await removeEphemeralDirSafely(userDataDir, isEphemeral);
    }
  };

  return {
    process: child,
    pid: child.pid,
    port,
    webSocketDebuggerUrl,
    userDataDir,
    isEphemeral,
    headless,
    close
  };
}

async function terminateProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || !child.pid) return;

  if (os.platform() === "win32") {
    try {
      await execFileAsync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, timeout: 5_000 });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    await waitForChildExit(child, 1_500);
  } else {
    try {
      child.kill("SIGTERM");
      const exited = await waitForChildExit(child, 2_500);
      if (!exited && child.exitCode === null) {
        child.kill("SIGKILL");
        await waitForChildExit(child, 1_000);
      }
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
}

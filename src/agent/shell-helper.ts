import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { resolveAgentTempDir } from "./temp-dir.js";

const execFileAsync = promisify(execFile);

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
// Keep EncodedCommand comfortably below Windows command-line limits (~8KB-32KB)
// so large inline scripts never fail with ENAMETOOLONG.
export const MAX_POWERSHELL_ENCODED_CHARS = 6_000;

// Cap individual stdout/stderr streams returned by shell.exec so huge minified
// files or runaway grep output cannot blow past MCP host token limits.
export const DEFAULT_MAX_SHELL_OUTPUT_CHARS = 65_536;
export const MIN_SHELL_OUTPUT_CHARS = 1_024;
export const MAX_SHELL_OUTPUT_CHARS = 262_144;

/**
 * Explicit allowlist of benign non-secret NOMSOD_* environment variables that
 * child shell commands may inherit. All other NOMSOD_* variables are stripped
 * by default (fail-closed) so internal tokens, keys, cookies, or future secrets
 * cannot leak into shell.exec or job.start child processes.
 */
export const ALLOWED_BENIGN_NOMSOD_ENV_KEYS = new Set<string>([
  "NOMSOD_GATEWAY_PORT",
  "NOMSOD_PEER_PORT",
  "NOMSOD_CONTROL_PORT",
  "NOMSOD_PUBLIC_BASE_URL",
  "NOMSOD_CLUSTER_ID",
  "NOMSOD_DEVICE_NAME",
  "NOMSOD_NODE_NAME",
  "NOMSOD_LOG_LEVEL",
  "NOMSOD_ROOT_DIR"
]);

/**
 * Identifies Nomsod's own internal environment variables that should never leak
 * into child shell commands spawned by shell.exec or job.start.
 * Uses an explicit benign allowlist for NOMSOD_* while preserving user-owned
 * non-NOMSOD variables (e.g. PATH, AWS_*, GITHUB_TOKEN).
 */
export function isSensitiveNomsodEnvKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  if (!normalized.startsWith("NOMSOD_")) return false;
  return !ALLOWED_BENIGN_NOMSOD_ENV_KEYS.has(normalized);
}

export function buildScrubbedShellEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  defaults?: Record<string, string>
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  if (defaults) {
    for (const [k, v] of Object.entries(defaults)) {
      out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || isSensitiveNomsodEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}

export function headTailSplitLines(lines: string[], maxLines: number): string[] {
  const limit = Math.max(1, Math.trunc(maxLines));
  if (lines.length <= limit) return lines;
  if (limit <= 2) return lines.slice(-limit);
  const headCount = Math.max(1, Math.floor((limit - 1) * 0.75));
  const tailCount = Math.max(1, limit - 1 - headCount);
  const omitted = lines.length - headCount - tailCount;
  return [
    ...lines.slice(0, headCount),
    `...[output truncated: omitted ${omitted} of ${lines.length} lines; showing first ${headCount} and last ${tailCount} lines]...`,
    ...lines.slice(lines.length - tailCount)
  ];
}

export interface TruncatedShellOutput {
  text: string;
  truncated: boolean;
  totalChars: number;
}

export function truncateShellOutput(
  text: string,
  maxChars: number = DEFAULT_MAX_SHELL_OUTPUT_CHARS
): TruncatedShellOutput {
  const totalChars = text.length;
  const limit = Math.min(
    Math.max(Math.trunc(Number.isFinite(maxChars) ? maxChars : DEFAULT_MAX_SHELL_OUTPUT_CHARS), MIN_SHELL_OUTPUT_CHARS),
    MAX_SHELL_OUTPUT_CHARS
  );
  if (totalChars <= limit) {
    return { text, truncated: false, totalChars };
  }
  const headChars = Math.floor(limit * 0.75);
  const tailChars = Math.max(0, limit - headChars);
  const omitted = totalChars - headChars - tailChars;
  const marker = `\n\n...[output truncated: omitted ${omitted} of ${totalChars} chars; showing first ${headChars} and last ${tailChars} chars]...\n\n`;
  return {
    text: `${text.slice(0, headChars)}${marker}${tailChars > 0 ? text.slice(totalChars - tailChars) : ""}`,
    truncated: true,
    totalChars
  };
}

const POWERSHELL_UTF8_PRELUDE = [
  "$ProgressPreference = \"SilentlyContinue\";",
  "if (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering = 'PlainText' };",
  "$__nomsodUtf8 = New-Object System.Text.UTF8Encoding($false);",
  "[Console]::InputEncoding = $__nomsodUtf8;",
  "[Console]::OutputEncoding = $__nomsodUtf8;",
  "$OutputEncoding = $__nomsodUtf8;"
].join(" ");

let cachedWindowsPowerShell: Promise<string> | undefined;

async function detectWindowsPowerShell(): Promise<string> {
  try {
    await execFileAsync(
      "pwsh.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
      { timeout: 3_000, windowsHide: true }
    );
    return "pwsh.exe";
  } catch {
    return "powershell.exe";
  }
}

export async function resolveWindowsPowerShellExecutable(requestedShell?: string): Promise<string> {
  const normalized = typeof requestedShell === "string" ? requestedShell.trim().toLowerCase() : "";
  if (normalized === "powershell" || normalized === "powershell.exe") {
    return "powershell.exe";
  }
  if (normalized === "pwsh" || normalized === "pwsh.exe") {
    return "pwsh.exe";
  }
  if (!cachedWindowsPowerShell) {
    cachedWindowsPowerShell = detectWindowsPowerShell();
  }
  return cachedWindowsPowerShell;
}

export function resetPowerShellDetectionCache(): void {
  cachedWindowsPowerShell = undefined;
}

export function encodePowerShellCommand(command: string): string {
  return Buffer.from(`${POWERSHELL_UTF8_PRELUDE} ${command}`, "utf16le").toString("base64");
}

export interface ShellInvocation {
  executable: string;
  args: string[];
  cleanup: () => Promise<void>;
  usedTempScript: boolean;
  windowsVerbatimArguments?: boolean;
}

export async function prepareShellInvocation(options: {
  command: string;
  requestedShell?: string;
  platform?: NodeJS.Platform;
  asyncMode?: boolean;
  maxEncodedChars?: number;
}): Promise<ShellInvocation> {
  const platform = options.platform ?? process.platform;
  const requestedShell = typeof options.requestedShell === "string"
    ? options.requestedShell.trim().toLowerCase()
    : "";
  const noopCleanup = async () => {};

  if (platform === "win32") {
    if (requestedShell === "cmd" || requestedShell === "cmd.exe") {
      return {
        executable: process.env.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", `"chcp 65001>nul & ${options.command}"`],
        cleanup: noopCleanup,
        usedTempScript: false,
        windowsVerbatimArguments: true
      };
    }

    const executable = await resolveWindowsPowerShellExecutable(requestedShell);
    const encoded = encodePowerShellCommand(options.command);
    const maxEncodedChars = options.maxEncodedChars ?? MAX_POWERSHELL_ENCODED_CHARS;

    if (encoded.length <= maxEncodedChars) {
      return {
        executable,
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-OutputFormat",
          "Text",
          "-EncodedCommand",
          encoded
        ],
        cleanup: noopCleanup,
        usedTempScript: false
      };
    }

    // Write UTF-8 with BOM so both Windows PowerShell 5.1 and PowerShell 7 parse Thai/UTF-8 cleanly.
    const tempScriptPath = path.join(
      resolveAgentTempDir(),
      `nomsod-cmd-${process.pid}-${crypto.randomUUID()}.ps1`
    );
    const scriptBody = `${POWERSHELL_UTF8_PRELUDE}\r\n${options.command}\r\n`;
    await fs.writeFile(tempScriptPath, Buffer.concat([UTF8_BOM, Buffer.from(scriptBody, "utf8")]));

    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      try {
        await fs.rm(tempScriptPath, { force: true });
      } catch {
        // Ignore best-effort temp cleanup failures
      }
    };

    return {
      executable,
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-OutputFormat",
        "Text",
        "-File",
        tempScriptPath
      ],
      cleanup,
      usedTempScript: true
    };
  }

  // macOS / Linux
  let executable: string;
  let shellFlag = options.asyncMode ? "-c" : "-lc";
  if (options.asyncMode) {
    if (requestedShell === "zsh") {
      executable = "/bin/zsh";
    } else if (requestedShell === "sh") {
      executable = "/bin/sh";
    } else if (requestedShell === "bash") {
      executable = "/bin/bash";
    } else if (platform === "darwin") {
      executable = "/bin/zsh";
      shellFlag = "-lc";
    } else {
      executable = "/bin/bash";
      shellFlag = "-lc";
    }
    try {
      await fs.access(executable);
    } catch {
      executable = "/bin/sh";
      shellFlag = "-c";
    }
  } else {
    if (requestedShell === "sh") {
      executable = "/bin/sh";
      shellFlag = "-c";
    } else {
      executable = requestedShell === "bash" ? "/bin/bash" : "/bin/zsh";
      try {
        await fs.access(executable);
      } catch {
        executable = "/bin/sh";
        shellFlag = "-c";
      }
    }
  }

  return {
    executable,
    args: [shellFlag, options.command],
    cleanup: noopCleanup,
    usedTempScript: false
  };
}

export interface RunShellCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  maxBufferExceeded: boolean;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    void execFileAsync("taskkill", ["/pid", String(pid), "/t", "/f"], {
      windowsHide: true,
      timeout: 5_000
    }).catch(() => {});
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

export function runShellCommand(options: {
  executable: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  maxBufferBytes?: number;
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}): Promise<RunShellCommandResult> {
  const maxBufferBytes = options.maxBufferBytes ?? 8 * 1024 * 1024;
  const isWin = process.platform === "win32";

  return new Promise((resolve) => {
    const child = spawn(options.executable, options.args, {
      cwd: options.cwd,
      detached: !isWin,
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments === true,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env
    });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let maxBufferExceeded = false;
    let settled = false;
    let killGraceTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number, fallbackError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      let finalStderr = stderr;
      if (maxBufferExceeded) {
        const notice = `Command output exceeded maxBuffer (${maxBufferBytes} bytes) and was terminated.`;
        finalStderr = finalStderr ? `${finalStderr}\n${notice}` : notice;
      } else if (timedOut) {
        const notice = `Command timed out after ${options.timeoutMs}ms. Hint: For long-running commands (e.g. >120s builds/installs), use execute_command_async and poll with get_command_status.`;
        finalStderr = finalStderr ? `${finalStderr}\n${notice}` : notice;
      } else if (!finalStderr && exitCode !== 0 && fallbackError) {
        finalStderr = fallbackError;
      }
      resolve({
        exitCode,
        stdout,
        stderr: finalStderr,
        timedOut,
        maxBufferExceeded
      });
    };

    const terminateWithGrace = (reasonExitCode: number) => {
      killProcessTree(child.pid);
      if (!killGraceTimer) {
        killGraceTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {}
          finish(reasonExitCode);
        }, 4_000);
        killGraceTimer.unref();
      }
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateWithGrace(124);
    }, options.timeoutMs);
    timeoutTimer.unref();

    const handleChunk = (chunk: Buffer, isStderr: boolean) => {
      if (settled || maxBufferExceeded) return;
      const currentBytes = isStderr ? stderrBytes : stdoutBytes;
      const remaining = maxBufferBytes - currentBytes;
      if (remaining <= 0) {
        maxBufferExceeded = true;
        terminateWithGrace(1);
        return;
      }
      if (chunk.length > remaining) {
        const slice = chunk.subarray(0, remaining);
        if (isStderr) {
          stderrBytes += slice.length;
          stderr += stderrDecoder.write(slice);
        } else {
          stdoutBytes += slice.length;
          stdout += stdoutDecoder.write(slice);
        }
        maxBufferExceeded = true;
        terminateWithGrace(1);
        return;
      }
      if (isStderr) {
        stderrBytes += chunk.length;
        stderr += stderrDecoder.write(chunk);
      } else {
        stdoutBytes += chunk.length;
        stdout += stdoutDecoder.write(chunk);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => handleChunk(chunk, false));
    child.stderr?.on("data", (chunk: Buffer) => handleChunk(chunk, true));

    child.on("error", (err) => {
      finish(1, err.message);
    });

    child.on("close", (code) => {
      const exitCode =
        timedOut ? 124 : maxBufferExceeded ? 1 : typeof code === "number" ? code : 1;
      finish(exitCode);
    });
  });
}

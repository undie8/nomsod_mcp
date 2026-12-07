import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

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
        args: ["/d", "/s", "/c", `chcp 65001>nul & ${options.command}`],
        cleanup: noopCleanup,
        usedTempScript: false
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
          "-EncodedCommand",
          encoded
        ],
        cleanup: noopCleanup,
        usedTempScript: false
      };
    }

    // Write UTF-8 with BOM so both Windows PowerShell 5.1 and PowerShell 7 parse Thai/UTF-8 cleanly.
    const tempScriptPath = path.join(
      os.tmpdir(),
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
        "-File",
        tempScriptPath
      ],
      cleanup,
      usedTempScript: true
    };
  }

  // macOS / Linux
  let executable: string;
  if (options.asyncMode) {
    executable = requestedShell === "zsh"
      ? "/bin/zsh"
      : requestedShell === "sh"
        ? "/bin/sh"
        : "/bin/bash";
  } else {
    executable = requestedShell === "bash" ? "/bin/bash" : "/bin/zsh";
    try {
      await fs.access(executable);
    } catch {
      executable = "/bin/sh";
    }
  }

  return {
    executable,
    args: [options.asyncMode ? "-c" : "-lc", options.command],
    cleanup: noopCleanup,
    usedTempScript: false
  };
}

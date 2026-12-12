import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SearchParams, SearchResult } from "../shared/search-types.js";

const NATIVE_BIN_NAME = process.platform === "win32" ? "nomsod-native.exe" : "nomsod-native";
const MAX_NATIVE_STDOUT_BYTES = 4 * 1024 * 1024;
const MODULE_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMPLEX_PATTERN_RE = /[\/\\{\[]|\*\*/;

export interface NativeHelperProbe {
  available: boolean;
  binaryPath?: string;
  version?: string;
  capabilities: string[];
}

export function resolveNativeHelperBinary(rootDir = process.cwd()): string | null {
  const override = process.env.NOMSOD_NATIVE_BIN?.trim();
  if (override) {
    const lower = override.toLowerCase();
    if (lower === "0" || lower === "false" || lower === "off" || lower === "none") {
      return null;
    }
    return existsSync(override) ? override : null;
  }

  const platformDir = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  const roots = Array.from(new Set([path.resolve(rootDir), MODULE_ROOT_DIR]));
  const candidates: string[] = [];
  for (const base of roots) {
    candidates.push(
      path.join(base, "native", "nomsod-native", "target", "release", NATIVE_BIN_NAME),
      path.join(base, "build", platformDir, NATIVE_BIN_NAME),
      path.join(base, "build", NATIVE_BIN_NAME)
    );
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(path.join(localAppData, "Nomsod MCP", NATIVE_BIN_NAME));
  } else {
    candidates.push(path.join(os.homedir(), ".local", "share", "nomsod-mcp", NATIVE_BIN_NAME));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function runNativeSubcommand(
  binaryPath: string,
  subcommand: string,
  stdinPayload: string | null,
  timeoutMs: number
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(binaryPath, [subcommand], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true
      });
    } catch {
      done(null);
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      done(null);
    }, Math.max(500, timeoutMs));
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_NATIVE_STDOUT_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {}
        done(null);
        return;
      }
      chunks.push(chunk);
    });

    child.on("error", () => done(null));
    child.on("close", (code) => {
      if (code !== 0) {
        done(null);
        return;
      }
      done(Buffer.concat(chunks).toString("utf8").trim());
    });

    child.stdin.on("error", () => {});
    if (stdinPayload !== null) {
      child.stdin.end(stdinPayload, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

export async function probeNativeHelper(rootDir = process.cwd()): Promise<NativeHelperProbe> {
  const binaryPath = resolveNativeHelperBinary(rootDir);
  if (!binaryPath) {
    return { available: false, capabilities: [] };
  }
  const stdout = await runNativeSubcommand(binaryPath, "version", null, 2_000);
  if (!stdout) {
    return { available: false, binaryPath, capabilities: [] };
  }
  try {
    const parsed = JSON.parse(stdout) as { version?: unknown; capabilities?: unknown };
    return {
      available: true,
      binaryPath,
      version: typeof parsed.version === "string" ? parsed.version : undefined,
      capabilities: Array.isArray(parsed.capabilities)
        ? parsed.capabilities.filter((c): c is string => typeof c === "string")
        : []
    };
  } catch {
    return { available: false, binaryPath, capabilities: [] };
  }
}

export async function tryNativeSearch(
  params: SearchParams,
  rootPath: string,
  maxResults: number,
  maxFileSize: number,
  timeoutMs: number
): Promise<SearchResult | null> {
  // JS RegExp semantics (lookbehind, flags, backreferences) and path/advanced globs stay on the TS engine.
  if (params.isRegex) return null;
  if (!params.query) return null;
  if (params.pattern && COMPLEX_PATTERN_RE.test(params.pattern)) return null;

  const binaryPath = resolveNativeHelperBinary();
  if (!binaryPath) return null;

  const payload = JSON.stringify({
    path: rootPath,
    query: params.query,
    ...(params.pattern ? { pattern: params.pattern } : {}),
    caseSensitive: params.caseSensitive === true,
    maxResults,
    maxFileSize,
    includeHidden: params.includeHidden === true,
    timeoutMs
  });

  const stdout = await runNativeSubcommand(binaryPath, "search", payload, timeoutMs + 2_000);
  if (!stdout) return null;

  try {
    const parsed = JSON.parse(stdout) as SearchResult;
    if (
      !parsed ||
      !Array.isArray(parsed.matches) ||
      typeof parsed.totalMatches !== "number" ||
      typeof parsed.totalFilesScanned !== "number" ||
      typeof parsed.truncated !== "boolean"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

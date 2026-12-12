import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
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

export interface NativeTreeSummaryParams {
  path: string;
  includeHidden?: boolean;
  maxDepth?: number;
  maxEntries?: number;
  topLargest?: number;
  timeoutMs?: number;
}

export interface NativeTreeSummaryResult {
  path: string;
  fileCount: number;
  dirCount: number;
  totalBytes: number;
  truncated: boolean;
  timedOut: boolean;
  skippedIgnoredDirs: number;
  extensionCounts: Record<string, number>;
  topLargestFiles: Array<{ path: string; bytes: number }>;
  engine: "native" | "ts";
}

const TREE_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "coverage"
]);

export async function tryNativeTreeSummary(
  params: NativeTreeSummaryParams
): Promise<NativeTreeSummaryResult | null> {
  const binaryPath = resolveNativeHelperBinary();
  if (!binaryPath) return null;

  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 500), 60_000)
      : 10_000;

  const payload = JSON.stringify({
    path: params.path,
    includeHidden: params.includeHidden === true,
    ...(typeof params.maxDepth === "number" ? { maxDepth: params.maxDepth } : {}),
    ...(typeof params.maxEntries === "number" ? { maxEntries: params.maxEntries } : {}),
    ...(typeof params.topLargest === "number" ? { topLargest: params.topLargest } : {}),
    timeoutMs
  });

  const stdout = await runNativeSubcommand(binaryPath, "tree", payload, timeoutMs + 2_000);
  if (!stdout) return null;

  try {
    const parsed = JSON.parse(stdout) as Omit<NativeTreeSummaryResult, "engine">;
    if (
      !parsed ||
      typeof parsed.fileCount !== "number" ||
      typeof parsed.dirCount !== "number" ||
      typeof parsed.totalBytes !== "number" ||
      typeof parsed.truncated !== "boolean" ||
      typeof parsed.timedOut !== "boolean" ||
      !parsed.extensionCounts ||
      typeof parsed.extensionCounts !== "object" ||
      !Array.isArray(parsed.topLargestFiles)
    ) {
      return null;
    }
    return { ...parsed, engine: "native" };
  } catch {
    return null;
  }
}

export async function summarizeDirectoryTree(
  params: NativeTreeSummaryParams
): Promise<NativeTreeSummaryResult> {
  const nativeResult = await tryNativeTreeSummary(params);
  if (nativeResult) return nativeResult;

  const rootPath = path.resolve(params.path);
  const rootStat = await fs.stat(rootPath);
  if (!rootStat.isDirectory()) {
    throw new Error(`Not a directory: ${rootPath}`);
  }

  const includeHidden = params.includeHidden === true;
  const maxDepth =
    typeof params.maxDepth === "number" && Number.isFinite(params.maxDepth) && params.maxDepth >= 0
      ? Math.min(Math.trunc(params.maxDepth), 32)
      : 8;
  const maxEntries =
    typeof params.maxEntries === "number" && Number.isFinite(params.maxEntries) && params.maxEntries >= 1
      ? Math.min(Math.trunc(params.maxEntries), 200_000)
      : 20_000;
  const topLargest =
    typeof params.topLargest === "number" && Number.isFinite(params.topLargest) && params.topLargest >= 0
      ? Math.min(Math.trunc(params.topLargest), 50)
      : 10;
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs >= 1
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 500), 60_000)
      : 10_000;
  const deadline = Date.now() + timeoutMs;

  const summary: NativeTreeSummaryResult = {
    path: rootPath,
    fileCount: 0,
    dirCount: 0,
    totalBytes: 0,
    truncated: false,
    timedOut: false,
    skippedIgnoredDirs: 0,
    extensionCounts: {},
    topLargestFiles: [],
    engine: "ts"
  };

  const recordLargest = (relPath: string, bytes: number) => {
    if (topLargest === 0) return;
    if (summary.topLargestFiles.length === topLargest) {
      const last = summary.topLargestFiles[summary.topLargestFiles.length - 1]!;
      if (bytes < last.bytes || (bytes === last.bytes && relPath >= last.path)) {
        return;
      }
    }
    summary.topLargestFiles.push({ path: relPath, bytes });
    summary.topLargestFiles.sort(
      (a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    );
    if (summary.topLargestFiles.length > topLargest) {
      summary.topLargestFiles.length = topLargest;
    }
  };

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (summary.truncated || summary.timedOut) return;
    if (Date.now() >= deadline) {
      summary.timedOut = true;
      return;
    }
    let names: string[];
    try {
      names = (await fs.readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (Date.now() >= deadline) {
        summary.timedOut = true;
        return;
      }
      if (!includeHidden && name.startsWith(".")) continue;
      const fullPath = path.join(dir, name);
      let st;
      try {
        st = await fs.lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (TREE_IGNORED_DIRS.has(name)) {
          summary.skippedIgnoredDirs += 1;
          continue;
        }
        if (summary.fileCount + summary.dirCount >= maxEntries) {
          summary.truncated = true;
          return;
        }
        summary.dirCount += 1;
        if (depth < maxDepth) {
          await walk(fullPath, depth + 1);
        }
      } else if (st.isFile()) {
        if (summary.fileCount + summary.dirCount >= maxEntries) {
          summary.truncated = true;
          return;
        }
        summary.fileCount += 1;
        summary.totalBytes += st.size;
        const ext = path.extname(name).toLowerCase() || "(none)";
        summary.extensionCounts[ext] = (summary.extensionCounts[ext] ?? 0) + 1;
        const rel = path.relative(rootPath, fullPath).replace(/\\/g, "/");
        recordLargest(rel, st.size);
      }
    }
  };

  await walk(rootPath, 0);
  return summary;
}

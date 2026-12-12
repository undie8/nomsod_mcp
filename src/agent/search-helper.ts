import { promises as fs } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { SearchMatch, SearchParams, SearchResult } from "../shared/search-types.js";
import { tryNativeSearch } from "./native-helper.js";

const DEFAULT_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".cache",
  "coverage",
  "tmp",
  "target",
  ".venv",
  "release-build"
]);

const DEFAULT_MAX_RESULTS = 50;
const ABSOLUTE_MAX_RESULTS = 200;
const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_REPORTED_SKIPPED_LARGE_FILES = 20;
const BINARY_CHECK_BYTES = 8192; // 8KB check for null bytes

function compileFileFilter(pattern?: string): (fileName: string) => boolean {
  if (!pattern) return () => true;

  const patterns = pattern
    .split(",")
    .map(p => p.trim())
    .filter(Boolean);

  if (patterns.length === 0) return () => true;

  const regexes = patterns.map(p => {
    if (p.includes("*") || p.includes("?")) {
      const escaped = p
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".");
      return new RegExp(`(?:^|/)${escaped}$`, "i");
    }
    if (p.startsWith(".")) {
      const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`${escaped}$`, "i");
    }
    if (p.includes(".")) {
      const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|/)${escaped}$`, "i");
    }
    const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|/|\\.)${escaped}$`, "i");
  });

  return (fileName: string) => regexes.some(rx => rx.test(fileName.replace(/\\/g, "/")));
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const checkLength = Math.min(buffer.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < checkLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function normalizeFilePath(filePath: string, rootPath: string): string {
  const rel = path.relative(rootPath, filePath);
  return rel.split(path.sep).join("/");
}

async function searchFilesWorker(
  currentDir: string,
  rootPath: string,
  queryRegex: RegExp,
  fileFilter: (name: string) => boolean,
  maxResults: number,
  maxFileSize: number,
  ignoredDirs: Set<string>,
  includeHidden: boolean,
  deadlineMs: number,
  state: {
    totalFilesScanned: number;
    matches: SearchMatch[];
    truncated: boolean;
    timedOut: boolean;
    skippedLargeFileCount: number;
    skippedLargeFiles: string[];
  }
): Promise<void> {
  if (state.matches.length >= maxResults || state.truncated) return;
  if (performance.now() >= deadlineMs) {
    state.truncated = true;
    state.timedOut = true;
    return;
  }

  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  const subDirs: string[] = [];

  for (const entry of entries) {
    if (state.matches.length >= maxResults) {
      state.truncated = true;
      return;
    }
    if (performance.now() >= deadlineMs) {
      state.truncated = true;
      state.timedOut = true;
      return;
    }

    const fullPath = path.join(currentDir, entry.name);

    if (entry.isDirectory()) {
      const isHidden = entry.name.startsWith(".") && entry.name !== "." && entry.name !== "..";
      if (ignoredDirs.has(entry.name) || (!includeHidden && isHidden)) {
        continue;
      }
      subDirs.push(fullPath);
    } else if (entry.isFile()) {
      if (!fileFilter(entry.name)) continue;

      let stats;
      try {
        stats = await fs.stat(fullPath);
      } catch {
        continue;
      }

      if (stats.size > maxFileSize) {
        state.skippedLargeFileCount++;
        if (state.skippedLargeFiles.length < MAX_REPORTED_SKIPPED_LARGE_FILES) {
          state.skippedLargeFiles.push(normalizeFilePath(fullPath, rootPath));
        }
        continue;
      }

      state.totalFilesScanned++;

      try {
        const buffer = await fs.readFile(fullPath);
        if (isBinaryBuffer(buffer)) continue;

        const content = buffer.toString("utf8");
        const lines = content.split(/\r\n|\n|\r/);

        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
          if (state.matches.length >= maxResults) {
            state.truncated = true;
            break;
          }
          if ((lineIdx & 1023) === 1023 && performance.now() >= deadlineMs) {
            state.truncated = true;
            state.timedOut = true;
            break;
          }

          const lineText = lines[lineIdx];
          queryRegex.lastIndex = 0;
          const matchResult = queryRegex.exec(lineText);

          if (matchResult) {
            const column = matchResult.index + 1;
            const preview = lineText.trim();
            const relFile = normalizeFilePath(fullPath, rootPath);

            state.matches.push({
              file: relFile,
              line: lineIdx + 1,
              column,
              preview: preview.length > 160 ? preview.slice(0, 160) + "..." : preview
            });

            if (state.matches.length >= maxResults) {
              state.truncated = true;
              break;
            }
          }
        }
      } catch {
        continue;
      }
    }
  }

  for (const subDir of subDirs) {
    if (state.matches.length >= maxResults || state.truncated) {
      state.truncated = true;
      break;
    }
    await searchFilesWorker(
      subDir,
      rootPath,
      queryRegex,
      fileFilter,
      maxResults,
      maxFileSize,
      ignoredDirs,
      includeHidden,
      deadlineMs,
      state
    );
  }
}

export async function searchFiles(params: SearchParams): Promise<SearchResult> {
  const startTime = performance.now();
  const rootPath = path.resolve(params.path || process.cwd());

  const rawMaxResults = typeof params.maxResults === "number" ? params.maxResults : DEFAULT_MAX_RESULTS;
  const maxResults = Math.min(Math.max(Math.trunc(rawMaxResults), 1), ABSOLUTE_MAX_RESULTS);

  let queryRegex: RegExp;
  if (params.isRegex) {
    const flags = params.caseSensitive ? "g" : "gi";
    queryRegex = new RegExp(params.query, flags);
  } else {
    const escaped = params.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const flags = params.caseSensitive ? "g" : "gi";
    queryRegex = new RegExp(escaped, flags);
  }

  const fileFilter = compileFileFilter(params.pattern);

  const includeHidden = params.includeHidden === true;
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 500), 60_000)
      : DEFAULT_SEARCH_TIMEOUT_MS;
  const deadlineMs = startTime + timeoutMs;

  const state = {
    totalFilesScanned: 0,
    matches: [] as SearchMatch[],
    truncated: false,
    timedOut: false,
    skippedLargeFileCount: 0,
    skippedLargeFiles: [] as string[]
  };

  let rootStats;
  try {
    rootStats = await fs.stat(rootPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code || "ENOENT";
    throw new Error(`Search path not found: ${rootPath} (${code})`);
  }

  if (!rootStats.isFile() && !rootStats.isDirectory()) {
    throw new Error(`Search path must be a file or directory: ${rootPath}`);
  }

  const nativeResult = await tryNativeSearch(
    params,
    rootPath,
    maxResults,
    DEFAULT_MAX_FILE_SIZE,
    timeoutMs
  );
  if (nativeResult) {
    return nativeResult;
  }

  if (rootStats.isFile()) {
    const fileName = path.basename(rootPath);
    if (fileFilter(fileName)) {
      if (rootStats.size > DEFAULT_MAX_FILE_SIZE) {
        state.skippedLargeFileCount++;
        state.skippedLargeFiles.push(fileName);
      } else {
        state.totalFilesScanned++;
        const buffer = await fs.readFile(rootPath);
        if (!isBinaryBuffer(buffer)) {
          const content = buffer.toString("utf8");
          const lines = content.split(/\r\n|\n|\r/);
          for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            if (state.matches.length >= maxResults) {
              state.truncated = true;
              break;
            }
            if ((lineIdx & 1023) === 1023 && performance.now() >= deadlineMs) {
              state.truncated = true;
              state.timedOut = true;
              break;
            }
            const lineText = lines[lineIdx];
            queryRegex.lastIndex = 0;
            const matchResult = queryRegex.exec(lineText);
            if (matchResult) {
              const preview = lineText.trim();
              state.matches.push({
                file: fileName,
                line: lineIdx + 1,
                column: matchResult.index + 1,
                preview: preview.length > 160 ? preview.slice(0, 160) + "..." : preview
              });
            }
          }
        }
      }
    }
  } else if (rootStats.isDirectory()) {
    await searchFilesWorker(
      rootPath,
      rootPath,
      queryRegex,
      fileFilter,
      maxResults,
      DEFAULT_MAX_FILE_SIZE,
      DEFAULT_IGNORED_DIRS,
      includeHidden,
      deadlineMs,
      state
    );
  } else {
    throw new Error(`Search path must be a file or directory: ${rootPath}`);
  }

  const endTime = performance.now();
  const durationMs = Math.round(endTime - startTime);

  return {
    matches: state.matches,
    totalMatches: state.matches.length,
    totalFilesScanned: state.totalFilesScanned,
    durationMs,
    truncated: state.truncated,
    ...(state.timedOut ? { timedOut: true } : {}),
    skippedLargeFileCount: state.skippedLargeFileCount,
    ...(state.skippedLargeFileCount > 0
      ? {
          skippedLargeFiles: state.skippedLargeFiles,
          maxFileSizeBytes: DEFAULT_MAX_FILE_SIZE
        }
      : {})
  };
}

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function getWindowsSysRoot(): string {
  return (process.env.SystemRoot || process.env.WINDIR || "C:/Windows")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function getWindowsSystemPrefixes(): string[] {
  const sysRoot = getWindowsSysRoot();
  return [
    `${sysRoot}/system32/config/`,
    `${sysRoot}/system32/drivers/etc/`,
    `${sysRoot}/sysnative/config/`,
    `${sysRoot}/sysnative/drivers/etc/`,
    `${sysRoot}/syswow64/config/`,
    `${sysRoot}/syswow64/drivers/etc/`
  ];
}

function isLocalLoopbackHost(host: string): boolean {
  const rawLower = host.toLowerCase();
  const lower = rawLower === "." ? "." : rawLower.replace(/\.+$/, "");
  if (
    lower === "localhost" ||
    lower === "." ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower === "0:0:0:0:0:0:0:1" ||
    lower === "0--1.ipv6-literal.net"
  ) {
    return true;
  }
  if (lower.startsWith("127.")) {
    return true;
  }
  const localHostname = os.hostname().trim().toLowerCase();
  if (localHostname && lower === localHostname) {
    return true;
  }
  return false;
}

const SENSITIVE_SYSTEM_PATH_PREFIXES = [
  "/etc/",
  "/private/etc/",
  "/boot/",
  "/sys/",
  "/proc/",
  "/dev/",
  "/usr/lib/systemd/",
  "/lib/systemd/",
  "c:/windows/system32/config/",
  "c:/windows/system32/drivers/etc/",
  "c:/windows/syswow64/config/",
  "c:/windows/syswow64/drivers/etc/"
];

const SENSITIVE_SYSTEM_EXACT_PATHS = new Set([
  "/var/run/docker.sock",
  "/private/var/run/docker.sock",
  "/run/docker.sock"
]);

const BLOCKED_TEXT_WRITE_EXTENSIONS = new Set([
  ".sqlite",
  ".sqlite3",
  ".sqlite-wal",
  ".sqlite-shm",
  ".db-wal",
  ".db-shm",
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".dylib",
  ".so",
  ".wasm",
  ".bin",
  ".class",
  ".pyc"
]);

function resolveRealPathOrAncestor(absPath: string): string {
  try {
    return fs.realpathSync(absPath);
  } catch {
    const remainder: string[] = [];
    let current = absPath;
    for (let i = 0; i < 32; i++) {
      const parent = path.dirname(current);
      if (parent === current) break;
      remainder.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = fs.realpathSync(current);
        return path.join(realParent, ...remainder);
      } catch {}
    }
    return absPath;
  }
}

function checkSingleSystemPathCandidate(candidatePath: string, originalTarget: string): void {
  const slashed = candidatePath.replace(/\\/g, "/");
  if (/^\/\/[?.]\//.test(slashed)) {
    const afterPrefix = slashed.replace(/^\/\/[?.]\//, "");
    if (!/^[a-zA-Z]:\//.test(afterPrefix) && !/^unc\//i.test(afterPrefix)) {
      throw new Error(
        `Refusing write to raw Windows device path: ${originalTarget}. Use an explicit shell command if raw device access is truly intended.`
      );
    }
  }
  const normalized = slashed.replace(/^\/\/[?.]\//, "");
  let lower = normalized.toLowerCase();
  let isLocalAdminShare = false;

  const uncMatch = normalized.match(/^(?:\/\/|unc\/)([^/]+)\/([^/]+)(?:\/(.*))?$/i);
  if (uncMatch && isLocalLoopbackHost(uncMatch[1])) {
    const share = uncMatch[2].toLowerCase();
    const rawRest = uncMatch[3] || "";
    const normRest = path.posix.normalize(`/${rawRest}`).replace(/^\/+/, "");
    if (share === "admin$") {
      isLocalAdminShare = true;
      lower = normRest ? `${getWindowsSysRoot()}/${normRest.toLowerCase()}` : getWindowsSysRoot();
    } else if (/^[a-z]\$$/.test(share)) {
      lower = `${share[0]}:/${normRest.toLowerCase()}`;
    }
  }

  if (SENSITIVE_SYSTEM_EXACT_PATHS.has(lower)) {
    throw new Error(
      `Refusing write to sensitive system path: ${originalTarget}. Edit system sockets/configs explicitly via shell if intended.`
    );
  }
  const allPrefixes = [...SENSITIVE_SYSTEM_PATH_PREFIXES, ...getWindowsSystemPrefixes()];
  for (const prefix of allPrefixes) {
    if (lower.startsWith(prefix) || `${lower}/` === prefix) {
      throw new Error(
        `Refusing write to sensitive system directory (${prefix}): ${originalTarget}. Use an explicit shell command if system modification is truly intended.`
      );
    }
  }
  if (isLocalAdminShare) {
    throw new Error(
      `Refusing write to sensitive Windows admin$ system share: ${originalTarget}. Use an explicit shell command if system modification is truly intended.`
    );
  }
}

function normalizeWindowsDriveCandidate(targetPath: string): string {
  const drive = targetPath.slice(0, 2);
  const rest = targetPath.slice(2).replace(/\\/g, "/");
  return `${drive}${path.posix.normalize(rest.startsWith("/") ? rest : `/${rest}`)}`;
}

/**
 * Guards file write/restore operations against OS-protected sensitive system paths
 * (checking both lexical and resolved real/ancestor paths) without blocking
 * legitimate binary or backup extensions.
 */
export function assertSafeSystemWritePath(targetPath: string): void {
  if (/^(\\\\|\/\/)/.test(targetPath)) {
    checkSingleSystemPathCandidate(targetPath, targetPath);
  } else if (/^[a-zA-Z]:[\\/]/.test(targetPath)) {
    checkSingleSystemPathCandidate(normalizeWindowsDriveCandidate(targetPath), targetPath);
  } else if (targetPath.startsWith("/")) {
    checkSingleSystemPathCandidate(path.posix.normalize(targetPath), targetPath);
  }
  const lexical = path.resolve(targetPath);
  checkSingleSystemPathCandidate(lexical, targetPath);
  const real = resolveRealPathOrAncestor(lexical);
  if (real !== lexical) {
    checkSingleSystemPathCandidate(real, targetPath);
  }
}

function checkSingleTextWriteCandidate(candidatePath: string, originalTarget: string): void {
  checkSingleSystemPathCandidate(candidatePath, originalTarget);

  const normalized = candidatePath
    .replace(/\\/g, "/")
    .replace(/^\/\/[?.]\//, "");
  const lower = normalized.toLowerCase();

  const base = path.posix.basename(lower);
  const ext = path.posix.extname(base);
  if (
    base.endsWith(".sqlite-wal") ||
    base.endsWith(".sqlite-shm") ||
    base.endsWith(".db-wal") ||
    base.endsWith(".db-shm")
  ) {
    throw new Error(
      `Refusing text write to SQLite sidecar file (${base}): ${originalTarget}. Editing WAL/SHM files as text will corrupt the database.`
    );
  }
  if (ext && BLOCKED_TEXT_WRITE_EXTENSIONS.has(ext)) {
    throw new Error(
      `Refusing UTF-8 text write to binary/opaque file extension "${ext}": ${originalTarget}. Use write_binary_file for binary assets.`
    );
  }
}

/**
 * Guards UTF-8 text write/patch operations against sensitive OS paths
 * and opaque binary / SQLite WAL sidecar files (including via symlinks).
 */
export function assertSafeTextWriteTarget(targetPath: string): void {
  if (/^(\\\\|\/\/)/.test(targetPath)) {
    checkSingleTextWriteCandidate(targetPath, targetPath);
  } else if (/^[a-zA-Z]:[\\/]/.test(targetPath)) {
    checkSingleTextWriteCandidate(normalizeWindowsDriveCandidate(targetPath), targetPath);
  } else if (targetPath.startsWith("/")) {
    checkSingleTextWriteCandidate(path.posix.normalize(targetPath), targetPath);
  }
  const lexical = path.resolve(targetPath);
  checkSingleTextWriteCandidate(lexical, targetPath);
  const real = resolveRealPathOrAncestor(lexical);
  if (real !== lexical) {
    checkSingleTextWriteCandidate(real, targetPath);
  }
}

export type PatchMatchStrategy = "exact" | "line_trimmed" | "unicode_normalized";

export interface FuzzyReplacementResult {
  content: string;
  strategy: PatchMatchStrategy;
  actualOccurrences: number;
}

function normalizeTypographicUnicode(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, "\"")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u00A0/g, " ");
}

function findLineTrimmedSpans(
  content: string,
  oldText: string
): Array<{ start: number; end: number }> {
  const rawLines = content.split(/\r?\n/);
  const strippedOld = oldText.replace(/\r?\n$/, "");
  const targetLines = strippedOld.split(/\r?\n/).map(l => l.trim());
  if (targetLines.length === 0) return [];
  const lineStarts: number[] = [];
  const lineEnds: number[] = [];
  let pos = 0;
  for (let i = 0; i < rawLines.length; i++) {
    lineStarts.push(pos);
    const len = rawLines[i]!.length;
    lineEnds.push(pos + len);
    pos += len;
    if (content[pos] === "\r" && content[pos + 1] === "\n") {
      pos += 2;
    } else if (content[pos] === "\n") {
      pos += 1;
    }
  }

  const trimmedLines = rawLines.map(l => l.trim());
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= trimmedLines.length - targetLines.length; i++) {
    let matched = true;
    for (let j = 0; j < targetLines.length; j++) {
      if (trimmedLines[i + j] !== targetLines[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      spans.push({
        start: lineStarts[i]!,
        end: lineEnds[i + targetLines.length - 1]!
      });
      i += targetLines.length - 1;
    }
  }
  return spans;
}

function applySpans(
  content: string,
  spans: Array<{ start: number; end: number }>,
  replacement: string
): string {
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += content.slice(cursor, span.start) + replacement;
    cursor = span.end;
  }
  out += content.slice(cursor);
  return out;
}

/**
 * Applies a replacement with ordered deterministic fallback strategies:
 * 1. exact
 * 2. line_trimmed (ignores leading/trailing indentation differences per line)
 * 3. unicode_normalized (normalizes smart quotes, en/em dashes, NBSP)
 *
 * Returns null if no strategy matches the exact expected occurrence count.
 */
export function applyFuzzyReplacement(
  content: string,
  oldText: string,
  newText: string,
  expectedOccurrences: number
): FuzzyReplacementResult | null {
  const exactCount = content.split(oldText).length - 1;
  if (exactCount === expectedOccurrences) {
    return {
      content: content.split(oldText).join(newText),
      strategy: "exact",
      actualOccurrences: exactCount
    };
  }
  // Never bypass an ambiguous exact match count with a looser strategy
  if (exactCount > 0) {
    return null;
  }

  if (oldText.trim().length > 0) {
    const spans = findLineTrimmedSpans(content, oldText);
    if (spans.length === expectedOccurrences) {
      const replacement = oldText.endsWith("\n") && newText.endsWith("\n")
        ? newText.replace(/\r?\n$/, "")
        : newText;
      return {
        content: applySpans(content, spans, replacement),
        strategy: "line_trimmed",
        actualOccurrences: spans.length
      };
    }
  }

  const normContent = normalizeTypographicUnicode(content);
  const normOld = normalizeTypographicUnicode(oldText);
  if (normOld.length > 0 && normContent.length === content.length) {
    const spans: Array<{ start: number; end: number }> = [];
    let searchFrom = 0;
    while (true) {
      const idx = normContent.indexOf(normOld, searchFrom);
      if (idx === -1) break;
      spans.push({ start: idx, end: idx + normOld.length });
      searchFrom = idx + normOld.length;
    }
    if (spans.length === expectedOccurrences) {
      return {
        content: applySpans(content, spans, newText),
        strategy: "unicode_normalized",
        actualOccurrences: spans.length
      };
    }
  }

  return null;
}

export interface FastSyntaxLintResult {
  ok: boolean;
  linter: "json" | "node-check";
  errors: string[];
}

/**
 * Fast, local-only syntax verification after write/patch.
 * Never executes user code: uses JSON.parse for .json and `node --check` for .js/.mjs/.cjs.
 */
export async function runFastSyntaxLint(
  filePath: string,
  content: string
): Promise<FastSyntaxLintResult | null> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(content);
      return { ok: true, linter: "json", errors: [] };
    } catch (err) {
      return {
        ok: false,
        linter: "json",
        errors: [err instanceof Error ? err.message : String(err)]
      };
    }
  }
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    try {
      await execFileAsync(process.execPath, ["--check", path.resolve(filePath)], {
        timeout: 3_000,
        windowsHide: true
      });
      return { ok: true, linter: "node-check", errors: [] };
    } catch (err: unknown) {
      const stderr = err && typeof err === "object" && typeof (err as { stderr?: unknown }).stderr === "string" ? (err as { stderr: string }).stderr.trim() : "";
      const msg = stderr || (err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        linter: "node-check",
        errors: [msg.slice(0, 1200)]
      };
    }
  }
  return null;
}

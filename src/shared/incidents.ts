import { existsSync, openSync, readSync, closeSync, renameSync, statSync } from "node:fs";
import path from "node:path";

export interface IncidentsSummary {
  exists: boolean;
  filePath: string;
  bytes: number;
  totalLines: number;
  truncated: boolean;
  recent: string[];
}

export interface ArchiveIncidentsResult {
  ok: boolean;
  archived: boolean;
  filePath: string;
  archivePath?: string;
}

const MAX_READ_BYTES = 128 * 1024;

function resolveIncidentsPath(logDirInput?: string): { logDir: string; filePath: string } {
  const logDir =
    logDirInput?.trim() ||
    process.env.NOMSOD_LOG_DIR?.trim() ||
    path.resolve("data", "logs");
  return { logDir, filePath: path.join(logDir, "incidents.log") };
}

/**
 * Atomically archives `incidents.log` to `incidents.<YYYYMMDD-HHmmss>.log`
 * so operators can acknowledge and clear historical alerts cleanly.
 */
export function archiveIncidentsFile(logDirInput?: string): ArchiveIncidentsResult {
  const { logDir, filePath } = resolveIncidentsPath(logDirInput);
  if (!existsSync(filePath)) {
    return { ok: true, archived: false, filePath };
  }
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let archivePath = path.join(logDir, `incidents.${stamp}.log`);
  let suffix = 1;
  while (existsSync(archivePath)) {
    archivePath = path.join(logDir, `incidents.${stamp}-${suffix}.log`);
    suffix += 1;
  }
  renameSync(filePath, archivePath);
  return { ok: true, archived: true, filePath, archivePath };
}

/**
 * Reads a bounded tail summary of the non-rotating `incidents.log` file.
 * Safe to call from Supervisor dashboard, doctor, and tests.
 */
export function readIncidentsSummary(
  logDirInput?: string,
  maxRecent = 10
): IncidentsSummary {
  const { filePath } = resolveIncidentsPath(logDirInput);
  if (!existsSync(filePath)) {
    return { exists: false, filePath, bytes: 0, totalLines: 0, truncated: false, recent: [] };
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) {
      return { exists: true, filePath, bytes: 0, totalLines: 0, truncated: false, recent: [] };
    }
    const readSize = Math.min(st.size, MAX_READ_BYTES);
    const offset = Math.max(0, st.size - readSize);
    const buf = Buffer.allocUnsafe(readSize);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, readSize, offset);
    } finally {
      closeSync(fd);
    }
    let text = buf.toString("utf8");
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    const lines = text
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    const limit = Math.max(0, Math.min(50, Math.trunc(maxRecent)));
    return {
      exists: true,
      filePath,
      bytes: st.size,
      totalLines: lines.length,
      truncated: offset > 0,
      recent: limit > 0 ? lines.slice(-limit) : []
    };
  } catch {
    return { exists: false, filePath, bytes: 0, totalLines: 0, truncated: false, recent: [] };
  }
}

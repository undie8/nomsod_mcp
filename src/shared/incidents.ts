import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import path from "node:path";

export interface IncidentsSummary {
  exists: boolean;
  filePath: string;
  bytes: number;
  totalLines: number;
  recent: string[];
}

const MAX_READ_BYTES = 128 * 1024;

/**
 * Reads a bounded tail summary of the non-rotating `incidents.log` file.
 * Safe to call from Supervisor dashboard, doctor, and tests.
 */
export function readIncidentsSummary(
  logDirInput?: string,
  maxRecent = 10
): IncidentsSummary {
  const logDir =
    logDirInput?.trim() ||
    process.env.NOMSOD_LOG_DIR?.trim() ||
    path.resolve("data", "logs");
  const filePath = path.join(logDir, "incidents.log");
  if (!existsSync(filePath)) {
    return { exists: false, filePath, bytes: 0, totalLines: 0, recent: [] };
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) {
      return { exists: true, filePath, bytes: 0, totalLines: 0, recent: [] };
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
      recent: limit > 0 ? lines.slice(-limit) : []
    };
  } catch {
    return { exists: false, filePath, bytes: 0, totalLines: 0, recent: [] };
  }
}

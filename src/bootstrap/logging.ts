import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import util from "node:util";
export { readIncidentsSummary, type IncidentsSummary } from "../shared/incidents.js";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const ROTATE_CHECK_INTERVAL_WRITES = 64;
const INCIDENT_DEDUP_WINDOW_MS = 60_000;
const INCIDENT_DEDUP_MAX_KEYS = 64;

function rotate(logFile: string): void {
  try {
    if (!existsSync(logFile) || statSync(logFile).size < MAX_LOG_BYTES) return;
    const previous = logFile + ".1";
    try { renameSync(logFile, previous); }
    catch {}
  } catch {}
}

/**
 * Manually archives (rotates) incidents.log after issues have been inspected and resolved.
 * incidents.log is intentionally never auto-rotated during normal operation.
 */
export function archiveIncidentsLog(logDirInput?: string): string | null {
  const logDir = logDirInput?.trim() || process.env.NOMSOD_LOG_DIR?.trim() || path.resolve("data", "logs");
  const incidentsFile = path.join(logDir, "incidents.log");
  if (!existsSync(incidentsFile)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archivedPath = path.join(logDir, `incidents-resolved-${stamp}.log`);
  renameSync(incidentsFile, archivedPath);
  return archivedPath;
}

export function installFileLogging(role: string): string {
  const logDir = process.env.NOMSOD_LOG_DIR?.trim() || path.resolve("data", "logs");
  mkdirSync(logDir, { recursive: true });

  const logFile = path.join(logDir, `${role}.log`);
  const incidentsFile = path.join(logDir, "incidents.log");
  rotate(logFile);

  const originals = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };

  let writesSinceRotateCheck = 0;
  const recentIncidents = new Map<string, number>();

  const shouldRecordIncident = (dedupKey: string, now: number): boolean => {
    const prev = recentIncidents.get(dedupKey);
    if (prev !== undefined && now - prev < INCIDENT_DEDUP_WINDOW_MS) {
      return false;
    }
    if (recentIncidents.size >= INCIDENT_DEDUP_MAX_KEYS) {
      for (const [k, ts] of recentIncidents.entries()) {
        if (now - ts >= INCIDENT_DEDUP_WINDOW_MS) {
          recentIncidents.delete(k);
        }
      }
      while (recentIncidents.size >= INCIDENT_DEDUP_MAX_KEYS) {
        const oldestKey = recentIncidents.keys().next().value;
        if (oldestKey === undefined) break;
        recentIncidents.delete(oldestKey);
      }
    }
    recentIncidents.set(dedupKey, now);
    return true;
  };

  const write = (level: "INFO" | "WARN" | "ERROR", args: unknown[]) => {
    const now = Date.now();
    const formatted = util.format(...args);
    const line = `[${new Date(now).toISOString()}] [${level}] ${formatted}\n`;

    writesSinceRotateCheck += 1;
    if (writesSinceRotateCheck >= ROTATE_CHECK_INTERVAL_WRITES) {
      writesSinceRotateCheck = 0;
      rotate(logFile);
    }

    try { appendFileSync(logFile, line, { encoding: "utf8" }); }
    catch {}

    // Mirror WARN/ERROR entries to a dedicated non-rotating incidents.log
    // so anomalies are preserved until explicitly inspected and archived.
    if (level === "WARN" || level === "ERROR") {
      const dedupKey = `${level}:${role}:${formatted}`;
      if (shouldRecordIncident(dedupKey, now)) {
        const incidentLine = `[${new Date(now).toISOString()}] [${level}] [${role}] ${formatted}\n`;
        try { appendFileSync(incidentsFile, incidentLine, { encoding: "utf8" }); }
        catch {}
      }
    }
  };

  console.log = (...args: unknown[]) => {
    originals.log(...args);
    write("INFO", args);
  };
  console.warn = (...args: unknown[]) => {
    originals.warn(...args);
    write("WARN", args);
  };
  console.error = (...args: unknown[]) => {
    originals.error(...args);
    write("ERROR", args);
  };

  return logFile;
}

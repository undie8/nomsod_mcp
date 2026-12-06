import { promises as fs } from "node:fs";
import path from "node:path";

const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|authorization|owner[_-]?key|api[_-]?key|cookie|code[_-]?verifier|refresh)/i;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB per file before rotating to .1
const MAX_STRING_CHARS = 400;
const MAX_ARRAY_ITEMS = 25;
const MAX_DEPTH = 5;

export interface ToolAuditEntry {
  ts: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  deviceId?: string;
  args?: unknown;
  error?: string;
}

export interface ToolAuditLogger {
  record(entry: Omit<ToolAuditEntry, "ts">): void;
  flush(): Promise<void>;
  readonly filePath: string;
}

export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") {
    if (value.length <= MAX_STRING_CHARS) return value;
    return `${value.slice(0, MAX_STRING_CHARS)}...(${value.length} chars)`;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const clipped = value.slice(0, MAX_ARRAY_ITEMS).map(item => redactAuditValue(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      clipped.push(`...(${value.length - MAX_ARRAY_ITEMS} more)`);
    }
    return clipped;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redactAuditValue(raw, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function isToolAuditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.NOMSOD_AUDIT_LOG || "").trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

export function resolveToolAuditPath(
  rootDir: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const explicit = (env.NOMSOD_AUDIT_LOG_PATH || "").trim();
  if (explicit) return path.resolve(explicit);
  const logDir = (env.NOMSOD_LOG_DIR || "").trim();
  if (logDir) return path.join(path.resolve(logDir), "tool-audit.jsonl");
  return path.resolve(rootDir, "data", "logs", "tool-audit.jsonl");
}

export function createToolAuditLogger(options?: {
  filePath?: string;
  maxBytes?: number;
}): ToolAuditLogger {
  const filePath = options?.filePath || resolveToolAuditPath();
  const maxBytes = Math.max(4096, options?.maxBytes ?? DEFAULT_MAX_BYTES);
  let writeChain: Promise<void> = Promise.resolve();
  let dirReady = false;

  const appendLine = async (line: string): Promise<void> => {
    try {
      if (!dirReady) {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        dirReady = true;
      }
      try {
        const stat = await fs.stat(filePath);
        if (stat.size >= maxBytes) {
          const rotated = `${filePath}.1`;
          try {
            await fs.rm(rotated, { force: true });
          } catch {}
          await fs.rename(filePath, rotated);
        }
      } catch {
        // File does not exist yet
      }
      await fs.appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Passive audit logging must never block or crash tool execution
    }
  };

  return {
    filePath,
    record(entry) {
      const payload: ToolAuditEntry = {
        ts: new Date().toISOString(),
        tool: entry.tool,
        ok: entry.ok,
        durationMs: Math.round(entry.durationMs * 100) / 100
      };
      if (entry.deviceId) payload.deviceId = entry.deviceId;
      if (entry.args !== undefined) payload.args = redactAuditValue(entry.args);
      if (entry.error) payload.error = String(redactAuditValue(entry.error));
      const line = JSON.stringify(payload) + "\n";
      writeChain = writeChain.then(() => appendLine(line));
    },
    flush() {
      return writeChain;
    }
  };
}

import { promises as fs } from "node:fs";
import path from "node:path";

const SENSITIVE_KEY_RE =
  /(password|passwd|passphrase|secret|token|authorization|bearer|jwt|private[_-]?key|credentials?|owner[_-]?key|api[_-]?key|access[_-]?key|x-auth|cookie|code[_-]?verifier|refresh|(?:^|[_-])(?:otp|pin|totp)(?:$|[_-])|session[_-]?(?:id|token|key|secret))/i;
const OPAQUE_BINARY_KEY_RE = /^(contentBase64|dataBase64|base64)$/i;
const INTERACTIVE_INPUT_TOOLS = new Set([
  "browser_type",
  "browser_run_steps",
  "desktop_type",
  "desktop_set_value",
  "desktop_action",
  "desktop_run_steps",
  "desktop_run_script",
  "send_command_input",
  "browser_dialog"
]);
const INTERACTIVE_INPUT_KEYS = new Set(["text", "value", "input", "promptText", "script"]);
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB per file before rotating to .1
const MAX_STRING_CHARS = 400;
const MAX_SCRUB_INPUT_CHARS = 2048;
const MAX_ARRAY_ITEMS = 25;
const MAX_OBJECT_KEYS = 50;
const MAX_DEPTH = 5;

export interface ToolAuditEntry {
  ts: string;
  reqId?: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  deviceId?: string;
  sessionId?: string;
  accountEmail?: string;
  approvalMode?: "auto" | "balanced" | "strict";
  approvalProvenance?: string;
  payloadBytes?: number;
  args?: unknown;
  error?: string;
}

export interface ToolAuditLogger {
  record(entry: Omit<ToolAuditEntry, "ts">): void;
  flush(): Promise<void>;
  readonly filePath: string;
}

function scrubSensitiveString(text: string): string {
  const sample = text.length > MAX_SCRUB_INPUT_CHARS ? text.slice(0, MAX_SCRUB_INPUT_CHARS) : text;
  return sample
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3")
    .replace(
      /(^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|owner[_-]?key|private[_-]?key|jwt)|(?:[A-Za-z0-9_.-]*[_.-])?(?:otp|pin))\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1$2$3[REDACTED]"
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|(?:nma|nmr|ndt|ngs)_[A-Za-z0-9_-]{10,}|(?:nma2|nmr2|ndt2|nac2|ndsh1)\.[A-Za-z0-9._-]{10,})(?![A-Za-z0-9_-])/g,
      "[REDACTED]"
    );
}

export function redactAuditValue(value: unknown, depth = 0, toolName?: string): unknown {
  if (value === null || value === undefined) return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") {
    const origLen = value.length;
    const scrubbed = scrubSensitiveString(value);
    if (origLen <= MAX_STRING_CHARS && scrubbed.length <= MAX_STRING_CHARS) return scrubbed;
    return `${scrubbed.slice(0, MAX_STRING_CHARS)}...(${origLen} chars)`;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const clipped = value.slice(0, MAX_ARRAY_ITEMS).map(item => redactAuditValue(item, depth + 1, toolName));
    if (value.length > MAX_ARRAY_ITEMS) {
      clipped.push(`...(${value.length - MAX_ARRAY_ITEMS} more)`);
    }
    return clipped;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    const limit = Math.min(entries.length, MAX_OBJECT_KEYS);
    const maskInteractive = Boolean(toolName && INTERACTIVE_INPUT_TOOLS.has(toolName));
    for (let i = 0; i < limit; i += 1) {
      const [key, raw] = entries[i]!;
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else if (maskInteractive && INTERACTIVE_INPUT_KEYS.has(key)) {
        out[key] = "[REDACTED_INPUT]";
      } else if (OPAQUE_BINARY_KEY_RE.test(key) && typeof raw === "string") {
        out[key] = `[BASE64 ${raw.length} chars]`;
      } else {
        out[key] = redactAuditValue(raw, depth + 1, toolName);
      }
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      out.__truncatedKeys = entries.length - MAX_OBJECT_KEYS;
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
      if (entry.reqId) payload.reqId = entry.reqId;
      if (entry.deviceId) payload.deviceId = entry.deviceId;
      if (entry.sessionId) payload.sessionId = entry.sessionId;
      if (entry.accountEmail) payload.accountEmail = entry.accountEmail;
      if (entry.approvalMode) payload.approvalMode = entry.approvalMode;
      if (entry.approvalProvenance) payload.approvalProvenance = entry.approvalProvenance;
      if (typeof entry.payloadBytes === "number" && Number.isFinite(entry.payloadBytes)) {
        payload.payloadBytes = Math.max(0, Math.trunc(entry.payloadBytes));
      } else if (entry.args !== undefined) {
        try {
          payload.payloadBytes = Buffer.byteLength(JSON.stringify(entry.args), "utf8");
        } catch {}
      }
      if (entry.args !== undefined) {
        payload.args = redactAuditValue(entry.args, 0, entry.tool);
      }
      if (entry.error) payload.error = String(redactAuditValue(entry.error));
      const line = JSON.stringify(payload) + "\n";
      writeChain = writeChain.then(() => appendLine(line));
    },
    flush() {
      return writeChain;
    }
  };
}

export async function readRecentAuditEntries(
  filePath: string,
  options?: {
    limit?: number;
    errorsOnly?: boolean;
    tool?: string;
    deviceId?: string;
    reqId?: string;
    maxTailBytes?: number;
  }
): Promise<ToolAuditEntry[]> {
  const rawLimit =
    typeof options?.limit === "number" && Number.isFinite(options.limit) ? Math.trunc(options.limit) : 50;
  const limit = Math.max(1, Math.min(200, rawLimit));
  const errorsOnly = Boolean(options?.errorsOnly);
  const toolFilter = typeof options?.tool === "string" ? options.tool.trim().toLowerCase() : "";
  const deviceFilter = typeof options?.deviceId === "string" ? options.deviceId.trim() : "";
  const reqIdFilter = typeof options?.reqId === "string" ? options.reqId.trim() : "";
  const maxTailBytes = Math.max(4096, Math.min(1024 * 1024, Math.trunc(options?.maxTailBytes ?? 256 * 1024)));

  const readFromFile = async (targetPath: string, remaining: number): Promise<ToolAuditEntry[]> => {
    if (remaining <= 0) return [];
    let fh: fs.FileHandle | undefined;
    try {
      fh = await fs.open(targetPath, "r");
      const stat = await fh.stat();
      if (!stat.isFile() || stat.size === 0) return [];
      const readBytes = Math.min(stat.size, maxTailBytes);
      const offset = Math.max(0, stat.size - readBytes);
      const buf = Buffer.alloc(readBytes);
      const { bytesRead } = await fh.read(buf, 0, readBytes, offset);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split(/\r?\n/);
      if (offset > 0 && lines.length > 0) {
        lines.shift(); // Drop potentially truncated leading line
      }
      const entries: ToolAuditEntry[] = [];
      for (let i = lines.length - 1; i >= 0 && entries.length < remaining; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Partial<ToolAuditEntry>;
          if (!parsed || typeof parsed.tool !== "string" || typeof parsed.ts !== "string") continue;
          if (errorsOnly && parsed.ok !== false) continue;
          if (toolFilter && !parsed.tool.toLowerCase().includes(toolFilter)) continue;
          if (deviceFilter && parsed.deviceId !== deviceFilter) continue;
          if (reqIdFilter && parsed.reqId !== reqIdFilter) continue;
          entries.push({
            ts: parsed.ts,
            ...(typeof parsed.reqId === "string" ? { reqId: parsed.reqId } : {}),
            tool: parsed.tool,
            ok: Boolean(parsed.ok),
            durationMs: typeof parsed.durationMs === "number" ? parsed.durationMs : 0,
            ...(typeof parsed.deviceId === "string" ? { deviceId: parsed.deviceId } : {}),
            ...(typeof parsed.sessionId === "string" ? { sessionId: parsed.sessionId } : {}),
            ...(typeof parsed.accountEmail === "string" ? { accountEmail: parsed.accountEmail } : {}),
            ...(parsed.approvalMode === "auto" || parsed.approvalMode === "balanced" || parsed.approvalMode === "strict"
              ? { approvalMode: parsed.approvalMode }
              : {}),
            ...(typeof parsed.approvalProvenance === "string" ? { approvalProvenance: parsed.approvalProvenance } : {}),
            ...(typeof parsed.payloadBytes === "number" ? { payloadBytes: parsed.payloadBytes } : {}),
            ...(parsed.args !== undefined ? { args: parsed.args } : {}),
            ...(typeof parsed.error === "string" ? { error: parsed.error } : {})
          });
        } catch {
          // Ignore malformed line
        }
      }
      return entries;
    } catch {
      return [];
    } finally {
      await fh?.close().catch(() => undefined);
    }
  };

  const primary = await readFromFile(filePath, limit);
  if (primary.length >= limit) {
    return primary;
  }
  const rotated = await readFromFile(`${filePath}.1`, limit - primary.length);
  return rotated.length > 0 ? [...primary, ...rotated] : primary;
}

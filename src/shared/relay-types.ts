export type RelayProvider = "telegram" | "webhook";

export type RelayEventType = "session.close" | "session.checkpoint" | "cluster.alert" | "manual";

export type RelayMessageLevel = "info" | "success" | "warn" | "error";

export interface RelayRecord {
  version: 1;
  id: string;
  name: string;
  description: string;
  provider: RelayProvider;
  enabled: boolean;
  events: RelayEventType[];
  config: Record<string, string>;
  headers?: Record<string, string>;
  tags: string[];
  originNode: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RelayDeliveryRuntimeState {
  deliveryCount: number;
  lastDeliveredAtMs: number | null;
  lastError: string | null;
}

export interface RelayListItem extends RelayRecord {
  delivery: RelayDeliveryRuntimeState;
}

export interface RelaySaveParams {
  id: string;
  name?: string;
  description?: string;
  provider: RelayProvider;
  enabled?: boolean;
  events?: RelayEventType[];
  config?: Record<string, string>;
  headers?: Record<string, string>;
  tags?: string[];
}

export interface RelayMessagePayload {
  event?: RelayEventType;
  title?: string;
  summary?: string;
  text?: string;
  level?: RelayMessageLevel;
  sessionId?: string;
  accountEmail?: string;
  chatPlatform?: string;
  chatTitle?: string;
  conversationUrl?: string;
  devices?: string[];
  dashboardUrl?: string;
}

export interface RelaySendParams extends RelayMessagePayload {
  relayId?: string;
  timeoutMs?: number;
}

export interface RelayDeliveryResult {
  relayId: string;
  name: string;
  provider: RelayProvider;
  ok: boolean;
  statusCode?: number;
  messageId?: string;
  error?: string;
  deliveredAtMs: number;
}

export interface RelaySendResult {
  ok: boolean;
  sentCount: number;
  failedCount: number;
  results: RelayDeliveryResult[];
}

export interface RelayManifestEntry {
  id: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  originNode: string;
  deleted?: boolean;
}

export interface RelayManifest {
  version: 1;
  nodeName: string;
  updatedAtMs: number;
  entries: Record<string, RelayManifestEntry>;
}

export interface RelaySyncStatus {
  nodeName: string;
  storeDir: string;
  totalRelays: number;
  enabledRelays: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

const RELAY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_PLACEHOLDER_RE = /\$\{([A-Z0-9_]{1,80})\}/g;
const TELEGRAM_BOT_TOKEN_RE = /^\d{6,14}:[A-Za-z0-9_-]{25,}$/;
const LITERAL_SECRET_VALUE_RE =
  /(^sk-[a-zA-Z0-9_-]{12,}|^gh[pousr]_[a-zA-Z0-9]{16,}|^glpat-[a-zA-Z0-9_-]{12,}|^AIza[0-9A-Za-z_-]{20,}|^xox[baprs]-[0-9A-Za-z-]{12,}|^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/;
const SENSITIVE_RELAY_KEY_RE =
  /(secret|token|password|passwd|api[_-]?key|authorization|auth[_-]?key|private[_-]?key|cookie|webhook[_-]?secret)/i;

const BLOCKED_RELAY_ENV_VAR_RE =
  /^(NOMSOD_|AWS_SECRET_ACCESS_KEY$|AWS_SESSION_TOKEN$|GOOGLE_APPLICATION_CREDENTIALS$|CLOUDFLARE_API_TOKEN$|CF_API_TOKEN$)/i;

export const ALLOWED_RELAY_EVENTS: ReadonlySet<RelayEventType> = new Set([
  "session.close",
  "session.checkpoint",
  "cluster.alert",
  "manual"
]);

export function validateRelayId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!RELAY_ID_RE.test(normalized)) {
    throw new Error(
      `Invalid relay id "${raw}". Use 1-64 lowercase letters, digits, hyphens, or underscores.`
    );
  }
  return normalized;
}

export function normalizeRelayEvents(
  raw: unknown,
  defaultEvents: RelayEventType[] = ["session.close"]
): RelayEventType[] {
  if (!Array.isArray(raw)) return [...defaultEvents];
  const seen = new Set<RelayEventType>();
  const out: RelayEventType[] = [];
  for (const item of raw) {
    const val = String(item ?? "").trim() as RelayEventType;
    if (ALLOWED_RELAY_EVENTS.has(val) && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

/**
 * Prevents storing literal bot tokens, API keys, Bearer tokens, or JWTs in cluster-synced relay config.
 * Allows `${ENV_VAR}` placeholders so secrets stay in Encrypted Cluster Secrets or local .env.
 */
export function assertNoLiteralSecretsInRelayMap(
  map: Record<string, string> | undefined,
  fieldLabel: "config" | "headers"
): void {
  if (!map) return;
  for (const [k, rawVal] of Object.entries(map)) {
    const val = String(rawVal ?? "").trim();
    if (!val) continue;
    const withoutPlaceholders = val.replace(ENV_PLACEHOLDER_RE, "").trim();
    if (!withoutPlaceholders) continue;
    if (TELEGRAM_BOT_TOKEN_RE.test(withoutPlaceholders)) {
      throw new Error(
        `Refusing to store a literal Telegram bot token in ${fieldLabel}.${k}. Store it in Encrypted Cluster Secrets and use a \${ENV_VAR} placeholder instead.`
      );
    }
    if (LITERAL_SECRET_VALUE_RE.test(withoutPlaceholders)) {
      throw new Error(
        `Refusing to store a literal secret in ${fieldLabel}.${k}. Use a \${ENV_VAR} placeholder instead.`
      );
    }
    if (
      /^bearer\s+\S+/i.test(withoutPlaceholders) &&
      !/^bearer$/i.test(withoutPlaceholders)
    ) {
      throw new Error(
        `Refusing to store a literal Bearer token in ${fieldLabel}.${k}. Use "Bearer \${ENV_VAR}" instead.`
      );
    }
    if (SENSITIVE_RELAY_KEY_RE.test(k) && withoutPlaceholders.length >= 12) {
      throw new Error(
        `Refusing to store a literal secret value for ${fieldLabel}.${k}. Use a \${ENV_VAR} placeholder instead.`
      );
    }
  }
}

export function isBlockedRelayEnvVar(varName: string): boolean {
  return BLOCKED_RELAY_ENV_VAR_RE.test(varName.trim());
}

export function resolveRelayPlaceholders(
  map: Record<string, string> | undefined,
  primaryEnv: NodeJS.ProcessEnv = process.env,
  fallbackEnv?: Record<string, string>
): {
  resolved: Record<string, string>;
  missingVars: string[];
  blockedVars: string[];
  resolvedSecretValues: string[];
} {
  const resolved: Record<string, string> = {};
  const missingVars: string[] = [];
  const blockedVars: string[] = [];
  const resolvedSecretValues: string[] = [];
  if (!map) return { resolved, missingVars, blockedVars, resolvedSecretValues };
  for (const [key, rawVal] of Object.entries(map)) {
    const out = String(rawVal ?? "").replace(ENV_PLACEHOLDER_RE, (_m, varName: string) => {
      if (isBlockedRelayEnvVar(varName)) {
        if (!blockedVars.includes(varName)) blockedVars.push(varName);
        return "";
      }
      const envVal = primaryEnv[varName] ?? fallbackEnv?.[varName];
      if (envVal === undefined || envVal === "") {
        if (!missingVars.includes(varName)) missingVars.push(varName);
        return "";
      }
      if (envVal.length >= 4 && !resolvedSecretValues.includes(envVal)) {
        resolvedSecretValues.push(envVal);
      }
      return envVal;
    });
    resolved[key] = out;
  }
  return { resolved, missingVars, blockedVars, resolvedSecretValues };
}

export function escapeTelegramHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sliceSurrogateSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let cut = Math.max(0, maxUnits);
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

function fitEscapedPlainText(plainText: string, maxEscapedLen: number): string {
  if (maxEscapedLen <= 0) return "";
  const fullEscaped = escapeTelegramHtml(plainText);
  if (fullEscaped.length <= maxEscapedLen) return fullEscaped;
  const suffix = "\n…(truncated)";
  if (maxEscapedLen <= suffix.length) {
    return sliceSurrogateSafe(suffix.trim(), maxEscapedLen);
  }
  const target = maxEscapedLen - suffix.length;
  let lo = 0;
  let hi = plainText.length;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = escapeTelegramHtml(sliceSurrogateSafe(plainText, mid));
    if (candidate.length <= target) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return `${escapeTelegramHtml(sliceSurrogateSafe(plainText, best))}${suffix}`;
}

export function formatTelegramHtmlMessage(
  payload: RelayMessagePayload,
  nodeName?: string
): string {
  const MAX_TELEGRAM_HTML_LEN = 4000;
  const levelIcon =
    payload.level === "error"
      ? "❌"
      : payload.level === "warn"
        ? "⚠️"
        : payload.level === "info"
          ? "ℹ️"
          : "✅";
  const eventLabel =
    payload.event === "session.close"
      ? "งานเสร็จสิ้น"
      : payload.event === "session.checkpoint"
        ? "Checkpoint"
        : payload.event === "cluster.alert"
          ? "Cluster Alert"
          : "แจ้งเตือน";

  const headerLines: string[] = [];
  const rawTitle = payload.title?.trim() || "";
  const headerTitle = rawTitle
    ? `${levelIcon} <b>${fitEscapedPlainText(rawTitle, 300)}</b>`
    : `${levelIcon} <b>Nomsod MCP · ${eventLabel}</b>`;
  headerLines.push(headerTitle);

  if (rawTitle && payload.event) {
    headerLines.push(`<i>Nomsod MCP · ${eventLabel}</i>`);
  }

  const meta: string[] = [];
  if (payload.accountEmail?.trim()) {
    meta.push(`👤 <b>บัญชี:</b> <code>${fitEscapedPlainText(payload.accountEmail.trim(), 200)}</code>`);
  }
  if (payload.chatPlatform?.trim() || payload.chatTitle?.trim()) {
    const parts = [payload.chatPlatform?.trim(), payload.chatTitle?.trim()].filter(Boolean);
    meta.push(`💬 <b>แชท:</b> ${fitEscapedPlainText(parts.join(" · "), 240)}`);
  }
  if (Array.isArray(payload.devices) && payload.devices.length > 0) {
    meta.push(`💻 <b>เครื่อง:</b> ${fitEscapedPlainText(payload.devices.join(", "), 240)}`);
  } else if (nodeName?.trim()) {
    meta.push(`💻 <b>โหนด:</b> ${fitEscapedPlainText(nodeName.trim(), 120)}`);
  }
  if (payload.sessionId?.trim()) {
    meta.push(`🔖 <b>Session:</b> <code>${fitEscapedPlainText(payload.sessionId.trim(), 120)}</code>`);
  }

  const links: string[] = [];
  if (payload.conversationUrl?.trim() && /^https?:\/\//i.test(payload.conversationUrl.trim())) {
    links.push(`<a href="${escapeTelegramHtml(payload.conversationUrl.trim())}">เปิดแชทต้นทาง</a>`);
  }
  if (payload.dashboardUrl?.trim() && /^https?:\/\//i.test(payload.dashboardUrl.trim())) {
    links.push(`<a href="${escapeTelegramHtml(payload.dashboardUrl.trim())}">Nomsod Dashboard</a>`);
  }

  const tailLines: string[] = [];
  if (meta.length > 0) {
    tailLines.push("", ...meta);
  }
  if (links.length > 0) {
    tailLines.push("", `🔗 ${links.join(" · ")}`);
  }

  const bodyBlocks: string[] = [];
  const primaryBody = (payload.summary || payload.text || "").trim();
  if (primaryBody) {
    bodyBlocks.push(primaryBody);
  }
  if (payload.summary && payload.text && payload.text.trim() !== payload.summary.trim()) {
    bodyBlocks.push(payload.text.trim());
  }
  const combinedBody = bodyBlocks.join("\n\n");

  const headerStr = headerLines.join("\n");
  const tailStr = tailLines.length > 0 ? `\n${tailLines.join("\n")}` : "";

  if (!combinedBody) {
    const assembled = `${headerStr}${tailStr}`;
    return assembled.length <= MAX_TELEGRAM_HTML_LEN ? assembled : headerStr;
  }

  // Reserve 2 chars for the "\n\n" separator before body
  const bodyBudget = MAX_TELEGRAM_HTML_LEN - headerStr.length - tailStr.length - 2;
  if (bodyBudget <= 0) {
    const assembled = `${headerStr}${tailStr}`;
    return assembled.length <= MAX_TELEGRAM_HTML_LEN ? assembled : headerStr;
  }

  const escapedBody = fitEscapedPlainText(combinedBody, bodyBudget);
  return `${headerStr}\n\n${escapedBody}${tailStr}`;
}

export type UpstreamMcpTransport = "stdio" | "http";

export interface UpstreamMcpRecord {
  version: 1;
  id: string;
  name: string;
  description: string;
  transport: UpstreamMcpTransport;
  enabled: boolean;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  idleTimeoutMs?: number;
  allowedTools?: string[];
  disabledTools?: string[];
  tags: string[];
  originNode: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UpstreamMcpSaveParams {
  id: string;
  name?: string;
  description?: string;
  transport: UpstreamMcpTransport;
  enabled?: boolean;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  idleTimeoutMs?: number;
  allowedTools?: string[];
  disabledTools?: string[];
  tags?: string[];
}

export interface UpstreamMcpToolSummary {
  name: string;
  description?: string;
}

export interface UpstreamMcpToolDetail {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface UpstreamFileBase64Field {
  field: string;
  path: string;
  deviceId?: string;
  filenameField?: string;
  mimeTypeField?: string;
  dataUri?: boolean;
}

export interface UpstreamMcpManifestEntry {
  id: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  originNode: string;
  deleted?: boolean;
}

export interface UpstreamMcpManifest {
  version: 1;
  nodeName: string;
  updatedAtMs: number;
  entries: Record<string, UpstreamMcpManifestEntry>;
}

export interface UpstreamMcpSyncStatus {
  nodeName: string;
  storeDir: string;
  totalMcps: number;
  enabledMcps: number;
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

const UPSTREAM_MCP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_PLACEHOLDER_RE = /\$\{([A-Z0-9_]{1,80})\}/g;
const LITERAL_SECRET_VALUE_RE =
  /(^sk-[a-zA-Z0-9_-]{12,}|^gh[pousr]_[a-zA-Z0-9]{16,}|^glpat-[a-zA-Z0-9_-]{12,}|^AIza[0-9A-Za-z_-]{20,}|^xox[baprs]-[0-9A-Za-z-]{12,}|^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/;
const SENSITIVE_ENV_KEY_RE =
  /(secret|token|password|passwd|api[_-]?key|authorization|auth[_-]?key|private[_-]?key|cookie)/i;

export function validateUpstreamMcpId(raw: string): string {
  const normalized = (raw || "").trim().toLowerCase();
  if (!UPSTREAM_MCP_ID_RE.test(normalized)) {
    throw new Error(
      `Invalid upstream MCP id "${raw}". Use 1-64 lowercase letters, digits, hyphens, or underscores.`
    );
  }
  return normalized;
}

/**
 * Prevents storing literal API keys, Bearer tokens, or JWTs in cluster-synced config.
 * Allows `${ENV_VAR}` placeholders so secrets stay strictly in local process env.
 */
export function assertNoLiteralSecretsInMap(
  map: Record<string, string> | undefined,
  fieldLabel: "headers" | "env"
): void {
  if (!map) return;
  for (const [k, rawVal] of Object.entries(map)) {
    const val = String(rawVal ?? "").trim();
    if (!val) continue;
    const withoutPlaceholders = val.replace(ENV_PLACEHOLDER_RE, "").trim();
    if (!withoutPlaceholders) continue;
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
    if (SENSITIVE_ENV_KEY_RE.test(k) && withoutPlaceholders.length >= 12) {
      throw new Error(
        `Refusing to store a literal secret value for ${fieldLabel}.${k}. Use a \${ENV_VAR} placeholder instead.`
      );
    }
  }
}

const BLOCKED_UPSTREAM_ENV_VAR_RE =
  /^(NOMSOD_|AWS_SECRET_ACCESS_KEY$|AWS_SESSION_TOKEN$|GOOGLE_APPLICATION_CREDENTIALS$|CLOUDFLARE_API_TOKEN$|CF_API_TOKEN$)/i;

export function isBlockedUpstreamEnvVar(varName: string): boolean {
  return BLOCKED_UPSTREAM_ENV_VAR_RE.test(varName.trim());
}

export function sanitizeToolFilterList(raw: unknown, maxItems = 100): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const name = String(item ?? "").trim().slice(0, 128);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

export function isUpstreamToolAllowed(
  record: Pick<UpstreamMcpRecord, "allowedTools" | "disabledTools">,
  toolName: string
): boolean {
  const name = (toolName || "").trim();
  if (!name) return false;
  if (Array.isArray(record.disabledTools) && record.disabledTools.length > 0) {
    if (record.disabledTools.includes(name)) return false;
  }
  if (Array.isArray(record.allowedTools) && record.allowedTools.length > 0) {
    if (!record.allowedTools.includes(name)) return false;
  }
  return true;
}

export function resolveEnvPlaceholders(
  map: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env
): { resolved: Record<string, string>; missingVars: string[]; blockedVars: string[] } {
  const resolved: Record<string, string> = {};
  const missingVars: string[] = [];
  const blockedVars: string[] = [];
  if (!map) return { resolved, missingVars, blockedVars };
  for (const [key, rawVal] of Object.entries(map)) {
    const out = String(rawVal ?? "").replace(ENV_PLACEHOLDER_RE, (_m, varName: string) => {
      if (isBlockedUpstreamEnvVar(varName)) {
        if (!blockedVars.includes(varName)) blockedVars.push(varName);
        return "";
      }
      const envVal = env[varName];
      if (envVal === undefined || envVal === "") {
        if (!missingVars.includes(varName)) missingVars.push(varName);
        return "";
      }
      return envVal;
    });
    resolved[key] = out;
  }
  return { resolved, missingVars, blockedVars };
}

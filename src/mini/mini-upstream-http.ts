import {
  isUpstreamToolAllowed,
  type UpstreamMcpRecord,
  type UpstreamMcpSaveParams,
  type UpstreamMcpToolDetail,
  type UpstreamMcpToolSummary
} from "../shared/upstream-mcp-types.js";
import { postPinnedUpstreamHttp } from "../supervisor/upstream-mcp-http.js";
import { isAllowedMiniUpstreamTransport } from "./mini-policy.js";
import {
  MINI_HTTP_DEFAULT_TIMEOUT_MS,
  MINI_HTTP_MAX_RESPONSE_BYTES,
  MINI_HTTP_MAX_TIMEOUT_MS,
  assertSafeMiniHttpsUrl,
  resolveAndPinMiniHttpsUrl,
  type MiniDnsLookup
} from "./mini-ssrf.js";

const ENV_PLACEHOLDER_RE = /\$\{[A-Za-z0-9_]+\}/;
const RESERVED_PROTOCOL_HEADERS = new Set([
  "content-type",
  "accept",
  "mcp-protocol-version",
  "mcp-session-id",
  "host",
  "content-length",
  "transfer-encoding"
]);
const MAX_TOOL_LIST_PAGES = 10;
const MAX_CACHED_TOOLS = 500;
const TOOL_CATALOG_CACHE_TTL_MS = 30_000;
const MAX_TOOL_CATALOG_CACHE_ENTRIES = 128;

interface RawUpstreamTool {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
}

interface StreamableRpcEnvelope {
  id?: unknown;
  error?: { message?: string; code?: unknown };
  result?: unknown;
}

interface CachedToolCatalog {
  tools: RawUpstreamTool[];
  expiresAtMs: number;
}

const toolCatalogCache = new Map<string, CachedToolCatalog>();

export function invalidateMiniUpstreamToolCache(clusterId: string, mcpId?: string): void {
  const prefix = `${clusterId}:`;
  if (mcpId) {
    toolCatalogCache.delete(`${prefix}${mcpId}`);
    return;
  }
  for (const key of toolCatalogCache.keys()) {
    if (key.startsWith(prefix)) toolCatalogCache.delete(key);
  }
}

function getCachedToolCatalog(cacheKey: string, nowMs: number): RawUpstreamTool[] | null {
  const entry = toolCatalogCache.get(cacheKey);
  if (!entry) return null;
  if (nowMs >= entry.expiresAtMs) {
    toolCatalogCache.delete(cacheKey);
    return null;
  }
  return entry.tools;
}

function setCachedToolCatalog(cacheKey: string, tools: RawUpstreamTool[], nowMs: number): void {
  if (toolCatalogCache.size >= MAX_TOOL_CATALOG_CACHE_ENTRIES) {
    const oldest = toolCatalogCache.keys().next().value;
    if (oldest !== undefined) toolCatalogCache.delete(oldest);
  }
  toolCatalogCache.set(cacheKey, {
    tools: tools.slice(0, MAX_CACHED_TOOLS),
    expiresAtMs: nowMs + TOOL_CATALOG_CACHE_TTL_MS
  });
}

function assertNoMiniEnvPlaceholders(headers: Record<string, string> | undefined): void {
  if (!headers) return;
  for (const [key, value] of Object.entries(headers)) {
    if (ENV_PLACEHOLDER_RE.test(String(value ?? ""))) {
      throw new Error(
        `Header "${key}" cannot reference server environment variables (\${...}) in Nomsod Mini.`
      );
    }
  }
}

function sanitizeMiniUserHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    if (RESERVED_PROTOCOL_HEADERS.has(cleanKey.toLowerCase())) continue;
    out[cleanKey] = String(value ?? "");
  }
  return out;
}

export function assertAllowedMiniUpstreamSave(params: UpstreamMcpSaveParams): void {
  if (params.transport !== "http") {
    throw new Error(
      'Nomsod Mini only supports remote HTTPS Streamable HTTP upstream MCP servers (transport: "http" with an https:// URL on port 443); stdio MCPs are disabled in Mini mode.'
    );
  }
  const policyCheck = isAllowedMiniUpstreamTransport("streamable-http", params.url);
  if (!policyCheck.allowed) {
    throw new Error(
      `Upstream MCP URL rejected by Nomsod Mini policy (${policyCheck.code}): only https:// URLs on port 443 without embedded credentials are permitted.`
    );
  }
  assertSafeMiniHttpsUrl(params.url!, "upstream MCP URL");
  assertNoMiniEnvPlaceholders(params.headers);
}

class UpstreamHttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, bodyPreview: string) {
    super(`HTTP ${status}: ${bodyPreview}`);
    this.name = "UpstreamHttpStatusError";
    this.status = status;
  }
}

export function parseStreamableHttpRpcText(
  status: number,
  contentType: string,
  raw: string,
  expectedId: number | string = 1
): StreamableRpcEnvelope {
  const ct = contentType.toLowerCase();
  if (status < 200 || status >= 300) {
    throw new UpstreamHttpStatusError(status, raw.slice(0, 300));
  }
  if (ct.includes("application/json")) {
    return JSON.parse(raw) as StreamableRpcEnvelope;
  }
  // Parse SSE event blocks separated by blank lines (supporting multi-line data: fields).
  const blocks = raw.split(/\r?\n\r?\n/);
  const parsedEnvelopes: StreamableRpcEnvelope[] = [];
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined || joined === "[DONE]") continue;
    try {
      const env = JSON.parse(joined) as StreamableRpcEnvelope;
      if (env && typeof env === "object") {
        parsedEnvelopes.push(env);
      }
    } catch {
      // Skip non-JSON SSE event blocks.
    }
  }
  // Prefer an envelope matching the requested JSON-RPC id.
  for (let i = parsedEnvelopes.length - 1; i >= 0; i -= 1) {
    if (parsedEnvelopes[i]!.id === expectedId) {
      return parsedEnvelopes[i]!;
    }
  }
  // Fallback: last envelope containing result or error (skipping server notifications).
  for (let i = parsedEnvelopes.length - 1; i >= 0; i -= 1) {
    const env = parsedEnvelopes[i]!;
    if ("result" in env || "error" in env) {
      return env;
    }
  }
  throw new Error(`Unexpected upstream MCP HTTP response: ${raw.slice(0, 200)}`);
}

function isIgnorableInitError(err: unknown): boolean {
  if (err instanceof UpstreamHttpStatusError) {
    // Only swallow stateless/unsupported-init HTTP statuses; propagate 401/403/5xx.
    return err.status === 400 || err.status === 404 || err.status === 405 || err.status === 501;
  }
  return false;
}

export async function callMiniHttpUpstreamMcp(
  record: UpstreamMcpRecord,
  action: "list_tools" | "describe_tool" | "call_tool",
  params?: {
    clusterId?: string;
    toolName?: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    lookupHost?: MiniDnsLookup;
    extraBlockedIps?: ReadonlySet<string>;
    rejectUnauthorized?: boolean;
    skipPolicyCheckForTest?: boolean;
  }
): Promise<unknown> {
  if (record.transport !== "http" || !record.url) {
    throw new Error(`Upstream MCP "${record.id}" is not configured for HTTPS Streamable HTTP transport.`);
  }
  if (!params?.skipPolicyCheckForTest) {
    const policyCheck = isAllowedMiniUpstreamTransport("streamable-http", record.url);
    if (!policyCheck.allowed) {
      throw new Error(`Upstream MCP "${record.id}" is blocked by Nomsod Mini policy (${policyCheck.code}).`);
    }
  }
  assertNoMiniEnvPlaceholders(record.headers);

  const cacheKey = params?.clusterId ? `${params.clusterId}:${record.id}` : null;
  const nowMs = Date.now();
  if (cacheKey && (action === "list_tools" || action === "describe_tool")) {
    const cached = getCachedToolCatalog(cacheKey, nowMs);
    if (cached) {
      if (action === "list_tools") {
        return formatToolSummaries(record, cached);
      }
      return findToolDetail(record, cached, String(params?.toolName || ""));
    }
  }

  let targetUrl: string;
  let pinnedAddress: { address: string; family: number } | undefined;
  if (params?.skipPolicyCheckForTest) {
    targetUrl = record.url;
  } else {
    const target = await resolveAndPinMiniHttpsUrl(record.url, {
      label: `upstream MCP "${record.id}"`,
      lookupHost: params?.lookupHost,
      extraBlockedIps: params?.extraBlockedIps
    });
    targetUrl = target.url.toString();
    pinnedAddress = { address: target.address, family: target.family };
  }

  const totalTimeoutMs = Math.max(
    1_000,
    Math.min(MINI_HTTP_MAX_TIMEOUT_MS, Math.trunc(params?.timeoutMs ?? MINI_HTTP_DEFAULT_TIMEOUT_MS))
  );
  const deadlineMs = Date.now() + totalTimeoutMs;
  const remainingTimeoutMs = (): number => {
    const left = deadlineMs - Date.now();
    if (left <= 0) {
      throw new Error(`Upstream MCP HTTP request timed out after ${totalTimeoutMs}ms`);
    }
    return left;
  };

  const baseHeaders: Record<string, string> = {
    ...sanitizeMiniUserHeaders(record.headers),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18"
  };

  let rpcSeq = 1;
  const rpc = async (
    method: string,
    rpcParams: unknown,
    sessionId?: string
  ): Promise<{ result: unknown; sessionId?: string }> => {
    const id = rpcSeq++;
    const res = await postPinnedUpstreamHttp(
      targetUrl,
      sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
      JSON.stringify({ jsonrpc: "2.0", id, method, params: rpcParams }),
      remainingTimeoutMs(),
      pinnedAddress,
      {
        maxResponseBytes: MINI_HTTP_MAX_RESPONSE_BYTES,
        rejectUnauthorized: params?.rejectUnauthorized ?? true
      }
    );
    const nextSession = res.sessionId || sessionId;
    const body = parseStreamableHttpRpcText(res.status, res.contentType, res.raw, id);
    if (body?.error) {
      throw new Error(body.error.message || `Upstream MCP error (${body.error.code ?? "unknown"})`);
    }
    return { result: body?.result, sessionId: nextSession };
  };

  const sendNotification = async (method: string, sessionId?: string): Promise<void> => {
    try {
      await postPinnedUpstreamHttp(
        targetUrl,
        sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
        JSON.stringify({ jsonrpc: "2.0", method }),
        Math.min(3_000, remainingTimeoutMs()),
        pinnedAddress,
        {
          maxResponseBytes: MINI_HTTP_MAX_RESPONSE_BYTES,
          rejectUnauthorized: params?.rejectUnauthorized ?? true
        }
      );
    } catch {
      // Best-effort notification for MCP servers that require notifications/initialized.
    }
  };

  const closeSessionBestEffort = async (sessionId: string | undefined): Promise<void> => {
    if (!sessionId) return;
    const left = deadlineMs - Date.now();
    if (left < 200) return;
    try {
      await postPinnedUpstreamHttp(
        targetUrl,
        { ...baseHeaders, "mcp-session-id": sessionId },
        "",
        Math.min(2_000, left),
        pinnedAddress,
        {
          method: "DELETE",
          maxResponseBytes: MINI_HTTP_MAX_RESPONSE_BYTES,
          rejectUnauthorized: params?.rejectUnauthorized ?? true
        }
      );
    } catch {
      // Best-effort session teardown.
    }
  };

  let sessionId: string | undefined;
  let initialized = false;
  try {
    const initRes = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "nomsod-mini", version: "1.0.0" }
    });
    sessionId = initRes.sessionId;
    initialized = true;
  } catch (err) {
    if (!isIgnorableInitError(err)) {
      throw err;
    }
  }

  try {
    if (initialized) {
      await sendNotification("notifications/initialized", sessionId);
    }

    const fetchAllTools = async (): Promise<RawUpstreamTool[]> => {
      const collected: RawUpstreamTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
        const { result, sessionId: nextSid } = await rpc(
          "tools/list",
          cursor ? { cursor } : {},
          sessionId
        );
        sessionId = nextSid ?? sessionId;
        if (!result || typeof result !== "object") break;
        const rawTools = (result as { tools?: unknown }).tools;
        if (Array.isArray(rawTools)) {
          for (const item of rawTools) {
            collected.push(item as RawUpstreamTool);
            if (collected.length >= MAX_CACHED_TOOLS) break;
          }
        }
        const nextCursor = (result as { nextCursor?: unknown }).nextCursor;
        if (typeof nextCursor !== "string" || !nextCursor.trim() || collected.length >= MAX_CACHED_TOOLS) {
          break;
        }
        cursor = nextCursor;
      }
      if (cacheKey) {
        setCachedToolCatalog(cacheKey, collected, Date.now());
      }
      return collected;
    };

    if (action === "list_tools") {
      const allTools = await fetchAllTools();
      return formatToolSummaries(record, allTools);
    }

    if (action === "describe_tool") {
      const requestedTool = String(params?.toolName || "");
      if (!isUpstreamToolAllowed(record, requestedTool)) return null;
      const allTools = await fetchAllTools();
      return findToolDetail(record, allTools, requestedTool);
    }

    const toolName = String(params?.toolName || "");
    if (!toolName) {
      throw new Error("toolName is required for upstream MCP call_tool.");
    }
    if (!isUpstreamToolAllowed(record, toolName)) {
      throw new Error(`Tool "${toolName}" is not allowed on upstream MCP "${record.id}".`);
    }
    const { result } = await rpc(
      "tools/call",
      { name: toolName, arguments: params?.arguments ?? {} },
      sessionId
    );
    return result;
  } finally {
    await closeSessionBestEffort(sessionId);
  }
}

function formatToolSummaries(
  record: UpstreamMcpRecord,
  tools: readonly RawUpstreamTool[]
): UpstreamMcpToolSummary[] {
  return tools
    .filter(
      (t): t is RawUpstreamTool & { name: string } =>
        typeof t?.name === "string" && isUpstreamToolAllowed(record, t.name)
    )
    .map(t => ({
      name: t.name,
      ...(typeof t.description === "string" ? { description: t.description.slice(0, 200) } : {})
    }));
}

function findToolDetail(
  record: UpstreamMcpRecord,
  tools: readonly RawUpstreamTool[],
  requestedTool: string
): UpstreamMcpToolDetail | null {
  if (!isUpstreamToolAllowed(record, requestedTool)) return null;
  const match = tools.find(
    (t): t is RawUpstreamTool & { name: string } => t?.name === requestedTool
  );
  if (!match) return null;
  return {
    name: match.name,
    ...(typeof match.description === "string" ? { description: match.description } : {}),
    ...(match.inputSchema && typeof match.inputSchema === "object"
      ? { inputSchema: match.inputSchema as Record<string, unknown> }
      : {})
  };
}

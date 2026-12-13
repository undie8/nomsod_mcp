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
  MINI_HTTP_MAX_TIMEOUT_MS,
  assertSafeMiniHttpsUrl,
  resolveAndPinMiniHttpsUrl,
  type MiniDnsLookup
} from "./mini-ssrf.js";

const ENV_PLACEHOLDER_RE = /\$\{[A-Za-z0-9_]+\}/;

interface StreamableRpcEnvelope {
  error?: { message?: string; code?: unknown };
  result?: unknown;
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

function parseStreamableHttpRpcText(
  status: number,
  contentType: string,
  raw: string
): StreamableRpcEnvelope {
  const ct = contentType.toLowerCase();
  if (status < 200 || status >= 300) {
    throw new Error(`HTTP ${status}: ${raw.slice(0, 300)}`);
  }
  if (ct.includes("application/json")) {
    return JSON.parse(raw) as StreamableRpcEnvelope;
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line.startsWith("data:")) {
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;
      try {
        return JSON.parse(jsonStr) as StreamableRpcEnvelope;
      } catch {
        // Keep scanning for last JSON payload.
      }
    }
  }
  throw new Error(`Unexpected upstream MCP HTTP response: ${raw.slice(0, 200)}`);
}

export async function callMiniHttpUpstreamMcp(
  record: UpstreamMcpRecord,
  action: "list_tools" | "describe_tool" | "call_tool",
  params?: {
    toolName?: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    lookupHost?: MiniDnsLookup;
    extraBlockedIps?: ReadonlySet<string>;
  }
): Promise<unknown> {
  if (record.transport !== "http" || !record.url) {
    throw new Error(`Upstream MCP "${record.id}" is not configured for HTTPS Streamable HTTP transport.`);
  }
  const policyCheck = isAllowedMiniUpstreamTransport("streamable-http", record.url);
  if (!policyCheck.allowed) {
    throw new Error(`Upstream MCP "${record.id}" is blocked by Nomsod Mini policy (${policyCheck.code}).`);
  }
  assertNoMiniEnvPlaceholders(record.headers);

  const target = await resolveAndPinMiniHttpsUrl(record.url, {
    label: `upstream MCP "${record.id}"`,
    lookupHost: params?.lookupHost,
    extraBlockedIps: params?.extraBlockedIps
  });

  const timeoutMs = Math.max(
    1_000,
    Math.min(MINI_HTTP_MAX_TIMEOUT_MS, Math.trunc(params?.timeoutMs ?? MINI_HTTP_DEFAULT_TIMEOUT_MS))
  );
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    ...(record.headers ?? {})
  };

  const rpc = async (
    method: string,
    rpcParams: unknown,
    sessionId?: string
  ): Promise<{ result: unknown; sessionId?: string }> => {
    const res = await postPinnedUpstreamHttp(
      target.url.toString(),
      sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: rpcParams }),
      timeoutMs,
      { address: target.address, family: target.family }
    );
    const nextSession = res.sessionId || sessionId;
    const body = parseStreamableHttpRpcText(res.status, res.contentType, res.raw);
    if (body?.error) {
      throw new Error(body.error.message || `Upstream MCP error (${body.error.code ?? "unknown"})`);
    }
    return { result: body?.result, sessionId: nextSession };
  };

  let sessionId: string | undefined;
  try {
    const initRes = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "nomsod-mini", version: "1.0.0" }
    });
    sessionId = initRes.sessionId;
  } catch {
    // Stateless HTTP MCP servers may accept tools/list and tools/call without initialize.
  }

  type RawUpstreamTool = { name?: unknown; description?: unknown; inputSchema?: unknown };
  const extractToolList = (result: unknown): RawUpstreamTool[] => {
    if (!result || typeof result !== "object") return [];
    const raw = (result as { tools?: unknown }).tools;
    return Array.isArray(raw) ? (raw as RawUpstreamTool[]) : [];
  };

  if (action === "list_tools") {
    const { result } = await rpc("tools/list", {}, sessionId);
    const tools: UpstreamMcpToolSummary[] = extractToolList(result)
      .filter(
        (t): t is RawUpstreamTool & { name: string } =>
          typeof t?.name === "string" && isUpstreamToolAllowed(record, t.name)
      )
      .map(t => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 200) } : {})
      }));
    return tools;
  }

  if (action === "describe_tool") {
    const requestedTool = String(params?.toolName || "");
    if (!isUpstreamToolAllowed(record, requestedTool)) return null;
    const { result } = await rpc("tools/list", {}, sessionId);
    const match = extractToolList(result).find(
      (t): t is RawUpstreamTool & { name: string } => t?.name === requestedTool
    );
    if (!match) return null;
    const detail: UpstreamMcpToolDetail = {
      name: match.name,
      ...(typeof match.description === "string" ? { description: match.description } : {}),
      ...(match.inputSchema && typeof match.inputSchema === "object"
        ? { inputSchema: match.inputSchema as Record<string, unknown> }
        : {})
    };
    return detail;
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
}

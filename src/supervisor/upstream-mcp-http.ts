import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { URL } from "node:url";
import { readDotEnvFile } from "../shared/env.js";
import {
  isUpstreamToolAllowed,
  resolveEnvPlaceholders,
  type UpstreamMcpRecord,
  type UpstreamMcpToolDetail,
  type UpstreamMcpToolSummary
} from "../shared/upstream-mcp-types.js";
import { getBlockedNomsodInternalPorts } from "./cluster-sync-utils.js";
import {
  extractMappedIpv4,
  isBlockedTransitionIpv6,
  isIpv6LinkLocal,
  isIpv6Loopback,
  isIpv6Multicast,
  isIpv6UniqueLocal,
  isIpv6Unspecified
} from "../shared/ssrf-ip.js";

const MAX_UPSTREAM_HTTP_RESPONSE_BYTES = 8 * 1024 * 1024;

interface StreamableRpcEnvelope {
  error?: { message?: string; code?: unknown };
  result?: unknown;
}

function parseStreamableHttpRpcText(status: number, contentType: string, raw: string): StreamableRpcEnvelope {
  const ct = contentType.toLowerCase();
  if (status < 200 || status >= 300) {
    throw new Error(`HTTP ${status}: ${raw.slice(0, 300)}`);
  }
  if (ct.includes("application/json")) {
    return JSON.parse(raw) as StreamableRpcEnvelope;
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("data:")) {
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;
      try {
        return JSON.parse(jsonStr) as StreamableRpcEnvelope;
      } catch {}
    }
  }
  throw new Error(`Unexpected upstream MCP HTTP response: ${raw.slice(0, 200)}`);
}

export async function postPinnedUpstreamHttp(
  rawUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  pinnedAddress?: { address: string; family: number },
  options?: {
    maxResponseBytes?: number;
    method?: "POST" | "DELETE";
    rejectUnauthorized?: boolean;
  }
): Promise<{ status: number; contentType: string; sessionId?: string; raw: string }> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  const mod = isHttps ? https : http;
  const method = options?.method ?? "POST";
  const maxBytes = Math.max(
    1024,
    Math.min(MAX_UPSTREAM_HTTP_RESPONSE_BYTES, Math.trunc(options?.maxResponseBytes ?? MAX_UPSTREAM_HTTP_RESPONSE_BYTES))
  );
  const payload = method === "DELETE" ? Buffer.alloc(0) : Buffer.from(body, "utf8");
  const reqHeaders: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "host") {
      continue;
    }
    reqHeaders[k] = v;
  }
  if (method !== "DELETE") {
    reqHeaders["content-length"] = payload.byteLength;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (
      err: Error | null,
      value?: { status: number; contentType: string; sessionId?: string; raw: string }
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value!);
    };

    const pinnedLookup: http.RequestOptions["lookup"] | undefined = pinnedAddress
      ? ((_hostname, options, cb) => {
          const isAll = typeof options === "object" && options !== null && "all" in options && Boolean(options.all);
          if (isAll) {
            (cb as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(
              null,
              [{ address: pinnedAddress.address, family: pinnedAddress.family }]
            );
          } else {
            cb(null, pinnedAddress.address, pinnedAddress.family);
          }
        })
      : undefined;

    const reqOptions: https.RequestOptions = {
      method,
      headers: reqHeaders,
      ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
      ...(isHttps
        ? {
            servername: parsed.hostname,
            rejectUnauthorized: options?.rejectUnauthorized ?? true
          }
        : {})
    };

    const req = mod.request(parsed, reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        finish(new Error(`Upstream MCP HTTP request redirected (HTTP ${status}), redirects are not allowed.`));
        return;
      }
      const contentLength = Number(res.headers["content-length"] || "");
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        finish(new Error(`Upstream MCP HTTP response exceeded ${maxBytes} byte limit.`));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxBytes) {
          finish(new Error(`Upstream MCP HTTP response exceeded ${maxBytes} byte limit.`));
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      res.on("end", () => {
        const ctHeader = res.headers["content-type"];
        const sidHeader = res.headers["mcp-session-id"];
        finish(null, {
          status,
          contentType: Array.isArray(ctHeader) ? ctHeader.join(", ") : String(ctHeader || ""),
          sessionId: Array.isArray(sidHeader) ? sidHeader[0] : sidHeader,
          raw: Buffer.concat(chunks, total).toString("utf8")
        });
      });
      res.on("aborted", () => {
        finish(new Error("Upstream MCP HTTP response aborted mid-stream."));
      });
      res.on("close", () => {
        if (!res.complete) {
          finish(new Error("Upstream MCP HTTP response closed prematurely before completion."));
        }
      });
      res.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Upstream MCP HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    req.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    if (method === "DELETE") {
      req.end();
    } else {
      req.end(payload);
    }
  });
}

function isTailscaleCgnatIp(host: string): boolean {
  const m = host.match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

function isRfc1918Ip(host: string): boolean {
  if (host.startsWith("10.") || host.startsWith("192.168.")) return true;
  const m = host.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 16 && second <= 31;
}

function isIpv4MulticastOrReserved(host: string): boolean {
  if (!net.isIPv4(host)) return false;
  const first = Number(host.split(".")[0]);
  return Number.isFinite(first) && first >= 224;
}

export function getBlockedLoopbackPorts(): Set<number> {
  return getBlockedNomsodInternalPorts();
}

function assertSafeHostOrIp(rawHost: string, port: number): void {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const mappedIpv4 = extractMappedIpv4(host);
  if (mappedIpv4) {
    assertSafeHostOrIp(mappedIpv4, port);
    return;
  }
  if (
    host === "0.0.0.0" ||
    host.startsWith("0.") ||
    isIpv6Unspecified(host) ||
    host === "metadata" ||
    host.startsWith("metadata.") ||
    host === "metadata.google.internal" ||
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    isIpv6LinkLocal(host) ||
    isIpv6UniqueLocal(host) ||
    isIpv6Multicast(host) ||
    isBlockedTransitionIpv6(host) ||
    isTailscaleCgnatIp(host) ||
    isIpv4MulticastOrReserved(host)
  ) {
    throw new Error(`Refusing to call blocked internal/metadata host for upstream MCP: ${host}`);
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    isIpv6Loopback(host) ||
    host.startsWith("127.")
  ) {
    if (getBlockedNomsodInternalPorts().has(port)) {
      throw new Error(`Refusing to call internal Nomsod loopback port (${port}) via HTTP upstream MCP`);
    }
    return;
  }
  if (isRfc1918Ip(host) && getBlockedNomsodInternalPorts().has(port)) {
    throw new Error(`Refusing to call internal Nomsod port (${port}) on private host via HTTP upstream MCP`);
  }
}

export function assertSafeHttpUpstreamUrl(rawUrl: string): void {
  if (process.env.NOMSOD_UPSTREAM_ALLOW_PRIVATE_HOSTS === "true") return;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid HTTP upstream MCP URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported HTTP upstream MCP URL protocol: ${parsed.protocol}`);
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  assertSafeHostOrIp(parsed.hostname, port);
}

export async function assertSafeHttpUpstreamUrlResolved(
  rawUrl: string
): Promise<{ address: string; family: number } | undefined> {
  assertSafeHttpUpstreamUrl(rawUrl);
  if (process.env.NOMSOD_UPSTREAM_ALLOW_PRIVATE_HOSTS === "true") return undefined;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || net.isIP(host) !== 0) {
    return undefined;
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Refusing to call HTTP upstream MCP host "${host}": DNS resolution failed (${msg})`);
  }
  for (const entry of records) {
    assertSafeHostOrIp(entry.address, port);
  }
  return records[0] ? { address: records[0].address, family: records[0].family } : undefined;
}

export async function callHttpUpstreamMcp(
  record: UpstreamMcpRecord,
  action: "list_tools" | "describe_tool" | "call_tool",
  params?: {
    toolName?: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    fallbackEnv?: Record<string, string>;
  }
): Promise<unknown> {
  if (record.transport !== "http" || !record.url) {
    throw new Error(`Upstream MCP "${record.id}" is not configured for HTTP transport.`);
  }
  const pinnedAddress = await assertSafeHttpUpstreamUrlResolved(record.url);
  let { resolved, missingVars, blockedVars } = resolveEnvPlaceholders(record.headers);
  if (blockedVars.length > 0) {
    throw new Error(
      `Upstream MCP "${record.id}" is not allowed to reference sensitive environment variable(s): ${blockedVars.join(", ")}`
    );
  }
  if (missingVars.length > 0) {
    let dotEnv: { file: string; values: Record<string, string> } | undefined;
    try {
      dotEnv = await readDotEnvFile();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read .env fallback for upstream MCP "${record.id}": ${msg}`);
    }
    const mergedEnv: NodeJS.ProcessEnv = {
      ...(params?.fallbackEnv || {}),
      ...(dotEnv?.values || {})
    };
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && v !== "") mergedEnv[k] = v;
    }
    ({ resolved, missingVars, blockedVars } = resolveEnvPlaceholders(record.headers, mergedEnv));
    if (blockedVars.length > 0) {
      throw new Error(
        `Upstream MCP "${record.id}" is not allowed to reference sensitive environment variable(s): ${blockedVars.join(", ")}`
      );
    }
  }
  if (missingVars.length > 0) {
    throw new Error(
      `Upstream MCP "${record.id}" requires environment variable(s) not set on supervisor: ${missingVars.join(", ")}`
    );
  }
  const timeoutMs = Math.max(1_000, Math.min(180_000, Math.trunc(params?.timeoutMs ?? 60_000)));
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    ...resolved
  };

  const rpc = async (
    method: string,
    rpcParams: unknown,
    sessionId?: string
  ): Promise<{ result: unknown; sessionId?: string }> => {
    const res = await postPinnedUpstreamHttp(
      record.url!,
      sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : baseHeaders,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: rpcParams }),
      timeoutMs,
      pinnedAddress
    );
    const nextSession = res.sessionId || sessionId;
    const body = parseStreamableHttpRpcText(res.status, res.contentType, res.raw);
    if (body?.error) {
      throw new Error(body.error.message || `Upstream MCP error (${body.error.code ?? "unknown"})`);
    }
    return { result: body?.result, sessionId: nextSession };
  };

  // Initialize session (best-effort for stateless servers)
  let sessionId: string | undefined;
  try {
    const initRes = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "nomsod-mcp-hub", version: "1.0.0" }
    });
    sessionId = initRes.sessionId;
  } catch {
    // Some stateless HTTP MCP servers accept tools/list and tools/call directly without initialize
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
      .filter((t): t is RawUpstreamTool & { name: string } => typeof t?.name === "string" && isUpstreamToolAllowed(record, t.name))
      .map((t) => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 200) } : {})
      }));
    return tools;
  }

  if (action === "describe_tool") {
    const requestedTool = String(params?.toolName || "");
    if (!isUpstreamToolAllowed(record, requestedTool)) return null;
    const { result } = await rpc("tools/list", {}, sessionId);
    const match = extractToolList(result).find((t): t is RawUpstreamTool & { name: string } => t?.name === requestedTool);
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

  const requestedCallTool = String(params?.toolName || "");
  if (!isUpstreamToolAllowed(record, requestedCallTool)) {
    throw new Error(
      `Tool "${requestedCallTool}" is blocked by upstream MCP "${record.id}" tool filter policy.`
    );
  }
  const { result } = await rpc(
    "tools/call",
    { name: requestedCallTool, arguments: params?.arguments || {} },
    sessionId
  );
  return result;
}

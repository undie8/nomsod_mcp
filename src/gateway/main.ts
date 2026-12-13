import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { RemoteComputerHub } from "./hub-client.js";
import { getNomsodVersion } from "../shared/version.js";
import {
  createNomsodMcpHandler,
  MCP_MAX_REQUEST_BODY_BYTES,
  parseMcpToolsets,
  runWithMcpRequestContext,
  type CheckpointNudgeResetPayload
} from "./mcp.js";
import { createToolAuditLogger, isToolAuditEnabled } from "./audit-log.js";

const MAX_INTERNAL_RESET_BODY_BYTES = 16 * 1024;

async function readBoundedJsonObject(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      return null;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function verifyRuntimeKey(
  providedHeader: string | string[] | undefined,
  expectedKey: string
): boolean {
  if (!expectedKey || typeof providedHeader !== "string" || !providedHeader) {
    return false;
  }
  const providedDigest = createHash("sha256").update(providedHeader, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expectedKey, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function createGatewayHttpServer(options: {
  controlKey: string;
  version: string;
  mcpNodeHandler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void;
  onCheckpointReset?: (payload: CheckpointNudgeResetPayload) => number;
}): http.Server {
  const { controlKey, version, mcpNodeHandler, onCheckpointReset } = options;
  const server = http.createServer(async (req, res) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      } catch {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_request_url" }));
        return;
      }

      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({
          ok: true,
          service: "nomsod-runtime",
          version,
          pid: process.pid
        }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/internal/checkpoint-nudge/reset") {
        if (!verifyRuntimeKey(req.headers["x-nomsod-runtime-key"], controlKey)) {
          res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const body = await readBoundedJsonObject(req, MAX_INTERNAL_RESET_BODY_BYTES);
        if (!body) {
          res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "invalid_json_body" }));
          return;
        }
        const scopeKeys = Array.isArray(body.scopeKeys)
          ? body.scopeKeys.filter((v): v is string => typeof v === "string").slice(0, 32)
          : undefined;
        const accountEmails = Array.isArray(body.accountEmails)
          ? body.accountEmails.filter((v): v is string => typeof v === "string").slice(0, 16)
          : undefined;
        const resetAtMs =
          typeof body.resetAtMs === "number" && Number.isFinite(body.resetAtMs) && body.resetAtMs > 0
            ? body.resetAtMs
            : undefined;
        const resetCount = onCheckpointReset
          ? onCheckpointReset({ scopeKeys, accountEmails, resetAtMs })
          : 0;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true, resetCount }));
        return;
      }

      if (url.pathname === "/mcp") {
        if (!verifyRuntimeKey(req.headers["x-nomsod-runtime-key"], controlKey)) {
          res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const rawEmail = req.headers["x-nomsod-account-email"];
        const rawTokenKey = req.headers["x-nomsod-token-key"];
        const accountEmail =
          typeof rawEmail === "string" && rawEmail.trim()
            ? rawEmail.trim().toLowerCase()
            : undefined;
        const tokenKey =
          typeof rawTokenKey === "string" && rawTokenKey.trim()
            ? rawTokenKey.trim()
            : undefined;
        const rawToolsets =
          url.searchParams.get("tools")?.trim() ||
          url.searchParams.get("toolsets")?.trim() ||
          req.headers["x-nomsod-toolsets"];
        const toolsets = parseMcpToolsets(rawToolsets);
        await runWithMcpRequestContext({ accountEmail, tokenKey, toolsets }, () =>
          mcpNodeHandler(req, res)
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
    } catch (error) {
      console.error("[runtime] unhandled request error:", error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 330_000;
  return server;
}

function exitWhenParentDisconnects(label: string, server: http.Server): void {
  if (!process.connected) return;

  process.once("disconnect", () => {
    console.warn(`[${label}] parent IPC disconnected; exiting to avoid orphan process`);

    const forceTimer = setTimeout(() => process.exit(0), 2_000);
    forceTimer.unref();

    server.close(() => process.exit(0));
  });
}

function normalizeModulePath(filePath: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(filePath);
  } catch {
    resolved = path.resolve(filePath);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  normalizeModulePath(process.argv[1]) === normalizeModulePath(fileURLToPath(import.meta.url));

if (isMainModule) {
  const host = "127.0.0.1";
  const port = Number(process.env.NOMSOD_INTERNAL_PORT || 3220);
  const controlBase = process.env.NOMSOD_CONTROL_URL || "http://127.0.0.1:3221";
  const controlKey = process.env.NOMSOD_CONTROL_KEY || "";
  const version = getNomsodVersion(process.cwd());

  if (!controlKey) {
    console.error("[runtime] NOMSOD_CONTROL_KEY is required.");
    process.exit(2);
  }

  const hub = new RemoteComputerHub(controlBase, controlKey);
  const auditLogger = isToolAuditEnabled() ? createToolAuditLogger() : undefined;
  const mcp = createNomsodMcpHandler(hub, { auditLogger });
  const mcpNodeHandler = toNodeHandler(mcp, {
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    onerror: error => console.error("[runtime] MCP adapter error:", error)
  });

  const server = createGatewayHttpServer({
    controlKey,
    version,
    mcpNodeHandler,
    onCheckpointReset: payload => mcp.resetCheckpointTrackers(payload)
  });

  server.listen(port, host, () => {
    console.log(`[runtime] listening on http://${host}:${port}`);
  });

  exitWhenParentDisconnects("runtime", server);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

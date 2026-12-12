import crypto from "node:crypto";
import http from "node:http";
import { URL } from "node:url";
import { getNomsodVersion } from "../shared/version.js";
import { executeAction, shutdownActions } from "./actions.js";

const host = "127.0.0.1";
const port = Number(process.env.NOMSOD_AGENT_WORKER_PORT || 3230);
const workerAuthToken = (process.env.NOMSOD_AGENT_WORKER_TOKEN || "").trim();
const allowInsecureWorker = process.env.NOMSOD_ALLOW_INSECURE_WORKER === "true";
const version = getNomsodVersion(process.cwd());

if (!workerAuthToken && !allowInsecureWorker) {
  console.error("[agent-worker] FATAL: NOMSOD_AGENT_WORKER_TOKEN is required unless NOMSOD_ALLOW_INSECURE_WORKER=true");
  process.exit(1);
}

function isAuthorizedExecuteRequest(req: http.IncomingMessage): { ok: true } | { ok: false; status: number; error: string } {
  if (req.headers.origin) {
    return { ok: false, status: 403, error: "forbidden_origin" };
  }
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return { ok: false, status: 415, error: "unsupported_media_type" };
  }
  if (!workerAuthToken) {
    if (allowInsecureWorker) {
      return { ok: true };
    }
    return { ok: false, status: 401, error: "unauthorized" };
  }
  const header = String(req.headers.authorization || "");
  const expected = `Bearer ${workerAuthToken}`;
  const ha = crypto.createHash("sha256").update(header, "utf8").digest();
  const hb = crypto.createHash("sha256").update(expected, "utf8").digest();
  if (!crypto.timingSafeEqual(ha, hb)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 8 * 1024 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

const server = http.createServer(async (req, res) => {
  let url: URL;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    if (!res.headersSent) {
      sendJson(res, 400, { error: "bad_request" });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "nomsod-agent-worker",
      version,
      pid: process.pid
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/execute") {
    const auth = isAuthorizedExecuteRequest(req);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const method = typeof body.method === "string" ? body.method : "";
      if (!method) throw new Error("method is required");
      const result = await executeAction(method, body.params);
      sendJson(res, 200, { result });
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  sendJson(res, 404, { error: "not_found" });
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 330_000;

server.listen(port, host, () => {
  console.log(`[agent-worker] listening on http://${host}:${port}`);
});

let shuttingDown = false;
function shutdownWorker(): void {
  if (shuttingDown) return;
  shuttingDown = true;

  const forceTimer = setTimeout(() => process.exit(0), 2_500);
  forceTimer.unref();

  void shutdownActions().catch(() => {}).finally(() => {
    server.close(() => process.exit(0));
  });
}

function exitWhenParentDisconnects(label: string): void {
  if (!process.connected) return;

  process.once("disconnect", () => {
    console.warn(`[${label}] parent IPC disconnected; exiting to avoid orphan process`);
    shutdownWorker();
  });
}

exitWhenParentDisconnects("agent-worker");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => shutdownWorker());
}

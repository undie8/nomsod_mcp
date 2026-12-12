import http from "node:http";
import { URL } from "node:url";
import type { AgentSshMeshSummary } from "../shared/ssh-mesh-types.js";
import type { AgentWorkerManager } from "./worker-manager.js";
import type { JobManager } from "./job-manager.js";
import { isAuthorizedControlRequest } from "./agent-guardian-helpers.js";

export interface AgentHealthServerDeps {
  root: string;
  version: string;
  clusterId: string;
  healthPort: number;
  agentControlKey: string;
  workerManager: AgentWorkerManager;
  jobManager: JobManager;
  sshMeshSummary: AgentSshMeshSummary;
  getConnectedGatewayCount: () => number;
  getConfiguredGatewayCount: () => number;
}

export async function startAgentHealthServer(deps: AgentHealthServerDeps): Promise<http.Server> {
  const {
    root,
    version,
    clusterId,
    healthPort,
    agentControlKey,
    workerManager,
    jobManager,
    sshMeshSummary,
    getConnectedGatewayCount,
    getConfiguredGatewayCount
  } = deps;

  const healthServer = http.createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "bad_request" }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const connectedCount = getConnectedGatewayCount();
      const activeWorker = workerManager.status().active;
      const healthy = Boolean(activeWorker && activeWorker.alive !== false);
      res.writeHead(healthy ? 200 : 503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({
        ok: healthy,
        service: "nomsod-agent-guardian",
        version,
        clusterId,
        guardianPid: process.pid,
        gatewayConnected: connectedCount > 0,
        connectedGateways: connectedCount,
        configuredGateways: getConfiguredGatewayCount(),
        worker: activeWorker,
        activeJobs: jobManager.listJobs().filter(j => j.status === "running").length,
        lastAction: jobManager.getLastAction(),
        sshMesh: sshMeshSummary
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/jobs") {
      if (!isAuthorizedControlRequest(req, root, agentControlKey)) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      res.end(JSON.stringify({
        ok: true,
        jobs: jobManager.listJobs(),
        lastAction: jobManager.getLastAction()
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/jobs/cancel") {
      if (!isAuthorizedControlRequest(req, root, agentControlKey)) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.headers.origin) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "forbidden_origin" }));
        return;
      }
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        res.writeHead(415, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "unsupported_media_type" }));
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > 64 * 1024) {
            throw new Error("Request body too large");
          }
          chunks.push(buf);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const jobId = String(parsed.jobId || "");
        const result = await jobManager.cancel(jobId);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        });
        res.end(JSON.stringify(result));
      } catch (err: unknown) {
        res.writeHead(400, {
          "content-type": "application/json; charset=utf-8"
        });
        const msg = err instanceof Error ? err.message : "Invalid JSON";
        res.end(JSON.stringify({ ok: false, error: msg || "Invalid JSON" }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      healthServer.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      healthServer.off("error", onError);
      resolve();
    };

    healthServer.once("error", onError);
    healthServer.once("listening", onListening);
    healthServer.listen(healthPort, "127.0.0.1");
  });

  console.log(`[agent-guardian] health=http://127.0.0.1:${healthPort}/health`);
  return healthServer;
}

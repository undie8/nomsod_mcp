import crypto from "node:crypto";
import dns from "node:dns";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { URL } from "node:url";
import type { AgentRequest } from "../shared/protocol.js";
import type { SshMeshNodeRecord } from "../shared/ssh-mesh-types.js";
import type { AgentWorkerManager } from "./worker-manager.js";
import type { JobManager } from "./job-manager.js";

export function readInstallRole(baseDir: string): string | undefined {
  try {
    return readFileSync(path.join(baseDir, "data", "install-role.txt"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function loadOrCreateAgentControlKey(baseDir: string): string {
  const configured = (process.env.NOMSOD_CONTROL_KEY || "").trim();
  if (configured) return configured;

  const keyPath = process.env.NOMSOD_CONTROL_KEY_PATH || path.resolve(baseDir, "data", "control.key");
  try {
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, "utf8").trim();
      if (existing) return existing;
    }
  } catch {}

  const generated = "nsc_" + crypto.randomBytes(32).toString("base64url");
  mkdirSync(path.dirname(keyPath), { recursive: true });
  const tmpPath = `${keyPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, generated + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { chmodSync(tmpPath, 0o600); } catch {}
    try {
      linkSync(tmpPath, keyPath);
      return generated;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        try {
          const winner = readFileSync(keyPath, "utf8").trim();
          if (winner) return winner;
        } catch {}
        // Pre-existing 0-byte/whitespace truncated file: self-heal atomically via rename.
        renameSync(tmpPath, keyPath);
        return generated;
      }
      throw err;
    }
  } finally {
    try { unlinkSync(tmpPath); } catch {}
  }
}

export function safeEqualControlKey(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function isAuthorizedControlRequest(
  req: http.IncomingMessage,
  baseDir: string,
  agentControlKey: string
): boolean {
  const headerVal = req.headers["x-nomsod-control-key"];
  const provided = typeof headerVal === "string" ? headerVal.trim() : "";
  if (!provided) return false;

  const envKey = (process.env.NOMSOD_CONTROL_KEY || "").trim();
  if (envKey && safeEqualControlKey(provided, envKey)) return true;

  const keyPath = process.env.NOMSOD_CONTROL_KEY_PATH || path.resolve(baseDir, "data", "control.key");
  try {
    if (existsSync(keyPath)) {
      const fileKey = readFileSync(keyPath, "utf8").trim();
      if (fileKey && safeEqualControlKey(provided, fileKey)) return true;
    }
  } catch {}

  return safeEqualControlKey(provided, agentControlKey);
}

export function extractSafeActionDetail(params: Record<string, unknown>): string {
  return typeof params.path === "string"
    ? params.path
    : typeof params.command === "string"
      ? params.command
      : typeof params.query === "string"
        ? params.query
        : typeof params.url === "string"
          ? params.url
          : typeof params.selector === "string"
            ? params.selector
            : typeof params.text === "string"
              ? "[redacted]"
              : typeof params.key === "string"
                ? params.key
                : typeof params.title === "string"
                  ? params.title
                  : "";
}

export function createAgentResilientLookup(
  dnsServers: string[],
  options?: { logPrefix?: string }
) {
  const fallbackResolver = new dns.promises.Resolver();
  if (dnsServers.length > 0) {
    fallbackResolver.setServers(dnsServers);
  }
  const logPrefix = options?.logPrefix !== undefined ? options.logPrefix : "[agent-guardian]";

  type LookupCallback = (
    err: NodeJS.ErrnoException | null,
    address?: string | dns.LookupAddress[],
    family?: number
  ) => void;

  return function resilientLookup(
    hostname: string,
    options: dns.LookupOptions | number,
    callback: LookupCallback
  ): void {
    const opts: dns.LookupOptions = typeof options === "number" ? { family: options } : options || {};
    const handleResult = async (
      error: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => {
      if (!error) {
        if (opts.all === true) {
          callback(null, address);
        } else {
          callback(null, address, family);
        }
        return;
      }

      if (!["ENOTFOUND", "EAI_AGAIN"].includes(error.code || "")) {
        callback(error);
        return;
      }

      try {
        const [v4, v6] = await Promise.allSettled([
          fallbackResolver.resolve4(hostname),
          fallbackResolver.resolve6(hostname)
        ]);

        const addresses: Array<{ address: string; family: 4 | 6 }> = [];
        if (v4.status === "fulfilled") {
          addresses.push(...v4.value.map(addr => ({ address: addr, family: 4 as const })));
        }
        if (v6.status === "fulfilled") {
          addresses.push(...v6.value.map(addr => ({ address: addr, family: 6 as const })));
        }

        if (addresses.length === 0) {
          callback(error);
          return;
        }

        if (logPrefix) {
          console.warn(
            `${logPrefix} system DNS failed for ${hostname}; using fallback DNS ${dnsServers.join(",")}`
          );
        }

        if (opts.all === true) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      } catch {
        callback(error);
      }
    };

    if (opts.all === true) {
      dns.lookup(hostname, { ...opts, all: true }, (error, addresses) => {
        void handleResult(error, addresses);
      });
    } else {
      dns.lookup(hostname, { ...opts, all: false }, (error, address, family) => {
        void handleResult(error, address, family);
      });
    }
  };
}

export async function probeNomsodPeerGateway(gatewayUrl: string, clusterId: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(gatewayUrl.replace(/^ws:/, "http:"));
    url.pathname = "/health";
    url.search = "";
  } catch {
    return false;
  }

  return new Promise(resolve => {
    const req = http.get(url, { timeout: 1_200 }, res => {
      const chunks: Buffer[] = [];
      let size = 0;

      res.on("data", chunk => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size <= 16 * 1024) chunks.push(buffer);
      });

      res.on("end", () => {
        if (res.statusCode !== 200 || size > 16 * 1024) {
          resolve(false);
          return;
        }

        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(
            body?.ok === true &&
            body?.service === "nomsod-peer" &&
            (body?.clusterId === undefined || body?.clusterId === clusterId)
          );
        } catch {
          resolve(false);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

export function sshNodeFingerprint(node: SshMeshNodeRecord): string {
  return JSON.stringify({
    displayName: node.displayName,
    alias: node.alias,
    hostname: node.hostname,
    platform: node.platform,
    sshUser: node.sshUser,
    sshPort: node.sshPort,
    tailscaleIp: node.tailscaleIp || "",
    lanIps: node.lanIps,
    clientPublicKey: node.clientPublicKey,
    hostPublicKeys: node.hostPublicKeys,
    sshdListening: node.sshdListening,
    windowsAdminKeysMode: node.windowsAdminKeysMode || ""
  });
}

export async function handleAgentRequest(
  request: AgentRequest,
  deps: { workerManager: AgentWorkerManager; jobManager: JobManager }
): Promise<unknown> {
  const { workerManager, jobManager } = deps;

  if (request.method === "agent.ping") {
    return {
      pong: true,
      agentTime: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime())
    };
  }

  if (request.method === "agent.runtime_status") {
    return workerManager.status();
  }

  if (request.method === "agent.reload_runtime") {
    return workerManager.reload();
  }

  if (request.method === "agent.rollback_runtime") {
    return workerManager.rollback();
  }

  if (request.method === "job.start") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    return jobManager.start({
      command: String(params.command || ""),
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      shell: typeof params.shell === "string" ? params.shell : undefined,
      timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined
    });
  }

  if (request.method === "job.status") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    const jobId = String(params.jobId || "");
    const maxLines = typeof params.maxLines === "number" ? params.maxLines : undefined;
    const outputMode: "tail" | "head_tail" =
      params.outputMode === "head_tail" ? "head_tail" : "tail";
    const waitMs =
      typeof params.waitMs === "number" && Number.isFinite(params.waitMs) && params.waitMs > 0
        ? Math.min(Math.trunc(params.waitMs), 25_000)
        : 0;
    const record = waitMs > 0
      ? await jobManager.waitForStatus(jobId, maxLines, waitMs, outputMode)
      : jobManager.getStatus(jobId, maxLines, outputMode);
    if (!record) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return record;
  }

  if (request.method === "job.cancel") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    return jobManager.cancel(String(params.jobId || ""));
  }

  if (request.method === "job.send_input") {
    const params = (request.params && typeof request.params === "object"
      ? request.params
      : {}) as Record<string, unknown>;
    return jobManager.sendInput(
      String(params.jobId || ""),
      typeof params.input === "string" ? params.input : "",
      {
        appendNewline: typeof params.appendNewline === "boolean" ? params.appendNewline : undefined,
        closeStdin: typeof params.closeStdin === "boolean" ? params.closeStdin : undefined
      }
    );
  }

  if (request.method === "job.list") {
    return { jobs: jobManager.listJobs(), lastAction: jobManager.getLastAction() };
  }

  const start = Date.now();
  const params = request.params && typeof request.params === "object"
    ? request.params as Record<string, unknown>
    : {};
  const baseTimeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
      ? params.timeoutMs
      : request.method === "desktop.run_steps" || request.method === "cua.run_steps"
        ? 150_000
        : 120_000;
  // Route actions through the replaceable action worker with HTTP headroom (+15s,
  // or +35s for desktop.run_script which carries +30s QuickJS RPC overhead)
  // so worker actions can return structured timeout results cleanly, while keeping
  // long-running async jobs (job.start/status/cancel/send_input/list) in the Guardian.
  const headroomMs =
    request.method === "desktop.run_script" || request.method === "cua.run_script"
      ? 35_000
      : 15_000;
  const workerTimeoutMs = Math.min(330_000, Math.max(15_000, baseTimeoutMs + headroomMs));

  try {
    const result = await workerManager.execute(request.method, request.params, workerTimeoutMs);
    const detail = extractSafeActionDetail(params);
    jobManager.recordAction(request.method, detail, Date.now() - start, "completed");
    return result;
  } catch (error) {
    const detail = extractSafeActionDetail(params);
    jobManager.recordAction(request.method, detail, Date.now() - start, "failed");
    throw error;
  }
}

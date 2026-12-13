import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkersExtensionManager } from "../src/agent/workers-extension-manager.js";

const tempDirs: string[] = [];
const managers: WorkersExtensionManager[] = [];
const extraChildren: ChildProcess[] = [];

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function fetchHealth(port: number): Promise<Record<string, unknown> | null> {
  return new Promise(resolve => {
    const req = http.get({ hostname: "127.0.0.1", port, path: "/api/health", timeout: 1_000 }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

async function waitForHealth(
  port: number,
  predicate: (body: Record<string, unknown>) => boolean,
  timeoutMs = 8_000
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await fetchHealth(port);
    if (body && predicate(body)) return body;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for matching /api/health on port ${port}`);
}

const MOCK_DASHBOARD_SOURCE = `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const runtimeVersion = fs.readFileSync(path.resolve(path.dirname(scriptPath), "../../VERSION"), "utf8").trim();
const port = Number(process.env.NOMSOD_WORKERS_DASHBOARD_PORT);
const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid, scriptPath, runtimeVersion }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;

async function createFakeRoot(version: string): Promise<{ root: string; scriptPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-workers-ext-"));
  tempDirs.push(root);
  const extDir = path.join(root, "extensions", "gemini-workers");
  await fs.mkdir(extDir, { recursive: true });
  await fs.writeFile(path.join(root, "VERSION"), `${version}\n`, "utf8");
  const scriptPath = path.join(extDir, "dashboard.mjs");
  await fs.writeFile(scriptPath, MOCK_DASHBOARD_SOURCE, "utf8");
  return { root, scriptPath };
}

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()!.stop();
  }
  while (extraChildren.length > 0) {
    const child = extraChildren.pop()!;
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  }
  await new Promise(resolve => setTimeout(resolve, 150));
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("WorkersExtensionManager", () => {
  it("replaces an external dashboard when runtimeVersion or scriptPath differs, and keeps a matching one", async () => {
    const port = await getFreePort();
    const oldRoot = await createFakeRoot("0.4.146");
    const newRoot = await createFakeRoot("0.4.147");

    const oldChild = spawn(process.execPath, [oldRoot.scriptPath], {
      cwd: oldRoot.root,
      env: { ...process.env, NOMSOD_WORKERS_DASHBOARD_PORT: String(port) },
      stdio: "ignore",
      windowsHide: true
    });
    extraChildren.push(oldChild);
    const oldHealth = await waitForHealth(port, b => b.runtimeVersion === "0.4.146");
    expect(oldHealth.pid).toBe(oldChild.pid);

    // Manager pointing to 0.4.147 should stop the stale 0.4.146 instance and spawn its own
    const managerNew = new WorkersExtensionManager({ root: newRoot.root, port, host: "127.0.0.1" });
    managers.push(managerNew);
    managerNew.start();

    const newHealth = await waitForHealth(port, b => b.runtimeVersion === "0.4.147");
    expect(newHealth.pid).not.toBe(oldChild.pid);
    expect(path.resolve(String(newHealth.scriptPath)).toLowerCase()).toBe(path.resolve(newRoot.scriptPath).toLowerCase());

    // A second manager pointing to the same root & version should keep monitoring without replacing it
    const managerSame = new WorkersExtensionManager({ root: newRoot.root, port, host: "127.0.0.1" });
    managers.push(managerSame);
    managerSame.start();
    await new Promise(resolve => setTimeout(resolve, 400));
    const afterSame = await fetchHealth(port);
    expect(afterSame?.pid).toBe(newHealth.pid);
  });
});

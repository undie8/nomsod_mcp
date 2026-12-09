import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { archiveIncidentsLog, installFileLogging } from "../src/bootstrap/logging.js";
import { prepareShellInvocation } from "../src/agent/shell-helper.js";
import { writeUtf8TextFile } from "../src/shared/text-codec.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("logging.ts mirrors WARN/ERROR to non-rotating incidents.log with dedup and archives on demand", () => {
  const dir = createTempDir("nomsod-r8-log-");
  const prevLogDir = process.env.NOMSOD_LOG_DIR;
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;

  try {
    process.env.NOMSOD_LOG_DIR = dir;
    const logFile = installFileLogging("test-role");

    console.log("normal info line");
    console.warn("duplicate warning");
    console.warn("duplicate warning"); // should be deduped in incidents.log
    console.error("fatal error line");

    const normalText = fs.readFileSync(logFile, "utf8");
    assert.match(normalText, /\[INFO\] normal info line/);
    assert.match(normalText, /\[WARN\] duplicate warning/);
    assert.match(normalText, /\[ERROR\] fatal error line/);

    const incidentsPath = path.join(dir, "incidents.log");
    assert.ok(fs.existsSync(incidentsPath), "incidents.log should be created on WARN/ERROR");
    const incidentsLines = fs.readFileSync(incidentsPath, "utf8").trim().split(/\r?\n/);
    assert.equal(incidentsLines.length, 2, "duplicate WARN within 60s should be deduped in incidents.log");
    assert.match(incidentsLines[0], /\[WARN\] \[test-role\] duplicate warning/);
    assert.match(incidentsLines[1], /\[ERROR\] \[test-role\] fatal error line/);

    // Simulate oversized normal log (> 5 MB) and write 64 times to trigger runtime rotation
    fs.writeFileSync(logFile, Buffer.alloc(5 * 1024 * 1024 + 1024, "a"));
    for (let i = 0; i < 65; i += 1) {
      console.log(`tick-${i}`);
    }
    assert.ok(fs.existsSync(`${logFile}.1`), "normal log should rotate to .1 at runtime");
    assert.ok(fs.existsSync(incidentsPath), "incidents.log must remain untouched by auto-rotation");

    // Manual archive after inspection/resolution
    const archived = archiveIncidentsLog(dir);
    assert.ok(archived && fs.existsSync(archived), "archiveIncidentsLog should move incidents.log to timestamped archive");
    assert.ok(!fs.existsSync(incidentsPath), "incidents.log should be cleared after archiving");
    assert.equal(archiveIncidentsLog(dir), null, "archiving when no incidents.log exists should return null");
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    if (prevLogDir === undefined) delete process.env.NOMSOD_LOG_DIR;
    else process.env.NOMSOD_LOG_DIR = prevLogDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shell-helper.ts sets windowsVerbatimArguments for cmd.exe with quoted arguments", async () => {
  const inv = await prepareShellInvocation({
    command: 'echo "hello world" && dir "C:\\Program Files"',
    requestedShell: "cmd",
    platform: "win32"
  });
  assert.equal(inv.windowsVerbatimArguments, true);
  assert.equal(inv.args[0], "/d");
  assert.equal(inv.args[1], "/s");
  assert.equal(inv.args[2], "/c");
  assert.equal(inv.args[3], '"chcp 65001>nul & echo "hello world" && dir "C:\\Program Files""');
});

test("text-codec.ts writeUtf8TextFile enforces maxExistingBytes cap", async () => {
  const dir = createTempDir("nomsod-r8-codec-");
  const target = path.join(dir, "big.txt");
  try {
    fs.writeFileSync(target, "x".repeat(2048), "utf8");
    await assert.rejects(
      () => writeUtf8TextFile(target, "small", { maxExistingBytes: 1024 }),
      /exceeds|too large|limit|bytes/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function httpPost(
  port: number,
  headers: Record<string, string>,
  body: string
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/execute",
        method: "POST",
        headers: {
          ...headers,
          "content-length": String(Buffer.byteLength(body))
        }
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: any = text;
          try { parsed = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, body: parsed });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("worker-main enforces Origin, Content-Type, and Bearer auth token on POST /execute", async () => {
  const workerEntry = path.resolve("dist", "agent", "worker-main.js");
  if (!fs.existsSync(workerEntry)) return;

  const port = 34000 + Math.floor(Math.random() * 10000);
  const token = "round8-test-worker-secret-token";
  const child = spawn(process.execPath, [workerEntry], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NOMSOD_AGENT_WORKER_PORT: String(port),
      NOMSOD_AGENT_WORKER_TOKEN: token
    },
    stdio: "ignore",
    windowsHide: true
  });

  try {
    // Wait for /health
    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const ok = await new Promise<boolean>(resolve => {
          const req = http.get(`http://127.0.0.1:${port}/health`, res => {
            res.resume();
            resolve(res.statusCode === 200);
          });
          req.on("error", () => resolve(false));
        });
        if (ok) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, "worker-main should become healthy");

    const payload = JSON.stringify({ method: "system.info", params: {} });

    // 1. Origin header -> 403
    const originRes = await httpPost(
      port,
      { origin: "https://evil.example", "content-type": "application/json", authorization: `Bearer ${token}` },
      payload
    );
    assert.equal(originRes.status, 403);

    // 2. Non-JSON Content-Type -> 415
    const ctRes = await httpPost(
      port,
      { "content-type": "text/plain", authorization: `Bearer ${token}` },
      payload
    );
    assert.equal(ctRes.status, 415);

    // 3. Missing Authorization -> 401
    const noAuthRes = await httpPost(
      port,
      { "content-type": "application/json" },
      payload
    );
    assert.equal(noAuthRes.status, 401);

    // 4. Wrong Authorization -> 401
    const badAuthRes = await httpPost(
      port,
      { "content-type": "application/json", authorization: "Bearer wrong-token" },
      payload
    );
    assert.equal(badAuthRes.status, 401);

    // 5. Valid Authorization -> 200
    const okRes = await httpPost(
      port,
      { "content-type": "application/json", authorization: `Bearer ${token}` },
      payload
    );
    assert.equal(okRes.status, 200);
    assert.ok(okRes.body && "result" in okRes.body, "valid Bearer execute should return { result }");
  } finally {
    child.kill();
  }
});

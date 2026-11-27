import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TUNNEL_FAILURE_THRESHOLD,
  decideTunnelAction,
  initialTunnelWatchdogState,
  type TunnelWatchdogInputs,
  type TunnelWatchdogState
} from "../src/supervisor/tunnel-watchdog.js";
import { isLocalTunnelReady } from "../src/supervisor/cluster-consistency.js";

const healthy: Omit<TunnelWatchdogInputs, "now"> = {
  processRunning: true, ready: true, originHealthy: true, drainRecommended: false
};

function run(state: TunnelWatchdogState, inputs: Partial<TunnelWatchdogInputs> & { now: number }) {
  return decideTunnelAction(state, { ...healthy, ...inputs });
}

describe("decideTunnelAction", () => {
  it("does nothing while the connector is ready", () => {
    expect(run(initialTunnelWatchdogState(), { now: 1 }).action).toBe("none");
  });

  it("restarts only after consecutive not-ready checks, then backs off", () => {
    let state = initialTunnelWatchdogState();
    let now = 0;
    const actions: string[] = [];
    for (let i = 0; i < TUNNEL_FAILURE_THRESHOLD * 2; i++) {
      now += 60_000;
      const decision = run(state, { now, ready: false });
      state = decision.state;
      actions.push(decision.action);
    }
    expect(actions).toEqual(["none", "none", "restart", "none", "none", "restart"]);
    now += 60_000;
    for (let i = 0; i < TUNNEL_FAILURE_THRESHOLD; i++) {
      state = run(state, { now: (now += 10_000), ready: false }).state;
    }
    expect(state.backoffUntil).toBeGreaterThan(now);
  });

  it("resets the failure count on a ready check", () => {
    let state = run(initialTunnelWatchdogState(), { now: 60_000, ready: false }).state;
    state = run(state, { now: 120_000, ready: false }).state;
    state = run(state, { now: 180_000 }).state;
    expect(state.failures).toBe(0);
    expect(run(state, { now: 240_000, ready: false }).action).toBe("none");
  });

  it("starts a missing connector immediately", () => {
    expect(run(initialTunnelWatchdogState(), { now: 1, processRunning: false }).action).toBe("start");
  });

  it("drains while a ready peer covers more devices and resumes afterwards", () => {
    const drain = run(initialTunnelWatchdogState(), { now: 60_000, drainRecommended: true });
    expect(drain.action).toBe("drain");
    const held = run(drain.state, { now: 120_000, drainRecommended: true, processRunning: false });
    expect(held.action).toBe("none");
    const resume = run(held.state, { now: 180_000, processRunning: false });
    expect(resume.action).toBe("resume");
    expect(resume.state.drained).toBe(false);
  });

  it("never drains when the local origin is unhealthy", () => {
    expect(run(initialTunnelWatchdogState(), { now: 1, originHealthy: false, drainRecommended: true }).action).toBe("none");
  });

  it("grants a resume grace after missed checks instead of restarting", () => {
    let state = run(initialTunnelWatchdogState(), { now: 60_000, ready: false }).state;
    state = run(state, { now: 120_000, ready: false }).state;
    const afterSleep = run(state, { now: 120_000 + 30 * 60_000, ready: false });
    expect(afterSleep.action).toBe("none");
    expect(afterSleep.state.failures).toBe(0);
  });
});

// The Windows script must make the same decisions as the TypeScript rules.
const servers: http.Server[] = [];
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(temps.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function serveJson(get: () => unknown): Promise<string> {
  const server = http.createServer((_req, res) => {
    const body = get();
    if (body === undefined) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

describe.skipIf(process.platform !== "win32")("cloudflared-watchdog.ps1 (dry run)", () => {
  it("ignores single failures, restarts after three, drains and resumes", async () => {
    let health: any = { ok: true, cluster: { drainRecommended: false } };
    let ready: any = { readyConnections: 0 };
    const healthBase = await serveJson(() => health);
    const readyBase = await serveJson(() => ready);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-watchdog-"));
    temps.push(dir);
    const statePath = path.join(dir, "state.json");
    const script = path.resolve("scripts/windows/cloudflared-watchdog.ps1");

    // Async: the fake endpoints live in this process and must keep serving while PowerShell runs.
    const tick = async (assume: "running" | "missing" = "running") => (await promisify(execFile)("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      "-Root", dir, "-DryRun", "-StatePath", statePath,
      "-OriginHealthUrl", healthBase + "/health", "-ReadyUrl", readyBase + "/ready", "-AssumeProcess", assume
    ], { encoding: "utf8", windowsHide: true })).stdout.trim();

    expect(await tick()).toMatch(/^ACTION=none REASON=connector not ready \(1\/3\)/);
    expect(await tick()).toMatch(/^ACTION=none /);
    expect(await tick()).toMatch(/^ACTION=restart /);

    ready = { readyConnections: 4 };
    expect(await tick()).toBe("ACTION=none REASON=ready");

    health = { ok: true, cluster: { drainRecommended: true } };
    expect(await tick()).toMatch(/^ACTION=drain /);
    expect(await tick("missing")).toBe("ACTION=none REASON=drained");

    health = { ok: true, cluster: { drainRecommended: false } };
    expect(await tick("missing")).toMatch(/^ACTION=resume /);
    expect(await tick("missing")).toMatch(/^ACTION=start /);

    health = undefined;
    ready = { readyConnections: 4 };
    expect(await tick()).toBe("ACTION=none REASON=ready");
  }, 60_000);

  it("uses dedicated default metrics port 34106 and honors NOMSOD_CLOUDFLARED_METRICS_PORT override", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-watchdog-port-"));
    temps.push(dir);
    const script = path.resolve("scripts/windows/cloudflared-watchdog.ps1");

    const originHealthBase = await serveJson(() => ({ ok: true, cluster: { drainRecommended: false } }));
    const customPort = await serveJson(() => ({ readyConnections: 4 }));

    // Find an unused ephemeral port to verify .env override points away from any live 34106/20241 listener.
    const unusedServer = net.createServer();
    unusedServer.listen(0, "127.0.0.1");
    await once(unusedServer, "listening");
    const closedPort = (unusedServer.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => unusedServer.close(() => resolve()));

    const runWithEnv = async (envText: string, stateName: string) => {
      await fs.writeFile(path.join(dir, ".env"), envText, "utf8");
      return (await promisify(execFile)("powershell.exe", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
        "-Root", dir, "-DryRun", "-StatePath", path.join(dir, stateName),
        "-OriginHealthUrl", `${originHealthBase}/health`, "-AssumeProcess", "running"
      ], { encoding: "utf8", windowsHide: true })).stdout.trim();
    };

    const defaultIsReady = await isLocalTunnelReady(34106, 500);
    const defaultOutput = await runWithEnv("", "default.json");
    if (defaultIsReady) {
      expect(defaultOutput).toBe("ACTION=none REASON=ready");
    } else {
      // Unset override must NOT probe 20241 even if another cloudflared binds 20241.
      expect(defaultOutput).toMatch(/^ACTION=none REASON=connector not ready \(1\/3\)/);
    }

    expect(await runWithEnv(`NOMSOD_CLOUDFLARED_METRICS_PORT=${closedPort}\n`, "closed.json"))
      .toMatch(/^ACTION=none REASON=connector not ready \(1\/3\)/);

    const customNum = new URL(customPort).port;
    expect(await runWithEnv(`NOMSOD_CLOUDFLARED_METRICS_PORT=${customNum}\n`, "override.json"))
      .toBe("ACTION=none REASON=ready");
  }, 60_000);
});

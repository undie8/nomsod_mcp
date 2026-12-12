import { execFile, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { decideTunnelAction, initialTunnelWatchdogState } from "./tunnel-watchdog.js";

export function launchDetached(root: string, command: string, args: string[]): void {
  try {
    const child = spawn(command, args, {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: process.env
    });
    child.on("error", (error) => {
      console.warn(`[supervisor] detached process error: ${command}: ${String(error)}`);
    });
    child.unref();
  } catch (error) {
    console.warn(`[supervisor] detached launch failed: ${command}: ${String(error)}`);
  }
}

export function isHttpHealthy(url: string, timeoutMs = 5_000): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = http.get(url, res => {
      res.resume();
      finish(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 400));
    });

    req.on("error", () => finish(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });
  });
}

export interface MacHousekeepingDeps {
  root: string;
  agentHealthPort: number;
  intervalMs: number;
  refreshTunnelReady: () => Promise<void>;
  getLocalTunnelReady: () => boolean;
  getDrainRecommended: () => boolean;
}

export interface MacHousekeepingHandle {
  stop: () => void;
}

export function startMacHousekeeping(deps: MacHousekeepingDeps): MacHousekeepingHandle {
  if (process.platform !== "darwin") return { stop: () => {} };

  const {
    root,
    agentHealthPort,
    intervalMs,
    refreshTunnelReady,
    getLocalTunnelReady,
    getDrainRecommended
  } = deps;

  const updaterRunner = path.resolve(root, "scripts", "macos", "Nomsod MCP Updater");
  const domain = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "";

  const runUpdater = () => {
    if (!existsSync(updaterRunner)) return;
    launchDetached(root, "/bin/sh", [updaterRunner, root]);
  };

  let agentCheckInFlight = false;
  const checkAgent = async () => {
    if (agentCheckInFlight) return;
    agentCheckInFlight = true;
    try {
      const healthy = await isHttpHealthy(`http://127.0.0.1:${agentHealthPort}/health`);
      if (healthy || !domain) return;
      console.warn("[supervisor] agent health check failed; requesting launchd restart");
      launchDetached(root, "/bin/launchctl", ["kickstart", "-k", `${domain}/com.nomsod.mcp.agent`]);
    } finally {
      agentCheckInFlight = false;
    }
  };

  const tunnelLabel = "com.nomsod.mcp.cloudflared";
  const tunnelPlist = path.join(os.homedir(), "Library", "LaunchAgents", `${tunnelLabel}.plist`);
  let tunnelState = initialTunnelWatchdogState();
  const launchctl = (args: string[]) => new Promise<string>(resolve => {
    execFile("/bin/launchctl", args, { timeout: 10_000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });

  let tunnelCheckInFlight = false;
  const checkTunnel = async () => {
    if (tunnelCheckInFlight) return;
    tunnelCheckInFlight = true;
    try {
      if (!domain || !process.env.NOMSOD_TUNNEL_ID || !existsSync(tunnelPlist)) return;
      const updateLockDir = path.join(root, "data", "update.lock");
      try {
        const lockStat = statSync(updateLockDir);
        if (Date.now() - lockStat.mtimeMs < 10 * 60_000) return;
      } catch {
        // No active update lock.
      }
      await refreshTunnelReady();
      const printed = await launchctl(["print", `${domain}/${tunnelLabel}`]);
      const decision = decideTunnelAction(tunnelState, {
        now: Date.now(),
        processRunning: /\bstate = running\b/.test(printed),
        ready: getLocalTunnelReady(),
        originHealthy: true,
        drainRecommended: getDrainRecommended()
      });
      tunnelState = decision.state;
      if (decision.action === "none") return;
      console.warn(`[supervisor] tunnel watchdog: ${decision.action} (${decision.reason})`);
      if (decision.action === "drain") {
        await launchctl(["bootout", `${domain}/${tunnelLabel}`]);
      } else if (decision.action === "restart") {
        await launchctl(["kickstart", "-k", `${domain}/${tunnelLabel}`]);
      } else {
        await launchctl(["bootstrap", domain, tunnelPlist]);
        await launchctl(["kickstart", `${domain}/${tunnelLabel}`]);
      }
    } finally {
      tunnelCheckInFlight = false;
    }
  };

  const cleanupLegacyJobs = () => {
    if (!domain) return;
    for (const label of ["com.nomsod.mcp.updater", "com.nomsod.mcp.watchdog"]) {
      launchDetached(root, "/bin/launchctl", ["bootout", `${domain}/${label}`]);
    }
  };

  const initial = setTimeout(() => {
    runUpdater();
    void checkAgent();
  }, 15_000);
  const updaterTimer = setInterval(runUpdater, intervalMs);
  const watchdogTimer = setInterval(() => {
    void checkAgent();
    void checkTunnel();
  }, intervalMs);
  const cleanupTimer = setTimeout(cleanupLegacyJobs, 30_000);

  for (const timer of [initial, updaterTimer, watchdogTimer, cleanupTimer]) timer.unref();
  return {
    stop: () => {
      clearTimeout(initial);
      clearInterval(updaterTimer);
      clearInterval(watchdogTimer);
      clearTimeout(cleanupTimer);
    }
  };
}

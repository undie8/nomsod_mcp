import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const helper = path.resolve("scripts/windows/task-access.ps1");
const driftHelper = path.resolve("scripts/windows/install-drift.ps1");
const read = (relative: string) => readFileSync(path.resolve(relative), "utf8");

// SDDL observed on UNDIE 2026-11-27 for every Nomsod scheduled task.
const USER = "S-1-5-21-709369355-228830099-1513971077-1001";
const OBSERVED = `O:BAG:${USER}D:(A;ID;0x1f019f;;;BA)(A;ID;0x1f019f;;;SY)(A;ID;FA;;;BA)(A;;FR;;;${USER})`;

async function writable(sddl: string, sids: string[]): Promise<string> {
  const quoted = sids.map(sid => `'${sid}'`).join(",");
  const sidArg = sids.length ? `@(${quoted})` : "@()";
  const command = `. '${helper}'; Test-TaskSddlWritable -Sddl '${sddl}' -Sids ${sidArg}`;
  const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
    windowsHide: true
  });
  return stdout.trim();
}

describe.skipIf(process.platform !== "win32")("task-access.ps1 Test-TaskSddlWritable", () => {
  it("rejects the observed admin-owned task for a non-elevated user token", async () => {
    expect(await writable(OBSERVED, [USER, "S-1-1-0", "S-1-5-11"])).toBe("False");
  });

  it("accepts the same task for an elevated token that carries Administrators", async () => {
    expect(await writable(OBSERVED, [USER, "S-1-5-32-544"])).toBe("True");
  });

  it("accepts a user-owned task with full access", async () => {
    expect(await writable(`O:${USER}D:(A;;FA;;;${USER})`, [USER])).toBe("True");
  });

  it("lets a deny ACE win over an allow ACE", async () => {
    expect(await writable(`O:BAD:(D;;FA;;;${USER})(A;;FA;;;${USER})`, [USER])).toBe("False");
  });

  it("returns False for an empty SID list and for malformed SDDL", async () => {
    expect(await writable(OBSERVED, [])).toBe("False");
    expect(await writable("not-an-sddl", [USER])).toBe("False");
  });

  it("returns a flat empty list when no listed task exists (the updater wraps the result in @())", async () => {
    const command = `. '${helper}'; $r = @(Get-NomsodTaskWriteBlockers -TaskNames @('NomsodMCP-Test-Missing-1','NomsodMCP-Test-Missing-2')); "$($r.Count)|$($r -join ',')"`;
    const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true
    });
    expect(stdout.trim()).toBe("0|");
  });

  it("upgrades an admin-owned task SDDL to grant the installing user full write access", async () => {
    const command = `. '${helper}'; $s = Add-UserWriteAccessToTaskSddl -Sddl '${OBSERVED}' -UserSid '${USER}'; $ok = Test-TaskSddlWritable -Sddl $s -Sids @('${USER}','S-1-1-0','S-1-5-11'); "$ok|$s"`;
    const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true
    });
    const [ok, updatedSddl] = stdout.trim().split("|");
    expect(ok).toBe("True");
    expect(updatedSddl).toContain(`(A;;FA;;;${USER})`);
  });
}, 60_000);

describe("update.ps1 tray safety", () => {
  const update = read("scripts/windows/update.ps1");

  it("loads the task access helper", () => {
    expect(update).toMatch(/task-access\.ps1/);
  });

  it("checks task write access before stopping the tray", () => {
    const preflight = update.indexOf("Get-NomsodTaskWriteBlockers");
    const stopTray = update.indexOf("schtasks.exe /End /TN $controlTask");
    expect(preflight).toBeGreaterThan(0);
    expect(stopTray).toBeGreaterThan(0);
    expect(preflight).toBeLessThan(stopTray);
  });

  it("logs a blocked update once instead of retrying every minute", () => {
    expect(update).toMatch(/BLOCKED/);
    expect(update).toMatch(/update-blocked/);
  });

  it("restarts the tray when an update fails", () => {
    // Outer catch starts at column 0; inner "} catch {}" lines are indented.
    const start = update.search(/\r?\n\} catch \{\r?\n/);
    const end = update.search(/\r?\n\} finally \{\r?\n/);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(update.slice(start, end)).toMatch(/schtasks\.exe \/Run \/TN "NomsodMCP-Control"/);
  });

  it("grants the installing user write access after creating scheduled tasks", () => {
    expect(read("scripts/windows/install.ps1")).toMatch(/Grant-NomsodTaskUserAccess/);
    expect(read("scripts/windows/install-cloudflared-background.ps1")).toMatch(/Grant-NomsodTaskUserAccess/);
  });

  it("checks for drifted role binaries, tasks, and snapshots when VERSION matches latest", () => {
    expect(update).toMatch(/install-drift\.ps1/);
    expect(update).toMatch(/\$latestVersion -eq \$currentVersion/);
    expect(update).toMatch(/Get-NomsodInstallDriftReasons/);
    expect(update).toMatch(/update-repair-last\.txt/);
    expect(update).toMatch(/repairing drifted installation/);
  });
});

describe("tray/menubar version refresh and local deploy guardrails", () => {
  it("refreshes Windows tray header version on status tick and menu open, and escapes ampersands", () => {
    const cs = read("scripts/windows/NomsodMcpControl.cs");
    expect(cs).toMatch(/menu\.Opening \+= delegate \{ RefreshStatus\(\); \};/);
    expect(cs).toMatch(/headerItem\.Text = "Nomsod MCP v" \+ GetVersion\(\);/);
    expect(cs).toContain('"Active Jobs && Live Monitor..."');
    expect(cs).toContain('"Setup info && keys (Protected)..."');
  });

  it("refreshes macOS menu bar header version on status tick", () => {
    const swift = read("scripts/macos/NomsodMcpMenuBar.swift");
    expect(swift).toContain('headerMenuItem.title = "Nomsod MCP v\\(appVersion())"');
  });

  it("exposes Check for Updates in both Windows tray and macOS menu bar", () => {
    const cs = read("scripts/windows/NomsodMcpControl.cs");
    expect(cs).toContain('"Check for Updates..."');
    expect(cs).toContain('"/releases/latest/windows.json"');
    expect(cs).toContain("CompareSemver(");
    expect(cs).toContain("StartBackgroundUpdate(");
    expect(cs).toContain('"update.ps1"');

    const swift = read("scripts/macos/NomsodMcpMenuBar.swift");
    expect(swift).toContain('"Check for Updates…"');
    expect(swift).toContain('"/releases/latest/macos.json"');
    expect(swift).toContain("compareSemver(");
    expect(swift).toContain("startBackgroundUpdate(");
    expect(swift).toContain('"/scripts/macos/update.sh"');
  });

  it("runs install.ps1 by default in scripts/deploy-local.ps1 to avoid partial-copy drift", () => {
    const deploy = read("scripts/deploy-local.ps1");
    expect(deploy).toMatch(/scripts\\windows\\install\.ps1/);
    expect(deploy).toMatch(/\[switch\]\$FilesOnly/);
    expect(deploy).toMatch(/\[switch\]\$RestartServices/);
  });
});

describe.skipIf(process.platform !== "win32")("install-drift.ps1 Get-NomsodInstallDriftReasons", () => {
  async function checkDrift(root: string, version: string, role: string, tasks: Record<string, string>): Promise<string[]> {
    const entries = Object.entries(tasks)
      .map(([k, v]) => `'${k}'='${v.replaceAll("'", "''")}'`)
      .join(";");
    const command = `. '${driftHelper}'; $r = @(Get-NomsodInstallDriftReasons -Root '${root.replaceAll("'", "''")}' -TargetVersion '${version}' -Role '${role}' -TaskExecutables @{${entries}}); $r -join '|'`;
    const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true
    });
    const trimmed = stdout.trim();
    return trimmed ? trimmed.split("|") : [];
  }

  function createCleanInstall(ver: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-drift-"));
    const roleDir = path.join(dir, ".runtime", "roles", ver);
    const bgDir = path.join(dir, "build", "windows", "background", ver);
    mkdirSync(roleDir, { recursive: true });
    mkdirSync(bgDir, { recursive: true });
    for (const exe of [
      "Nomsod MCP Supervisor.exe",
      "Nomsod MCP Gateway.exe",
      "Nomsod MCP Agent.exe",
      "Nomsod MCP Worker.exe"
    ]) {
      writeFileSync(path.join(roleDir, exe), "");
    }
    writeFileSync(path.join(bgDir, "Nomsod MCP Background.exe"), "");
    mkdirSync(path.join(dir, "data", "releases", "rel-1"), { recursive: true });
    mkdirSync(path.join(dir, "data", "agent-releases", "arel-1"), { recursive: true });
    writeFileSync(path.join(dir, "data", "releases", "rel-1", "VERSION"), `${ver}\n`);
    writeFileSync(path.join(dir, "data", "agent-releases", "arel-1", "VERSION"), `${ver}\n`);
    writeFileSync(path.join(dir, "data", "runtime-state.json"), JSON.stringify({ lastGoodReleaseId: "rel-1" }));
    writeFileSync(path.join(dir, "data", "agent-runtime-state.json"), JSON.stringify({ lastGoodReleaseId: "arel-1" }));
    return dir;
  }

  it("returns empty list when roles, background helper, tasks, and snapshots match target version", async () => {
    const dir = createCleanInstall("0.4.48");
    try {
      const reasons = await checkDrift(dir, "0.4.48", "Both", {
        "NomsodMCP-Supervisor": path.join(dir, ".runtime", "roles", "0.4.48", "Nomsod MCP Supervisor.exe"),
        "NomsodMCP-Agent": path.join(dir, ".runtime", "roles", "0.4.48", "Nomsod MCP Agent.exe"),
        "NomsodMCP-Updater": path.join(dir, "build", "windows", "background", "0.4.48", "Nomsod MCP Background.exe"),
        "NomsodMCP-Watchdog": path.join(dir, "build", "windows", "background", "0.4.48", "Nomsod MCP Background.exe")
      });
      expect(reasons).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects missing role/background binaries, stale task paths, and stale worker/gateway snapshots", async () => {
    const dir = createCleanInstall("0.4.45");
    try {
      writeFileSync(path.join(dir, "data", "agent-releases", "arel-1", "VERSION"), "0.4.46\n");
      const reasons = await checkDrift(dir, "0.4.48", "Both", {
        "NomsodMCP-Supervisor": path.join(dir, ".runtime", "roles", "0.4.45", "Nomsod MCP Supervisor.exe"),
        "NomsodMCP-Agent": path.join(dir, ".runtime", "roles", "0.4.45", "Nomsod MCP Agent.exe"),
        "NomsodMCP-Updater": path.join(dir, "build", "windows", "background", "0.4.45", "Nomsod MCP Background.exe"),
        "NomsodMCP-Watchdog": path.join(dir, "build", "windows", "background", "0.4.45", "Nomsod MCP Background.exe")
      });
      expect(reasons).toContain("missing-role-exe:Nomsod MCP Supervisor.exe");
      expect(reasons).toContain("missing-role-exe:Nomsod MCP Agent.exe");
      expect(reasons).toContain("missing-background-exe");
      expect(reasons).toContain("task-drift:NomsodMCP-Supervisor");
      expect(reasons).toContain("task-drift:NomsodMCP-Agent");
      expect(reasons).toContain("task-drift:NomsodMCP-Updater");
      expect(reasons).toContain("task-drift:NomsodMCP-Watchdog");
      expect(reasons).toContain("gateway-release-drift:0.4.45");
      expect(reasons).toContain("agent-release-drift:0.4.46");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not report snapshot drift while state files are absent during fresh restart", async () => {
    const dir = createCleanInstall("0.4.48");
    try {
      rmSync(path.join(dir, "data", "runtime-state.json"));
      rmSync(path.join(dir, "data", "agent-runtime-state.json"));
      const reasons = await checkDrift(dir, "0.4.48", "Agent", {
        "NomsodMCP-Agent": path.join(dir, ".runtime", "roles", "0.4.48", "Nomsod MCP Agent.exe"),
        "NomsodMCP-Updater": path.join(dir, "build", "windows", "background", "0.4.48", "Nomsod MCP Background.exe"),
        "NomsodMCP-Watchdog": path.join(dir, "build", "windows", "background", "0.4.48", "Nomsod MCP Background.exe")
      });
      expect(reasons).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags SYSTEM and Highest-run-level tasks as requiring elevation and avoids SACL 0xF reads", async () => {
    const taskAccessPath = path.resolve(process.cwd(), "scripts", "windows", "task-access.ps1");
    const source = readFileSync(taskAccessPath, "utf8");
    expect(source).toContain("GetSecurityDescriptor(0x7)");
    expect(source).not.toContain("GetSecurityDescriptor(0xF)");

    const script = `
. '${taskAccessPath.replace(/'/g, "''")}'
@{
  systemUser = (Test-TaskPrincipalRequiresElevation -UserId 'SYSTEM' -RunLevel 0)
  systemSid = (Test-TaskPrincipalRequiresElevation -UserId 'S-1-5-18' -RunLevel 0)
  highestRun = (Test-TaskPrincipalRequiresElevation -UserId 'gunnc' -RunLevel 1)
  normalUser = (Test-TaskPrincipalRequiresElevation -UserId 'gunnc' -RunLevel 0)
} | ConvertTo-Json -Compress
`;
    const { stdout } = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script
    ]);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.systemUser).toBe(true);
    expect(parsed.systemSid).toBe(true);
    expect(parsed.highestRun).toBe(true);
    expect(parsed.normalUser).toBe(false);
  });
});

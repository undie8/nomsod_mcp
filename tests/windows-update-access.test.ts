import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const helper = path.resolve("scripts/windows/task-access.ps1");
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
});

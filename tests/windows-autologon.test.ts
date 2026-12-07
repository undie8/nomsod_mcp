import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { dispatchViaBootAgentBridge, executeWindowsAutoLogon } from "../src/agent/windows-autologon.js";

const runExec = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("windows_autologon helper & bridge", () => {
  it("rejects non-Windows platforms cleanly", async () => {
    await expect(
      executeWindowsAutoLogon({ action: "status" }, { platform: "darwin" })
    ).rejects.toThrow(/only on Windows/i);
  });

  it("rejects invalid action names", async () => {
    await expect(
      executeWindowsAutoLogon({ action: "set" }, { platform: "win32" })
    ).rejects.toThrow(/Invalid action/i);
  });

  it("exchanges nonce-matched request/response with BootAgent bridge and cleans up files", async () => {
    const dir = makeTempDir("nomsod-autologon-bridge-");
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const reqPath = path.join(dataDir, "autologon-request.json");
    const resPath = path.join(dataDir, "autologon-response.json");

    const responder = setInterval(() => {
      if (!existsSync(reqPath)) return;
      const req = JSON.parse(readFileSync(reqPath, "utf8")) as { nonce: string; action: string; lockAfterLogon: boolean };
      rmSync(reqPath, { force: true });
      writeFileSync(
        resPath,
        JSON.stringify({
          nonce: req.nonce,
          completedAt: new Date().toISOString(),
          result: { ok: true, action: req.action, armed: false, lockAfterLogon: req.lockAfterLogon }
        }),
        "utf8"
      );
      clearInterval(responder);
    }, 50);

    try {
      const res = await dispatchViaBootAgentBridge(dir, "disarm", 3, false, 3_000);
      expect(res.ok).toBe(true);
      expect(res.action).toBe("disarm");
      expect(existsSync(reqPath)).toBe(false);
      expect(existsSync(resPath)).toBe(false);
    } finally {
      clearInterval(responder);
    }
  });

  it("cleans up pending request file if BootAgent bridge times out", async () => {
    const dir = makeTempDir("nomsod-autologon-timeout-");
    const reqPath = path.join(dir, "data", "autologon-request.json");
    await expect(
      dispatchViaBootAgentBridge(dir, "disarm", 3, false, 400)
    ).rejects.toThrow(/NomsodMCP-BootAgent/i);
    expect(existsSync(reqPath)).toBe(false);
  });
});

describe("Windows boot-mode & LSA secret safety contracts", () => {
  const autologonSrc = readFileSync(path.resolve("scripts/windows/autologon.ps1"), "utf8");
  const bootRunnerSrc = readFileSync(path.resolve("scripts/windows/boot-runner.ps1"), "utf8");
  const setupBootSrc = readFileSync(path.resolve("scripts/windows/setup-boot-mode.ps1"), "utf8");
  const installSrc = readFileSync(path.resolve("scripts/windows/install.ps1"), "utf8");

  it("stores credentials strictly in Windows LSA Secrets and never writes plaintext DefaultPassword registry value", () => {
    expect(autologonSrc).toContain("LsaStorePrivateData");
    expect(autologonSrc).toContain("LsaRetrievePrivateData");
    expect(autologonSrc).toContain("L`$NomsodMcpAutoLogon");
    expect(autologonSrc).toContain('Remove-ItemProperty -Path $winlogonReg -Name "DefaultPassword"');
    expect(autologonSrc).not.toMatch(/Set-ItemProperty\s+-Path\s+\$winlogonReg\s+-Name\s+"DefaultPassword"/);
    expect(autologonSrc).toContain('Set-ItemProperty -Path $winlogonReg -Name "AutoLogonCount" -Value 1 -Type DWord');
    expect(autologonSrc).toContain("SyncForegroundPolicy");
    expect(autologonSrc).toContain("Installed (SYSTEM)");
    expect(autologonSrc).toContain("armedBootId");
    expect(setupBootSrc).toContain('if ($Domain) { $setArgs += @("-Domain", $Domain) }');
    expect(setupBootSrc).toContain("NOMSOD_IDENTITY_PATH");
    expect(bootRunnerSrc).toContain('envMapForAgent["NOMSOD_IDENTITY_PATH"]');
    expect(bootRunnerSrc).toContain("armedBootId");
  });

  it("resolves VERSION dynamically and auto-disarms on interactive logon or 180s failsafe in boot-runner.ps1", () => {
    expect(bootRunnerSrc).toContain("Resolve-RoleExecutable");
    expect(bootRunnerSrc).toContain("Check-AutoDisarm");
    expect(bootRunnerSrc).toContain("-gt 180");
    expect(bootRunnerSrc).toContain("NOMSOD_PRELOGIN_MODE");
    expect(bootRunnerSrc).toContain("KeepLockFlag");
  });

  it("does not downgrade an existing SYSTEM BootTrigger NomsodMCP-Supervisor task during non-elevated installs", () => {
    expect(installSrc).toMatch(/S-1-5-18|NT AUTHORITY\\SYSTEM/);
    expect(installSrc).toContain("preserving existing SYSTEM BootTrigger task NomsodMCP-Supervisor");
  });
});

describe.skipIf(process.platform !== "win32")("autologon.ps1 live read-only checks on Windows", () => {
  it("parses all boot-mode PowerShell scripts with zero syntax errors", async () => {
    const scripts = [
      "scripts/windows/autologon.ps1",
      "scripts/windows/boot-runner.ps1",
      "scripts/windows/setup-boot-mode.ps1",
      "scripts/windows/install.ps1"
    ].map(p => path.resolve(p));
    const cmd = scripts
      .map(s => `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${s.replaceAll("'", "''")}',[ref]$t,[ref]$e);if($e.Count -gt 0){throw $e[0].Message}`)
      .join(";");
    await runExec("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd], {
      encoding: "utf8",
      windowsHide: true
    });
  }, 30_000);

  it("runs -Action status -Json cleanly without exposing passwords and compiles NomsodLsaSecret C# P/Invoke", async () => {
    const scriptPath = path.resolve("scripts/windows/autologon.ps1");
    const rootDir = makeTempDir("nomsod-status-check-");
    const { stdout } = await runExec(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Action", "status", "-Root", rootDir, "-Json"],
      { encoding: "utf8", windowsHide: true }
    );
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect(parsed.platform).toBe("win32");
    expect(parsed.configured).toBe(false);
    expect(parsed.bootTasks).toBeTruthy();
    expect(stdout).not.toMatch(/defaultPassword["']?\s*:\s*["'][^"']+["']/i);

    // Compile-check the embedded C# P/Invoke block without calling LSA policy APIs.
    const src = readFileSync(scriptPath, "utf8");
    const m = src.match(/\$lsaTypeSource = @"\r?\n([\s\S]*?)\r?\n"@/);
    expect(m).not.toBeNull();
    const csFile = path.join(rootDir, "NomsodLsaSecret.cs");
    writeFileSync(csFile, m![1], "utf8");
    await runExec(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `Add-Type -Path '${csFile.replaceAll("'", "''")}'; [NomsodLsaSecret].FullName`],
      { encoding: "utf8", windowsHide: true }
    );
  }, 30_000);
});

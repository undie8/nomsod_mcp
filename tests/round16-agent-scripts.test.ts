import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, promises as fs, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn((...args: Parameters<typeof actual.spawn>) => actual.spawn(...args))
  };
});

import { executeAction } from "../src/agent/actions.js";
import {
  assertSafeSystemWritePath,
  assertSafeTextWriteTarget
} from "../src/agent/file-safety-and-lint.js";
import { JobManager } from "../src/agent/job-manager.js";
import {
  computeAutoLogonBridgeHmac,
  dispatchViaBootAgentBridge,
  loadOrCreateBootBridgeKey
} from "../src/agent/windows-autologon.js";
import {
  computeSecureDesktopBridgeHmac,
  dispatchSecureDesktopBridge
} from "../src/agent/windows-secure-desktop.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 16 Slice C — Agent, Boot Bridge, & Script Hardening", () => {
  it("1. blocks Windows UNC loopback bypasses (admin$, drive$, extended UNC, traversal) in assertSafeSystemWritePath", () => {
    const hostname = os.hostname();
    const blocked = [
      "\\\\localhost\\c$\\Windows\\System32\\drivers\\etc\\hosts",
      "\\\\localhost.\\c$\\Windows\\System32\\drivers\\etc\\hosts",
      "\\\\?\\UNC\\localhost.\\c$\\Windows\\System32\\drivers\\etc\\hosts",
      "//localhost/c$/Windows/System32/config/SAM",
      "\\\\127.0.0.1\\c$\\Windows\\System32\\drivers\\etc\\hosts",
      "\\\\127.0.0.2\\c$\\Windows\\SysWOW64\\config\\SYSTEM",
      "\\\\::1\\c$\\Windows\\System32\\drivers\\etc\\hosts",
      "\\\\?\\UNC\\.\\c$\\Windows\\System32\\config\\SAM",
      `\\\\${hostname}\\c$\\Windows\\System32\\drivers\\etc\\hosts`,
      "\\\\?\\UNC\\localhost\\c$\\Windows\\System32\\drivers\\etc\\hosts",
      "//?/UNC/127.0.0.1/c$/Windows/SysWOW64/drivers/etc/hosts",
      "\\\\localhost\\c$\\Users\\..\\Windows\\System32\\drivers\\etc\\hosts",
      "\\\\localhost\\admin$\\System32\\drivers\\etc\\hosts",
      "\\\\127.0.0.1\\admin$\\win.ini",
      "\\\\?\\UNC\\localhost\\admin$\\System32\\config\\SAM"
    ];

    for (const candidate of blocked) {
      expect(() => assertSafeSystemWritePath(candidate), candidate).toThrow(/sensitive/i);
      expect(() => assertSafeTextWriteTarget(candidate), candidate).toThrow(/sensitive/i);
    }

    // \\.\c$\... is blocked by the raw Windows device namespace guard
    expect(() => assertSafeSystemWritePath("\\\\.\\c$\\Windows\\System32\\config\\SAM")).toThrow(
      /raw Windows device|sensitive/i
    );

    // Non-sensitive local UNC paths remain allowed
    expect(() => assertSafeSystemWritePath("\\\\localhost\\c$\\Users\\example\\notes.txt")).not.toThrow();
    expect(() => assertSafeSystemWritePath("\\\\127.0.0.1\\c$\\Users\\example\\notes.txt")).not.toThrow();
  });

  it("2. guards fs.mkdir against sensitive system paths and hardens nomsod-uploads + POSIX append", async () => {
    await expect(
      executeAction("fs.mkdir", { path: "/etc/nomsod-test-blocked" })
    ).rejects.toThrow(/sensitive system/i);

    await expect(
      executeAction("fs.mkdir", { path: "C:\\Windows\\System32\\drivers\\etc\\nomsod-blocked" })
    ).rejects.toThrow(/sensitive system/i);

    await expect(
      executeAction("fs.mkdir", { path: "\\\\localhost\\c$\\Windows\\System32\\drivers\\etc\\blocked" })
    ).rejects.toThrow(/sensitive system/i);

    // Legitimate mkdir still succeeds
    const tmpDir = await makeTempDir("nomsod-r16-mkdir-");
    const nested = path.join(tmpDir, "a", "b");
    const mkRes = (await executeAction("fs.mkdir", { path: nested })) as { ok: boolean; created: boolean };
    expect(mkRes.ok).toBe(true);
    expect(mkRes.created).toBe(true);

    // Temp upload uses CSPRNG 16-hex suffix and not Math.random().toString(36)
    const upRes = (await executeAction("fs.write_binary", {
      temp: true,
      filename: "sample.bin",
      contentBase64: Buffer.from("hello-r16").toString("base64")
    })) as { ok: boolean; path: string };
    try {
      expect(upRes.ok).toBe(true);
      expect(path.basename(upRes.path)).toMatch(/^\d+-[0-9a-f]{16}-sample\.bin$/);
    } finally {
      await fs.unlink(upRes.path).catch(() => undefined);
      await fs.unlink(`${upRes.path}.meta.json`).catch(() => undefined);
    }

    const actionsSrc =
      (await fs.readFile(path.resolve("src/agent/actions.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve("src/agent/actions-binary.ts"), "utf8"));
    expect(actionsSrc).toContain("mode: 0o700");
    expect(actionsSrc).toContain('randomBytes(8).toString("hex")');
    expect(actionsSrc).not.toContain("Math.random().toString(36)");
    expect(actionsSrc).toContain("O_NOFOLLOW");
  });

  it("3. cleans up temp shell script when spawn() throws synchronously in JobManager.start", async () => {
    const jm = new JobManager();
    const beforeTmp = new Set(await fs.readdir(os.tmpdir()));

    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error("Simulated synchronous spawn failure");
    });

    await expect(
      jm.start({
        command: "Write-Output 'cleanup-check-r16'",
        shell: process.platform === "win32" ? "powershell" : "sh"
      })
    ).rejects.toThrow(/Simulated synchronous spawn failure/);

    const afterTmp = await fs.readdir(os.tmpdir());
    const leakedPs1 = afterTmp.filter(f => !beforeTmp.has(f) && /^nomsod-.*\.ps1$/i.test(f));
    expect(leakedPs1).toEqual([]);
  });

  it("4. enforces X-Nomsod-Control-Key auth on /jobs and /jobs/cancel and redacts params.text in lastAction.detail", async () => {
    const mainSrc =
      (await fs.readFile(path.resolve("src/agent/main.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve("src/agent/agent-guardian-helpers.ts"), "utf8")) +
      "\n" +
      (await fs.readFile(path.resolve("src/agent/agent-health-server.ts"), "utf8"));
    expect(mainSrc).toContain("crypto.timingSafeEqual");
    expect(mainSrc).toContain('req.headers["x-nomsod-control-key"]');
    expect(mainSrc).toContain("isAuthorizedControlRequest(req, root");
    expect(mainSrc).toContain('? "[redacted]"');
    // Public /health endpoint schema remains intact
    expect(mainSrc).toContain('service: "nomsod-agent-guardian"');
    expect(mainSrc).toContain("lastAction: jobManager.getLastAction()");

    const controlCs = await fs.readFile(path.resolve("scripts/windows/NomsodMcpControl.cs"), "utf8");
    expect(controlCs).toContain('"/jobs", 1500, getControlKey()');
    expect(controlCs).toContain('"/jobs/cancel", body, getControlKey(), 2000');
  });

  it("5. signs BootAgent autologon and secure-desktop bridge requests with HMAC-SHA256 and verifies in boot-runner.ps1", async () => {
    const root = await makeTempDir("nomsod-r16-bridge-");
    const dataDir = path.join(root, "data");
    mkdirSync(dataDir, { recursive: true });

    const key = await loadOrCreateBootBridgeKey(root);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(path.join(dataDir, "boot-bridge.key"))).toBe(true);

    // AutoLogon bridge signs request with verifiable HMAC
    const autoReqPath = path.join(dataDir, "autologon-request.json");
    const autoResPath = path.join(dataDir, "autologon-response.json");
    let capturedAutoReq: Record<string, unknown> | null = null;
    const autoResponder = setInterval(() => {
      if (!existsSync(autoReqPath)) return;
      const req = JSON.parse(readFileSync(autoReqPath, "utf8")) as Record<string, unknown>;
      capturedAutoReq = req;
      rmSync(autoReqPath, { force: true });
      writeFileSync(
        autoResPath,
        JSON.stringify({ nonce: req.nonce, completedAt: new Date().toISOString(), result: { ok: true } }),
        "utf8"
      );
      clearInterval(autoResponder);
    }, 30);

    try {
      const res = await dispatchViaBootAgentBridge(root, "disarm", 5, true, 3_000);
      expect(res.ok).toBe(true);
    } finally {
      clearInterval(autoResponder);
    }

    expect(capturedAutoReq).not.toBeNull();
    const expectedAutoHmac = computeAutoLogonBridgeHmac(key, {
      nonce: String(capturedAutoReq!.nonce),
      action: String(capturedAutoReq!.action),
      requestedAtMs: Number(capturedAutoReq!.requestedAtMs),
      expiresAtMs: Number(capturedAutoReq!.expiresAtMs),
      rebootDelaySeconds: Number(capturedAutoReq!.rebootDelaySeconds),
      lockAfterLogon: Boolean(capturedAutoReq!.lockAfterLogon)
    });
    expect(capturedAutoReq!.hmac).toBe(expectedAutoHmac);

    // Secure desktop bridge signs request with verifiable HMAC
    const sdReqPath = path.join(dataDir, "secure-desktop-request.json");
    const sdResPath = path.join(dataDir, "secure-desktop-response.json");
    let capturedSdReq: Record<string, unknown> | null = null;
    const sdResponder = setInterval(() => {
      if (!existsSync(sdReqPath)) return;
      const req = JSON.parse(readFileSync(sdReqPath, "utf8")) as Record<string, unknown>;
      capturedSdReq = req;
      rmSync(sdReqPath, { force: true });
      writeFileSync(
        sdResPath,
        JSON.stringify({ nonce: req.nonce, completedAt: new Date().toISOString(), result: { ok: true } }),
        "utf8"
      );
      clearInterval(sdResponder);
    }, 30);

    try {
      const res = await dispatchSecureDesktopBridge(root, "screenshot", ["primary", "png", "0", "82"], 3_000);
      expect(res.ok).toBe(true);
    } finally {
      clearInterval(sdResponder);
    }

    expect(capturedSdReq).not.toBeNull();
    const expectedSdHmac = computeSecureDesktopBridgeHmac(key, {
      nonce: String(capturedSdReq!.nonce),
      command: String(capturedSdReq!.command),
      args: capturedSdReq!.args as string[],
      requestedAtMs: Number(capturedSdReq!.requestedAtMs),
      expiresAtMs: Number(capturedSdReq!.expiresAtMs)
    });
    expect(capturedSdReq!.hmac).toBe(expectedSdHmac);

    // Verify PowerShell HMAC computation in boot-runner.ps1 matches Node.js output
    if (process.platform === "win32") {
      const argsB64 = (capturedSdReq!.args as string[])
        .map(a => Buffer.from(a, "utf8").toString("base64"))
        .join(",");
      const psScript = `
        $key = '${key}'
        $hmac = New-Object System.Security.Cryptography.HMACSHA256 (,[Text.Encoding]::UTF8.GetBytes($key))
        $c1 = "autologon-v1\`n${capturedAutoReq!.nonce}\`n${capturedAutoReq!.action}\`n${capturedAutoReq!.requestedAtMs}\`n${capturedAutoReq!.expiresAtMs}\`n${capturedAutoReq!.rebootDelaySeconds}\`n${capturedAutoReq!.lockAfterLogon ? "true" : "false"}"
        $h1 = ([BitConverter]::ToString($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($c1))) -replace '-', '').ToLowerInvariant()
        $c2 = "secure-desktop-v1\`n${capturedSdReq!.nonce}\`n${capturedSdReq!.command}\`n${capturedSdReq!.requestedAtMs}\`n${capturedSdReq!.expiresAtMs}\`n${argsB64}"
        $h2 = ([BitConverter]::ToString($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($c2))) -replace '-', '').ToLowerInvariant()
        Write-Output "$h1|$h2"
      `;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psScript],
        { encoding: "utf8", windowsHide: true }
      );
      expect(stdout.trim()).toBe(`${expectedAutoHmac}|${expectedSdHmac}`);
    }

    const bootRunnerSrc = await fs.readFile(path.resolve("scripts/windows/boot-runner.ps1"), "utf8");
    expect(bootRunnerSrc).toContain("function Test-BridgeHmac");
    expect(bootRunnerSrc).toContain("function Test-ValidCloudflaredExe");
    expect(bootRunnerSrc).toContain("Unauthorized auto-logon bridge request (invalid HMAC)");
    expect(bootRunnerSrc).toContain("Unauthorized secure desktop bridge request (invalid HMAC)");

    const setupBootSrc = await fs.readFile(path.resolve("scripts/windows/setup-boot-mode.ps1"), "utf8");
    expect(setupBootSrc).toContain("boot-bridge.key");
    expect(setupBootSrc).toContain("SetAccessRuleProtection($true, $false)");
    expect(setupBootSrc).toContain("LocalSystemSid");
    expect(setupBootSrc).toContain("BuiltinAdministratorsSid");
  }, 20_000);

  it("6. adds <UserName> to macOS --system-supervisor plist, aligns default ports to 3219/3232, and hardens NAS bootstrap", async () => {
    const macInstall = await fs.readFile(path.resolve("scripts/macos/install.sh"), "utf8");
    expect(macInstall).toContain("<key>UserName</key>");
    expect(macInstall).toContain("TARGET_USER");

    const swiftMenu = await fs.readFile(path.resolve("scripts/macos/NomsodMcpMenuBar.swift"), "utf8");
    expect(swiftMenu).toContain('NOMSOD_AGENT_GUARDIAN_HEALTH_PORT"] ?? "3232"');
    expect(swiftMenu).not.toContain("34122");

    const macStatus = await fs.readFile(path.resolve("scripts/macos/status.sh"), "utf8");
    expect(macStatus).toContain("NOMSOD_GATEWAY_PORT 3219");
    expect(macStatus).toContain("NOMSOD_AGENT_GUARDIAN_HEALTH_PORT 3232");

    const winStatus = await fs.readFile(path.resolve("scripts/windows/status.ps1"), "utf8");
    expect(winStatus).toContain('"NOMSOD_GATEWAY_PORT" "3219"');
    expect(winStatus).toContain('"NOMSOD_AGENT_GUARDIAN_HEALTH_PORT" "3232"');

    const pubWin = await fs.readFile(path.resolve("scripts/nas-bootstrap/PUBLIC-WINDOWS.ps1.template"), "utf8");
    expect(pubWin).not.toContain("$env:PUBLIC");
    expect(pubWin).toContain("LOCALAPPDATA");
    expect(pubWin).toContain("__BUNDLE_SHA256__");
    expect(pubWin).toContain("Get-FileHash -Algorithm SHA256");

    const pubMac = await fs.readFile(path.resolve("scripts/nas-bootstrap/PUBLIC-MACOS.sh.template"), "utf8");
    expect(pubMac).toContain("__BUNDLE_SHA256__");
    expect(pubMac).toContain("/usr/bin/shasum -a 256");

    const publishNas = await fs.readFile(path.resolve("scripts/nas-bootstrap/publish-to-nas.ps1"), "utf8");
    expect(publishNas).toContain("^[A-Za-z0-9_./-]+$");
    expect(publishNas).toContain('Replace("__BUNDLE_SHA256__", $bundleSha256)');
    expect(publishNas).toContain("provision-edge.sh' '$NasPath' '$NasSshHost'");
    expect(publishNas).not.toContain("provision-edge.sh' '$NasPath' '100.111.178.74'");
  });

  it("7. passes PowerShell AST syntax checks on all modified .ps1 scripts and bash -n on modified .sh scripts", async () => {
    if (process.platform === "win32") {
      const psScripts = [
        "scripts/windows/boot-runner.ps1",
        "scripts/windows/setup-boot-mode.ps1",
        "scripts/windows/status.ps1",
        "scripts/nas-bootstrap/publish-to-nas.ps1",
        "scripts/nas-bootstrap/PUBLIC-WINDOWS.ps1.template"
      ];
      for (const rel of psScripts) {
        const abs = path.resolve(rel).replace(/'/g, "''");
        const cmd = `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${abs}', [ref]$null, [ref]$errors) | Out-Null; if ($errors.Count -gt 0) { throw $errors[0].Message }; Write-Output 'OK'`;
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd],
          { encoding: "utf8", windowsHide: true }
        );
        expect(stdout.trim(), rel).toBe("OK");
      }
    }

    const shScripts = [
      "scripts/macos/install.sh",
      "scripts/macos/status.sh",
      "scripts/nas-bootstrap/PUBLIC-MACOS.sh.template"
    ];
    let bashBin: string | null = process.platform === "win32" ? null : "bash";
    if (process.platform === "win32") {
      const candidates = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files\\Git\\usr\\bin\\bash.exe"
      ];
      for (const c of candidates) {
        if (existsSync(c)) {
          bashBin = c;
          break;
        }
      }
    }
    if (bashBin) {
      for (const rel of shScripts) {
        await execFileAsync(bashBin, ["-n", path.resolve(rel)], {
          encoding: "utf8",
          windowsHide: true
        });
      }
    }
  }, 30_000);
});

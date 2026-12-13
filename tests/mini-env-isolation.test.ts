import { execFileSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgentDotEnv, stripNomsodEnvVars } from "../src/bootstrap/env.js";
import {
  renderMiniUnixInstallerSh,
  renderMiniWindowsInstallerPs1
} from "../src/mini/install-scripts.js";

const MINI_ORIGIN = "https://mini.nomsod.net";
const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findPosixShell(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\bin\\sh.exe",
          "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
          "C:\\Program Files (x86)\\Git\\bin\\sh.exe"
        ]
      : ["/bin/sh", "/usr/bin/sh"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findWindowsCsc(): string | null {
  if (process.platform !== "win32") return null;
  const windir = process.env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Mini env isolation and installer autostart", () => {
  it("stripNomsodEnvVars removes NOMSOD_* keys case-insensitively and preserves other keys", () => {
    const env: NodeJS.ProcessEnv = {
      NOMSOD_CONTROL_PORT: "34120",
      NOMSOD_LOG_DIR: "C:\\Main\\logs",
      nomsod_cluster_id: "main-cluster",
      PATH: "/usr/bin",
      OTHER_NOMSOD_FLAG: "keep"
    };

    const removed = stripNomsodEnvVars(env).sort();
    expect(removed).toEqual(["NOMSOD_CONTROL_PORT", "NOMSOD_LOG_DIR", "nomsod_cluster_id"]);
    expect(env).toEqual({ PATH: "/usr/bin", OTHER_NOMSOD_FLAG: "keep" });
  });

  it("loadAgentDotEnv isolates local Mini .env and ignores inherited NOMSOD_* and NOMSOD_ENV_FILE", async () => {
    const miniDir = await makeTempDir("nomsod-mini-env-");
    const mainDir = await makeTempDir("nomsod-main-env-");
    const mainEnvPath = path.join(mainDir, ".env");
    const miniEnvPath = path.join(miniDir, ".env");

    await fs.writeFile(
      mainEnvPath,
      "NOMSOD_GATEWAY_WS=wss://main.example/agent\nNOMSOD_LOG_DIR=/main/logs\n",
      "utf8"
    );
    await fs.writeFile(
      miniEnvPath,
      [
        "NOMSOD_MINI_MODE=1",
        "NOMSOD_GATEWAY_WS=wss://mini.nomsod.net/agent",
        "NOMSOD_DEVICE_NAME=MATH-MINI",
        "NOMSOD_SSH_MESH_ENABLED=0"
      ].join("\n") + "\n",
      "utf8"
    );

    const env: NodeJS.ProcessEnv = {
      NOMSOD_ENV_FILE: mainEnvPath,
      NOMSOD_CONTROL_PORT: "34120",
      NOMSOD_AGENT_WORKER_PORT_A: "34120",
      NOMSOD_LOG_DIR: "/main/logs",
      NOMSOD_GATEWAY_WS_LIST: "wss://main.example/agent",
      NOMSOD_CLUSTER_ID: "nomsod-main-v1",
      NOMSOD_DEVICE_NAME: "MAIN-HOST",
      nomsod_node_name: "MAIN-NODE",
      KEEP_CUSTOM: "yes"
    };

    const result = await loadAgentDotEnv({ cwd: miniDir, env });
    expect(result.file).toBe(miniEnvPath);
    expect(result.isolatedMiniEnv).toBe(true);
    expect(result.strippedKeys).toContain("NOMSOD_ENV_FILE");
    expect(result.strippedKeys).toContain("NOMSOD_CONTROL_PORT");
    expect(result.strippedKeys).toContain("NOMSOD_LOG_DIR");
    expect(result.strippedKeys).toContain("nomsod_node_name");

    expect(env).toEqual({
      KEEP_CUSTOM: "yes",
      NOMSOD_MINI_MODE: "1",
      NOMSOD_GATEWAY_WS: "wss://mini.nomsod.net/agent",
      NOMSOD_DEVICE_NAME: "MATH-MINI",
      NOMSOD_SSH_MESH_ENABLED: "0"
    });
  });

  it("loadAgentDotEnv preserves inherited NOMSOD_* precedence for non-Mini runtimes", async () => {
    const mainDir = await makeTempDir("nomsod-main-cwd-");
    const overrideDir = await makeTempDir("nomsod-main-override-");
    const overrideEnvPath = path.join(overrideDir, "custom.env");

    await fs.writeFile(
      overrideEnvPath,
      "NOMSOD_CONTROL_PORT=3210\nNOMSOD_LOG_DIR=/override/logs\n",
      "utf8"
    );

    const env: NodeJS.ProcessEnv = {
      NOMSOD_ENV_FILE: overrideEnvPath,
      NOMSOD_CONTROL_PORT: "34120",
      KEEP_CUSTOM: "yes"
    };

    const result = await loadAgentDotEnv({ cwd: mainDir, env });
    expect(result.file).toBe(overrideEnvPath);
    expect(result.isolatedMiniEnv).toBe(false);
    expect(result.strippedKeys).toEqual([]);
    expect(env).toEqual({
      NOMSOD_ENV_FILE: overrideEnvPath,
      NOMSOD_CONTROL_PORT: "34120",
      NOMSOD_LOG_DIR: "/override/logs",
      KEEP_CUSTOM: "yes"
    });
  });

  it("src/bootstrap/agent.ts calls loadAgentDotEnv before logging and agent startup", async () => {
    const src = await fs.readFile(path.join(REPO_ROOT, "src", "bootstrap", "agent.ts"), "utf8");
    const loadIdx = src.indexOf("loadAgentDotEnv(");
    const logIdx = src.indexOf("installFileLogging(");
    const mainIdx = src.indexOf('import("../agent/main.js")');
    expect(loadIdx).toBeGreaterThan(-1);
    expect(logIdx).toBeGreaterThan(loadIdx);
    expect(mainIdx).toBeGreaterThan(logIdx);
  });

  it("windows.ps1 uses HKCU Windows Run key, cleans legacy mistyped key, and scrubs NOMSOD_* in launchers", async () => {
    const ps1 = renderMiniWindowsInstallerPs1(MINI_ORIGIN);
    expect(ps1).toContain("$runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'");
    expect(ps1).toContain("$legacyRunKey = 'HKCU:\\Software\\Microsoft\\CurrentVersion\\Run'");
    expect(ps1).toContain("for /f \"delims==\" %%V in (''set NOMSOD_ 2^>nul'') do set \"%%V=\"");
    expect(ps1).toContain("$savedNomsodEnv = @{}");
    expect(ps1).toContain("NOMSOD_MINI_ENROLL_TOKEN");

    if (process.platform === "win32") {
      const dir = await makeTempDir("nomsod-win-ps1-");
      const ps1Path = path.join(dir, "windows.ps1");
      await fs.writeFile(ps1Path, ps1, "utf8");

      // Parse under Windows PowerShell 5.1 AST
      const astScript = [
        "$tokens = $null; $errors = $null",
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)`,
        "if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }"
      ].join("; ");
      execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", astScript], {
        stdio: "pipe"
      });

      // Execute rendered start-agent.cmd logic under cmd.exe with poisoned NOMSOD_* env
      const probeJs = path.join(dir, "agent-bundle.mjs");
      const cmdFile = path.join(dir, "start-agent.cmd");
      await fs.writeFile(
        probeJs,
        'console.log(JSON.stringify({ nomsod: Object.keys(process.env).filter(k => /^NOMSOD_/i.test(k)), keep: process.env.KEEP_ME || "" }));\n',
        "utf8"
      );
      const renderCmdSnippet = ps1.match(/\$agentBundlePath = [\s\S]*?\[System\.IO\.File\]::WriteAllText\(\$launcherPath[\s\S]*?\)/);
      expect(renderCmdSnippet).not.toBeNull();
      const emitCmdPs = [
        `$InstallDir = '${dir.replace(/'/g, "''")}'`,
        `$appDir = '${dir.replace(/'/g, "''")}'`,
        `$nodeExe = '${process.execPath.replace(/'/g, "''")}'`,
        renderCmdSnippet![0]
      ].join("\n");
      const emitPsPath = path.join(dir, "emit-cmd.ps1");
      await fs.writeFile(emitPsPath, emitCmdPs, "utf8");
      execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", emitPsPath], {
        stdio: "pipe"
      });

      const cmdOut = execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", cmdFile], {
        encoding: "utf8",
        env: {
          ...process.env,
          NOMSOD_CONTROL_PORT: "34120",
          NOMSOD_LOG_DIR: "C:\\Main\\logs",
          nomsod_cluster_id: "main-cluster",
          KEEP_ME: "preserved"
        }
      });
      expect(JSON.parse(cmdOut.trim())).toEqual({ nomsod: [], keep: "preserved" });

      // Execute PowerShell 5.1 self-start scrubbing block with poisoned NOMSOD_* env
      const startOutFile = path.join(dir, "start-out.json");
      const startProbeJs = path.join(dir, "start-probe.mjs");
      await fs.writeFile(
        startProbeJs,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(startOutFile)}, JSON.stringify({ nomsod: Object.keys(process.env).filter(k => /^NOMSOD_/i.test(k)), keep: process.env.KEEP_ME || "" }));\n`,
        "utf8"
      );
      const startTestPs = path.join(dir, "test-start.ps1");
      await fs.writeFile(
        startTestPs,
        [
          "$savedNomsodEnv = @{}",
          "foreach ($entry in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()) {",
          "  $envKey = [string]$entry.Key",
          "  if ($envKey -imatch '^NOMSOD_') {",
          "    if ($envKey -ine 'NOMSOD_MINI_ENROLL_TOKEN') { $savedNomsodEnv[$envKey] = [string]$entry.Value }",
          "    [Environment]::SetEnvironmentVariable($envKey, $null, 'Process')",
          "  }",
          "}",
          "try {",
          `  Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList '"${startProbeJs}"' -WorkingDirectory '${dir.replace(/'/g, "''")}' -WindowStyle Hidden -Wait`,
          "} finally {",
          "  foreach ($envKey in $savedNomsodEnv.Keys) {",
          "    [Environment]::SetEnvironmentVariable($envKey, $savedNomsodEnv[$envKey], 'Process')",
          "  }",
          "}",
          "Write-Output ([string]([Environment]::GetEnvironmentVariable('NOMSOD_MINI_ENROLL_TOKEN', 'Process') -eq $null))",
          "Write-Output ([string][Environment]::GetEnvironmentVariable('NOMSOD_CONTROL_PORT', 'Process'))"
        ].join("\n"),
        "utf8"
      );
      const parentOut = execFileSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", startTestPs],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            NOMSOD_CONTROL_PORT: "34120",
            NOMSOD_MINI_ENROLL_TOKEN: "secret-should-stay-cleared",
            KEEP_ME: "still-here"
          }
        }
      )
        .trim()
        .split(/\r?\n/);
      expect(parentOut).toEqual(["True", "34120"]);
      expect(JSON.parse(await fs.readFile(startOutFile, "utf8"))).toEqual({
        nomsod: [],
        keep: "still-here"
      });
    }
  });

  it("unix.sh scrubs NOMSOD_* in start-agent.sh and around macOS tray launch", async () => {
    const sh = renderMiniUnixInstallerSh(MINI_ORIGIN);
    expect(sh).toContain("cat > \"$START_SCRIPT\" <<'EOF'");
    expect(sh).toContain("_nomsod_keys=\"$(env | sed -n 's/^\\([Nn][Oo][Mm][Ss][Oo][Dd]_[A-Za-z0-9_]*\\)=.*/\\1/p')\"");
    expect(sh).toContain("unset \"$_nomsod_var\" || true");
    expect(sh).toMatch(/\([\s\S]*?_nomsod_keys=[\s\S]*?nohup "\$CONTROL_BIN"/);

    const shellBin = findPosixShell();
    if (shellBin) {
      const dir = await makeTempDir("nomsod-unix-sh-");
      const shPath = path.join(dir, "unix.sh");
      await fs.writeFile(shPath, sh, "utf8");
      execFileSync(shellBin, ["-n", shPath], { stdio: "pipe" });

      const headerMatch = sh.match(/cat > "\$START_SCRIPT" <<'EOF'\n([\s\S]*?)\nEOF/);
      expect(headerMatch).not.toBeNull();
      const runScript = path.join(dir, "scrub-check.sh");
      await fs.writeFile(
        runScript,
        [
          headerMatch![1],
          "printf 'NOMSOD=%s;KEEP=%s\\n' \"$(env | sed -n 's/^\\([Nn][Oo][Mm][Ss][Oo][Dd]_[^=]*\\)=.*/\\1/p' | tr '\\n' ',')\" \"${KEEP_ME:-}\""
        ].join("\n") + "\n",
        "utf8"
      );

      const cleanBase: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        KEEP_ME: "ok"
      };
      const poisonedOut = execFileSync(shellBin, [runScript], {
        encoding: "utf8",
        env: {
          ...cleanBase,
          NOMSOD_CONTROL_PORT: "34120",
          NOMSOD_LOG_DIR: "/main/logs",
          nomsod_cluster_id: "main"
        }
      });
      expect(poisonedOut.trim()).toBe("NOMSOD=;KEEP=ok");

      // Also ensure set -eu does not abort when zero NOMSOD_* vars are set
      const emptyOut = execFileSync(shellBin, [runScript], {
        encoding: "utf8",
        env: cleanBase
      });
      expect(emptyOut.trim()).toBe("NOMSOD=;KEEP=ok");
    }
  });

  it("NomsodMiniControl.cs strips inherited NOMSOD_* variables before starting node and compiles cleanly", async () => {
    const csPath = path.join(REPO_ROOT, "scripts", "windows", "NomsodMiniControl.cs");
    const cs = await fs.readFile(csPath, "utf8");
    expect(cs).toContain("StripInheritedNomsodEnv(psi);");
    expect(cs).toContain("private static void StripInheritedNomsodEnv(ProcessStartInfo psi)");
    expect(cs).toContain('StartsWith("NOMSOD_", StringComparison.OrdinalIgnoreCase)');

    const csc = findWindowsCsc();
    if (csc) {
      const dir = await makeTempDir("nomsod-csc-");
      const outExe = path.join(dir, "NomsodMiniControl.exe");
      execFileSync(
        csc,
        [
          `/out:${outExe}`,
          "/nologo",
          "/target:winexe",
          "/optimize+",
          "/reference:System.dll",
          "/reference:System.Core.dll",
          "/reference:System.Drawing.dll",
          "/reference:System.Windows.Forms.dll",
          "/reference:System.Web.Extensions.dll",
          csPath
        ],
        { stdio: "pipe" }
      );
      expect(existsSync(outExe)).toBe(true);
    }
  });
});

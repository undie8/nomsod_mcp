import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs, chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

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

describe("Round 17 Slice C — Agent & Script Hardening", () => {
  it("1. wraps initial .env creation in scripts/bootstrap/macos.sh with umask 077 and passes bash -n", async () => {
    const macosPath = path.resolve("scripts/bootstrap/macos.sh");
    const src = await fs.readFile(macosPath, "utf8");

    const envBlockMatch = src.match(
      /ENVFILE="\$INSTALL_ROOT\/\.env"[\s\S]*?chmod 600 "\$ENVFILE"\r?\nfi/
    );
    expect(envBlockMatch, "initial .env creation block should exist").not.toBeNull();
    const envBlock = envBlockMatch![0];

    const umaskSaveIdx = envBlock.indexOf("OLD_UMASK=$(umask)");
    const umaskSetIdx = envBlock.indexOf("umask 077");
    const redirectIdx = envBlock.indexOf('} > "$ENVFILE"');
    const umaskRestoreIdx = envBlock.indexOf('umask "$OLD_UMASK"');
    const chmodIdx = envBlock.indexOf('chmod 600 "$ENVFILE"');

    expect(umaskSaveIdx).toBeGreaterThan(-1);
    expect(umaskSetIdx).toBeGreaterThan(umaskSaveIdx);
    expect(redirectIdx).toBeGreaterThan(umaskSetIdx);
    expect(umaskRestoreIdx).toBeGreaterThan(redirectIdx);
    expect(chmodIdx).toBeGreaterThan(umaskRestoreIdx);

    let bashBin: string | null = process.platform === "win32" ? null : "bash";
    if (process.platform === "win32") {
      for (const candidate of [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files\\Git\\usr\\bin\\bash.exe"
      ]) {
        if (existsSync(candidate)) {
          bashBin = candidate;
          break;
        }
      }
    }
    if (bashBin) {
      await execFileAsync(bashBin, ["-n", macosPath], {
        encoding: "utf8",
        windowsHide: true
      });
    }
  });

  it("2. sets default $gwPort = \"3219\" in Wait-NomsodSupervisorHealth and passes PowerShell AST check", async () => {
    const updatePath = path.resolve("scripts/windows/update.ps1");
    const src = await fs.readFile(updatePath, "utf8");

    const fnMatch = src.match(/function Wait-NomsodSupervisorHealth\s*\{[\s\S]*?\r?\n    \}/);
    expect(fnMatch, "Wait-NomsodSupervisorHealth should exist").not.toBeNull();
    expect(fnMatch![0]).toContain('$gwPort = "3219"');
    expect(fnMatch![0]).not.toContain('$gwPort = "34100"');

    if (process.platform === "win32") {
      const abs = updatePath.replace(/'/g, "''");
      const cmd = `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${abs}', [ref]$null, [ref]$errors) | Out-Null; if ($errors.Count -gt 0) { throw $errors[0].Message }; Write-Output 'OK'`;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd],
        { encoding: "utf8", windowsHide: true }
      );
      expect(stdout.trim()).toBe("OK");
    }
  });

  it("3. creates control.key atomically with flag 'wx' and returns winning key on EEXIST race", async () => {
    const mainSrc = await fs.readFile(path.resolve("src/agent/agent-guardian-helpers.ts"), "utf8");
    const fnMatch = mainSrc.match(
      /(?:export )?function loadOrCreateAgentControlKey\(baseDir: string\): string \{[\s\S]*?\r?\n\}/
    );
    expect(fnMatch, "loadOrCreateAgentControlKey should exist").not.toBeNull();
    const fnSrc = fnMatch![0].replace(/^export /, "");

    expect(fnSrc).toContain('flag: "wx"');
    expect(fnSrc).toContain("mode: 0o600");
    expect(fnSrc).toContain('"EEXIST"');

    // Strip TypeScript annotations to exercise the exact function body against a temp directory
    const jsBody = fnSrc
      .replace("function loadOrCreateAgentControlKey(baseDir: string): string", "function loadOrCreateAgentControlKey(baseDir)")
      .replace("(err as NodeJS.ErrnoException)?.code", "err && err.code");

    const buildLoader = (customExistsSync: typeof existsSync) => {
      const factory = new Function(
        "crypto",
        "existsSync",
        "mkdirSync",
        "readFileSync",
        "writeFileSync",
        "chmodSync",
        "linkSync",
        "renameSync",
        "unlinkSync",
        "path",
        "process",
        `${jsBody}\nreturn loadOrCreateAgentControlKey;`
      );
      return factory(
        crypto,
        customExistsSync,
        mkdirSync,
        readFileSync,
        writeFileSync,
        chmodSync,
        linkSync,
        renameSync,
        unlinkSync,
        path,
        { ...process, env: {} }
      ) as (baseDir: string) => string;
    };

    const tmpRoot = await makeTempDir("nomsod-r17-ctrlkey-");
    const normalLoader = buildLoader(existsSync);

    // First call creates the key file
    const key1 = normalLoader(tmpRoot);
    expect(key1).toMatch(/^nsc_[A-Za-z0-9_-]+$/);
    const keyPath = path.join(tmpRoot, "data", "control.key");
    expect(readFileSync(keyPath, "utf8").trim()).toBe(key1);

    // Simulated concurrent race: existsSync reports false even though another process already wrote control.key
    const racingLoader = buildLoader(() => false);
    const key2 = racingLoader(tmpRoot);
    expect(key2).toBe(key1);
    expect(readFileSync(keyPath, "utf8").trim()).toBe(key1);

    // Pre-existing 0-byte truncated control.key self-heals atomically instead of throwing EEXIST
    writeFileSync(keyPath, "", "utf8");
    const healedKey = normalLoader(tmpRoot);
    expect(healedKey).toMatch(/^nsc_[A-Za-z0-9_-]+$/);
    expect(readFileSync(keyPath, "utf8").trim()).toBe(healedKey);
  });

  it("4 & 5. upgrades NomsodMcpControl.cs PIN hashing to PBKDF2-SHA256 with migration, fixes ParseLastAction brace scanner, and compiles cleanly", async () => {
    const csPath = path.resolve("scripts/windows/NomsodMcpControl.cs");
    const csSrc = await fs.readFile(csPath, "utf8");

    // Fix 4 static checks
    expect(csSrc).toContain('PinHashPrefix = "pbkdf2-sha256"');
    expect(csSrc).toContain("PinHashIterations = 100000");
    expect(csSrc).toContain("RNGCryptoServiceProvider");
    expect(csSrc).toContain("Rfc2898DeriveBytes");
    expect(csSrc).toContain("HashAlgorithmName.SHA256");
    expect(csSrc).toContain("FixedTimeEquals");
    expect(csSrc).toContain("IsLegacySha256Hex");
    expect(csSrc).toContain("needsMigration");

    // Fix 5 static checks
    const parseMatch = csSrc.match(
      /private static string ParseLastAction\(string json\)[\s\S]*?\r?\n        \}/
    );
    expect(parseMatch, "ParseLastAction should exist").not.toBeNull();
    const parseSrc = parseMatch![0];
    expect(parseSrc).not.toContain("json.IndexOf('}', open)");
    expect(parseSrc).toContain("depth");
    expect(parseSrc).toContain("inString");
    expect(parseSrc).toContain("escaped");

    // Compile and invoke private static methods via .NET Framework csc.exe on Windows
    if (process.platform === "win32") {
      const tmpDir = await makeTempDir("nomsod-r17-csc-");
      const outExe = path.join(tmpDir, "NomsodMcpControlTest.exe");
      const csEsc = csPath.replace(/'/g, "''");
      const outEsc = outExe.replace(/'/g, "''");
      const psScript = `
        $ErrorActionPreference = 'Stop'
        $csc = @(
          "$env:WINDIR\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
          "$env:WINDIR\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe"
        ) | Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $csc) { throw 'csc.exe not found' }
        & $csc "/out:${outEsc}" /nologo /target:winexe /optimize+ /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll '${csEsc}'
        if ($LASTEXITCODE -ne 0) { throw "csc failed with $LASTEXITCODE" }

        $asm = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes('${outEsc}'))
        $t = $asm.GetType('NomsodMcpControl.NomsodApplicationContext')
        $flags = [Reflection.BindingFlags]'NonPublic,Static'

        $hashFn = $t.GetMethod('HashPinPbkdf2', $flags)
        $verifyFn = $t.GetMethod('VerifyPinHash', $flags)
        $shaFn = $t.GetMethod('Sha256', $flags)
        $parseFn = $t.GetMethod('ParseLastAction', $flags)

        $h = $hashFn.Invoke($null, @('secret-1234'))
        if ($h -notmatch '^pbkdf2-sha256\\$100000\\$[A-Za-z0-9+/=]+\\$[A-Za-z0-9+/=]+$') { throw "Bad PBKDF2 format: $h" }

        $argsOk = [object[]]@('secret-1234', $h, $false)
        $ok = $verifyFn.Invoke($null, $argsOk)
        if (-not $ok -or $argsOk[2]) { throw 'PBKDF2 verify failed or unexpectedly requested migration' }

        $argsBad = [object[]]@('wrong-pin', $h, $false)
        $bad = $verifyFn.Invoke($null, $argsBad)
        if ($bad) { throw 'Wrong PIN should fail' }

        $legacy = $shaFn.Invoke($null, @('legacy-pin'))
        $argsLeg = [object[]]@('legacy-pin', $legacy, $false)
        $legOk = $verifyFn.Invoke($null, $argsLeg)
        if (-not $legOk -or -not $argsLeg[2]) { throw 'Legacy SHA-256 should match and set needsMigration=true' }

        $json = '{"ok":true,"lastAction":{"action":"shell","detail":"echo {a} \\"}\\"","meta":{"nested":1},"durationMs":42}}'
        $parsed = $parseFn.Invoke($null, @($json))
        if ($parsed -notmatch '\\[shell\\].*42ms') { throw "Unexpected ParseLastAction output: $parsed" }

        Write-Output 'CS_OK'
      `;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psScript],
        { encoding: "utf8", windowsHide: true }
      );
      expect(stdout.trim()).toBe("CS_OK");
    }
  }, 30_000);
});

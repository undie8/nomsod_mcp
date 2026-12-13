import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { JobManager } from "./job-manager.js";

const execFileAsync = promisify(execFile);

export const APPLY_UPDATE_EXIT_CODE = 75;
export const MAX_UPDATE_ZIP_BYTES = 50 * 1024 * 1024;
export const DEFAULT_RELEASE_PUBLIC_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\n" +
  "MCowBQYDK2VwAyEA28ODbp5TXZ1f8mM3vfAek+udYuDScSU2omc/D6OFVws=\n" +
  "-----END PUBLIC KEY-----\n";

export function canonicalizeSupportManifest(manifest: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(manifest).sort()) {
    if (key === "signature" || key === "signatureAlg") continue;
    sorted[key] = manifest[key];
  }
  return JSON.stringify(sorted);
}

export function verifySupportManifestSignature(
  manifest: Record<string, unknown>,
  publicKeyPem: string
): { ok: true } | { ok: false; reason: string } {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, reason: "invalid_manifest_object" };
  }
  if (manifest.signatureAlg !== "ed25519") {
    return { ok: false, reason: "unsupported_or_missing_signature_alg" };
  }
  if (typeof manifest.signature !== "string" || !manifest.signature.trim()) {
    return { ok: false, reason: "missing_signature" };
  }
  const sigBuf = Buffer.from(manifest.signature.trim(), "base64");
  if (sigBuf.length !== 64) {
    return { ok: false, reason: "invalid_signature_length" };
  }
  try {
    const canonical = canonicalizeSupportManifest(manifest);
    const valid = crypto.verify(null, Buffer.from(canonical, "utf8"), publicKeyPem, sigBuf);
    return valid ? { ok: true } : { ok: false, reason: "signature_mismatch" };
  } catch {
    return { ok: false, reason: "verify_error" };
  }
}

async function resolveSupportReleasePublicKeyPem(ctx: SupportUpdaterContext): Promise<string | null> {
  if (typeof ctx.publicKeyPem === "string" && ctx.publicKeyPem.trim()) {
    return ctx.publicKeyPem;
  }
  const explicitPath =
    (typeof ctx.publicKeyPath === "string" && ctx.publicKeyPath.trim()) ||
    (process.env.NOMSOD_RELEASE_PUBLIC_KEY_PATH || "").trim();
  if (explicitPath) {
    try {
      const pem = await fs.readFile(explicitPath, "utf8");
      return pem.trim() ? pem : null;
    } catch {
      return null;
    }
  }
  const candidatePaths = [
    path.join(ctx.workDir, "app", "scripts", "release", "release-public.pem"),
    path.join(ctx.workDir, "scripts", "release", "release-public.pem"),
    path.resolve(import.meta.dirname, "..", "..", "scripts", "release", "release-public.pem")
  ];
  for (const candidate of candidatePaths) {
    try {
      const pem = await fs.readFile(candidate, "utf8");
      if (pem.trim()) return pem;
    } catch {
      // Try next candidate
    }
  }
  return DEFAULT_RELEASE_PUBLIC_KEY_PEM;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(n => Number(n));
  const pb = b.split(".").map(n => Number(n));
  for (let i = 0; i < 3; i++) {
    const da = Number.isFinite(pa[i]) ? pa[i] : 0;
    const db = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (da !== db) return da - db;
  }
  return 0;
}

export function deriveUpdateOrigin(wsEndpoint: string): string | null {
  try {
    const u = new URL(wsEndpoint);
    if (u.protocol === "wss:") return `https://${u.host}`;
    if (u.protocol === "ws:") return `http://${u.host}`;
    return null;
  } catch {
    return null;
  }
}

export function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

export interface SupportUpdaterContext {
  version: string;
  workDir: string;
  isSupervised: boolean;
  sessionType: "interactive" | "service_session0";
  jobManager: JobManager;
  getWsUrl: () => string;
  getPersistent: () => boolean;
  getSupportToken: () => string | undefined;
  getTaskName: () => string | undefined;
  isStopping: () => boolean;
  isSelfDestructStarted: () => boolean;
  getActiveRequests: () => number;
  writeSupportStatus: (state: string) => void;
  shutdownGracefully: () => Promise<void>;
  publicKeyPem?: string;
  publicKeyPath?: string;
  fetchImpl?: typeof fetch;
}

export function buildLegacySupportSwapScript(opts: {
  workDir: string;
  parentPid: number;
  appDir: string;
  prevDir: string;
  stageDir: string;
  zipPath: string;
  taskName?: string;
  launcherPath: string;
  nodeExePath: string;
  wsUrl: string;
  sessionType: string;
}): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    `$WorkDir = '${psSingleQuote(opts.workDir)}'`,
    `$LogFile = Join-Path $WorkDir 'tmp\\apply-update.log'`,
    "function Write-UpdLog([string]$m) { try { Add-Content -LiteralPath $LogFile -Value ('[' + (Get-Date).ToUniversalTime().ToString('o') + '] ' + $m) -Encoding UTF8 } catch {} }",
    "Write-UpdLog 'apply-update.ps1 started'",
    "Set-Location -LiteralPath $WorkDir",
    `$ParentPid = ${opts.parentPid}`,
    `$AppDir = '${psSingleQuote(opts.appDir)}'`,
    `$PrevDir = '${psSingleQuote(opts.prevDir)}'`,
    `$StageDir = '${psSingleQuote(opts.stageDir)}'`,
    `$ZipPath = '${psSingleQuote(opts.zipPath)}'`,
    `$TaskName = '${psSingleQuote(opts.taskName || "")}'`,
    `$LauncherPath = '${psSingleQuote(opts.launcherPath)}'`,
    `$NodeExe = '${psSingleQuote(opts.nodeExePath)}'`,
    `$WsUrl = '${psSingleQuote(opts.wsUrl)}'`,
    `$SessionType = '${psSingleQuote(opts.sessionType)}'`,
    "$deadline = (Get-Date).AddSeconds(25)",
    "while ((Get-Date) -lt $deadline) {",
    "  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "if ($TaskName) {",
    "  $taskDeadline = (Get-Date).AddSeconds(12)",
    "  while ((Get-Date) -lt $taskDeadline) {",
    "    $st = $null",
    "    try { $st = (Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop).State.ToString() } catch { break }",
    "    if ($st -ne 'Running') { break }",
    "    Start-Sleep -Milliseconds 250",
    "  }",
    "}",
    "Start-Sleep -Milliseconds 400",
    "try {",
    "  if (Test-Path -LiteralPath $PrevDir) { Remove-Item -LiteralPath $PrevDir -Recurse -Force -ErrorAction SilentlyContinue }",
    "  $moved = $false",
    "  for ($a = 0; $a -lt 8; $a++) {",
    "    try {",
    "      if (Test-Path -LiteralPath $AppDir) { Move-Item -LiteralPath $AppDir -Destination $PrevDir -Force }",
    "      $moved = $true; break",
    "    } catch {",
    "      Start-Sleep -Milliseconds 350",
    "    }",
    "  }",
    "  if (-not $moved) { throw 'Failed to move app directory' }",
    "  Move-Item -LiteralPath $StageDir -Destination $AppDir -Force",
    "  Write-UpdLog 'swapped app directory ok'",
    "  if (Test-Path -LiteralPath $PrevDir) { Remove-Item -LiteralPath $PrevDir -Recurse -Force -ErrorAction SilentlyContinue }",
    "  if (Test-Path -LiteralPath $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force -ErrorAction SilentlyContinue }",
    "} catch {",
    "  Write-UpdLog ('swap failed: ' + $_.Exception.Message)",
    "  if ((Test-Path -LiteralPath $PrevDir) -and (-not (Test-Path -LiteralPath $AppDir))) {",
    "    try {",
    "      Move-Item -LiteralPath $PrevDir -Destination $AppDir -Force",
    "      Write-UpdLog 'rolled back app directory'",
    "    } catch {",
    "      Write-UpdLog ('rollback failed: ' + $_.Exception.Message)",
    "    }",
    "  }",
    "}",
    "# Upgrade NomsodSupportLauncher.exe to the Tray+Supervisor version if bundled",
    "$trayCs = Join-Path $AppDir 'scripts\\windows\\NomsodSupportTray.cs'",
    "$iconFile = Join-Path $AppDir 'assets\\nomsod-mcp-transparent.ico'",
    "if (Test-Path -LiteralPath $trayCs) {",
    "  try {",
    "    $cfgObj = [ordered]@{ nodeExe = $NodeExe; wsUrl = $WsUrl; taskName = $TaskName; sessionType = $SessionType; workDir = $WorkDir; tmpDir = (Join-Path $WorkDir 'tmp'); profilesDir = (Join-Path $WorkDir 'browser-profiles') }",
    "    $cfgJson = $cfgObj | ConvertTo-Json -Compress",
    "    [IO.File]::WriteAllText((Join-Path $WorkDir 'launcher-config.json'), $cfgJson, (New-Object System.Text.UTF8Encoding($false)))",
    "    $csc = @(\"$env:WINDIR\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe\", \"$env:WINDIR\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe\") | Where-Object { Test-Path $_ } | Select-Object -First 1",
    "    if ($csc) {",
    "      $tmpExe = $LauncherPath + '.next.exe'",
    "      $cscArgs = @('/nologo', '/target:winexe', '/optimize+', '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll')",
    "      if (Test-Path -LiteralPath $iconFile) { $cscArgs += ('/win32icon:' + $iconFile) }",
    "      $cscArgs += @('/out:' + $tmpExe, $trayCs)",
    "      & $csc @cscArgs 1>$null 2>$null",
    "      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $tmpExe)) {",
    "        $launcherReplaced = $false",
    "        for ($k = 0; $k -lt 8; $k++) {",
    "          try { Move-Item -LiteralPath $tmpExe -Destination $LauncherPath -Force; $launcherReplaced = $true; break } catch { Start-Sleep -Milliseconds 350 }",
    "        }",
    "        Write-UpdLog ('launcher upgrade replaced=' + $launcherReplaced)",
    "        Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue",
    "      } else {",
    "        Write-UpdLog ('csc failed exit=' + $LASTEXITCODE)",
    "      }",
    "    }",
    "  } catch {",
    "    Write-UpdLog ('launcher upgrade error: ' + $_.Exception.Message)",
    "  }",
    "}",
    "if ($TaskName) {",
    "  try {",
    "    $curSt = (Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop).State.ToString()",
    "    if ($curSt -ne 'Running') {",
    "      Write-UpdLog ('starting scheduled task: ' + $TaskName)",
    "      Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop",
    "    } else {",
    "      Write-UpdLog ('scheduled task already running: ' + $TaskName)",
    "    }",
    "  } catch {",
    "    Write-UpdLog ('Start-ScheduledTask error: ' + $_.Exception.Message)",
    "  }",
    "}",
    "Start-Sleep -Seconds 3",
    "$alive = $false",
    "try {",
    "  $procs = Get-CimInstance Win32_Process -Filter \"Name='NomsodSupportLauncher.exe' OR Name='node.exe'\" -ErrorAction Stop",
    "  foreach ($pr in $procs) {",
    "    if ($pr.CommandLine -and $pr.CommandLine.IndexOf($WorkDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $alive = $true; break }",
    "  }",
    "} catch {",
    "  Write-UpdLog ('CIM process check error: ' + $_.Exception.Message)",
    "}",
    "if (-not $alive -and (Test-Path -LiteralPath $LauncherPath)) {",
    "  try {",
    "    Write-UpdLog ('fallback Start-Process: ' + $LauncherPath)",
    "    Start-Process -FilePath $LauncherPath -WorkingDirectory $WorkDir",
    "  } catch {",
    "    Write-UpdLog ('fallback Start-Process error: ' + $_.Exception.Message)",
    "  }",
    "} else {",
    "  Write-UpdLog ('post-update alive=' + $alive)",
    "}",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue"
  ].join("\r\n");
}

export async function runSupportAutoUpdateCheck(
  ctx: SupportUpdaterContext,
  state: { updateInProgress: boolean }
): Promise<void> {
  if (
    process.platform !== "win32" ||
    !ctx.getPersistent() ||
    !ctx.getSupportToken() ||
    ctx.isStopping() ||
    ctx.isSelfDestructStarted() ||
    state.updateInProgress ||
    process.env.NOMSOD_SUPPORT_AUTO_UPDATE === "0"
  ) {
    return;
  }
  if (ctx.getActiveRequests() > 0 || ctx.jobManager.listJobs().some(j => j.status === "running")) {
    return;
  }

  const wsUrl = ctx.getWsUrl();
  const origin = deriveUpdateOrigin(wsUrl);
  if (!origin) return;

  const fetchFn = ctx.fetchImpl ?? fetch;
  state.updateInProgress = true;
  try {
    const manifestUrl = `${origin}/releases/latest/support-windows.json`;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 15_000);
    let manifestRes: Response;
    try {
      manifestRes = await fetchFn(manifestUrl, {
        signal: ac.signal,
        redirect: "error",
        headers: { "cache-control": "no-store" }
      });
    } finally {
      clearTimeout(t);
    }
    if (!manifestRes.ok) return;

    const rawManifest = (await manifestRes.json()) as unknown;
    if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
      return;
    }
    const manifest = rawManifest as Record<string, unknown>;
    const publicKeyPem = await resolveSupportReleasePublicKeyPem(ctx);
    if (!publicKeyPem) {
      console.warn("[support-agent] skipping update: release public key unavailable");
      return;
    }
    const sigCheck = verifySupportManifestSignature(manifest, publicKeyPem);
    if (!sigCheck.ok) {
      console.warn(`[support-agent] rejecting update manifest: invalid Ed25519 signature (${sigCheck.reason})`);
      return;
    }
    const nextVer = typeof manifest.version === "string" ? manifest.version.trim() : "";
    const nextSha = typeof manifest.sha256 === "string" ? manifest.sha256.trim().toLowerCase() : "";
    const nextUrl = typeof manifest.url === "string" ? manifest.url.trim() : "";

    if (!/^\d+\.\d+\.\d+$/.test(nextVer) || !/^[a-f0-9]{64}$/.test(nextSha) || !nextUrl) {
      return;
    }
    if (compareSemver(nextVer, ctx.version) <= 0) {
      return;
    }

    let parsedNextUrl: URL;
    try {
      parsedNextUrl = new URL(nextUrl);
    } catch {
      return;
    }
    if (parsedNextUrl.origin !== origin) {
      console.warn(`[support-agent] skipping update from untrusted origin: ${parsedNextUrl.origin}`);
      return;
    }

    console.log(`[support-agent] new version available: v${ctx.version} -> v${nextVer}; downloading...`);
    const tmpDir = path.join(ctx.workDir, "tmp");
    await fs.mkdir(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `support-update-${nextVer}.zip`);
    const stageDir = path.join(tmpDir, `app-next-${nextVer}`);

    const dlAc = new AbortController();
    const dlTimer = setTimeout(() => dlAc.abort(), 60_000);
    let buf: Buffer;
    try {
      const dlRes = await fetchFn(nextUrl, {
        signal: dlAc.signal,
        redirect: "error",
        headers: { "cache-control": "no-store" }
      });
      if (!dlRes.ok) return;
      const contentLen = Number(dlRes.headers.get("content-length") || 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_UPDATE_ZIP_BYTES) {
        console.warn(`[support-agent] update zip exceeds max size (${contentLen} bytes); aborting`);
        return;
      }
      if (dlRes.body && typeof dlRes.body.getReader === "function") {
        const reader = dlRes.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_UPDATE_ZIP_BYTES) {
              try { await reader.cancel(); } catch {}
              console.warn(`[support-agent] update download exceeded ${MAX_UPDATE_ZIP_BYTES} bytes; aborting`);
              return;
            }
            chunks.push(value);
          }
        }
        buf = Buffer.concat(chunks, total);
      } else {
        buf = Buffer.from(await dlRes.arrayBuffer());
        if (buf.byteLength > MAX_UPDATE_ZIP_BYTES) {
          console.warn(`[support-agent] update zip exceeded ${MAX_UPDATE_ZIP_BYTES} bytes; aborting`);
          return;
        }
      }
    } finally {
      clearTimeout(dlTimer);
    }

    const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
    if (actualSha !== nextSha) {
      console.warn(`[support-agent] update SHA-256 mismatch for v${nextVer}; aborting`);
      return;
    }

    await fs.writeFile(zipPath, buf);
    await fs.rm(stageDir, { recursive: true, force: true });

    const extractCmd =
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${psSingleQuote(zipPath)}', '${psSingleQuote(stageDir)}')`;
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", extractCmd],
      { timeout: 60_000, windowsHide: true }
    );

    await fs.access(path.join(stageDir, "dist", "agent", "support-main.js"));
    await fs.access(path.join(stageDir, "VERSION"));

    const appDir = path.join(ctx.workDir, "app");
    const prevDir = path.join(ctx.workDir, "app.prev");
    const launcherPath = path.join(ctx.workDir, "NomsodSupportLauncher.exe");
    const swapScriptPath = path.join(tmpDir, "apply-update.ps1");

    if (
      ctx.isStopping() ||
      ctx.isSelfDestructStarted() ||
      ctx.getActiveRequests() > 0 ||
      ctx.jobManager.listJobs().some(j => j.status === "running")
    ) {
      return;
    }

    if (ctx.isSupervised) {
      const markerPath = path.join(tmpDir, "pending-update.json");
      await fs.writeFile(
        markerPath,
        JSON.stringify({ version: nextVer, stageDir, zipPath }),
        "utf8"
      );
      ctx.writeSupportStatus(`Updating to v${nextVer}...`);
      console.log(`[support-agent] handing off update v${nextVer} to supervisor...`);
      await ctx.shutdownGracefully();
      process.exit(APPLY_UPDATE_EXIT_CODE);
    }

    const swapScript = buildLegacySupportSwapScript({
      workDir: ctx.workDir,
      parentPid: process.pid,
      appDir,
      prevDir,
      stageDir,
      zipPath,
      taskName: ctx.getTaskName(),
      launcherPath,
      nodeExePath: process.execPath,
      wsUrl,
      sessionType: ctx.sessionType
    });

    ctx.writeSupportStatus(`Updating to v${nextVer}...`);
    await fs.writeFile(swapScriptPath, swapScript, "utf8");
    console.log(`[support-agent] applying update v${nextVer} and restarting...`);

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", swapScriptPath],
      { cwd: ctx.workDir, detached: true, stdio: "ignore", windowsHide: true }
    );
    child.unref();

    await new Promise(resolve => setTimeout(resolve, 1200));
    await ctx.shutdownGracefully();
    process.exit(0);
  } catch (err) {
    console.warn("[support-agent] auto-update check failed:", err instanceof Error ? err.message : String(err));
  } finally {
    state.updateInProgress = false;
  }
}

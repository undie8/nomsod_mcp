import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";
import { getNomsodVersion } from "../shared/version.js";
import { executeAction, shutdownActions } from "./actions.js";
import { ConnectionLiveness } from "./connection-recovery.js";
import { JobManager } from "./job-manager.js";

const execFileAsync = promisify(execFile);

type SupportSessionType = "interactive" | "service_session0";
type SupportMode = "persistent" | "ephemeral";

interface SupportStateFile {
  wsUrl: string;
  supportToken: string;
  sessionId: string;
  taskName?: string;
  expiresAtMs?: number | null;
}

interface SupportDeviceDescriptor {
  deviceId: string;
  displayName: string;
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  version: string;
  capabilities: string[];
  isSupportGuest: true;
  supportMode: SupportMode;
  supportSessionId?: string;
  expiresAtMs?: number | null;
  sessionType: SupportSessionType;
}

interface SupportAgentHello {
  type: "hello";
  device: SupportDeviceDescriptor;
  supportToken?: string;
  supportRedeemToken?: string;
}

interface SupportHeartbeat {
  type: "heartbeat";
  at: number;
}

interface SupportAgentResponse {
  type: "response";
  requestId: string;
  result?: unknown;
  error?: { message: string; code?: string };
}

type SupportAgentToGateway = SupportAgentHello | SupportHeartbeat | SupportAgentResponse;

interface SupportGatewayPaired {
  type: "paired";
  deviceId: string;
  deviceToken?: string;
  supportToken?: string;
  supportSessionId?: string;
  persistent?: boolean;
  expiresAtMs?: number | null;
}

interface SupportGatewayReady {
  type: "ready";
  deviceId: string;
  hubId?: string;
}

interface SupportGatewayRequest {
  type: "request";
  requestId: string;
  method: string;
  params?: unknown;
}

type SupportGatewayMessage =
  | SupportGatewayPaired
  | SupportGatewayReady
  | SupportHeartbeat
  | SupportGatewayRequest
  | { type: string; [key: string]: unknown };

// Read and immediately scrub the one-time redeem token from process.env
let redeemToken: string | undefined = (process.env.NOMSOD_SUPPORT_REDEEM_TOKEN || "").trim() || undefined;
delete process.env.NOMSOD_SUPPORT_REDEEM_TOKEN;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, "..", "..");
const version = getNomsodVersion(appRoot);
const workDir = path.resolve((process.env.NOMSOD_SUPPORT_WORK_DIR || appRoot).trim());
const stateFilePath = path.join(workDir, "state.json");
const statusFilePath = path.join(workDir, "tmp", "status.json");
const isSupervised = process.env.NOMSOD_SUPPORT_SUPERVISED === "1";
const APPLY_UPDATE_EXIT_CODE = 75;
const heartbeatMs = 15_000;
const staleMs = 45_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

let wsUrl = (process.env.NOMSOD_SUPPORT_WS_URL || "wss://mcp.nomsod.net/agent").trim();
let persistent = process.env.NOMSOD_SUPPORT_PERSISTENT === "true";
let taskName = (process.env.NOMSOD_SUPPORT_TASK_NAME || "").trim() || undefined;
const sessionType: SupportSessionType =
  process.env.NOMSOD_SUPPORT_SESSION_TYPE === "service_session0"
    ? "service_session0"
    : "interactive";

let supportToken: string | undefined;
let sessionId: string | undefined;
let expiresAtMs: number | null = null;

const dnsServers = (process.env.NOMSOD_DNS_SERVERS || "1.1.1.1,8.8.8.8")
  .split(",")
  .map(v => v.trim())
  .filter(Boolean);
const fallbackResolver = new dns.promises.Resolver();
if (dnsServers.length > 0) {
  fallbackResolver.setServers(dnsServers);
}

const jobManager = new JobManager();

let activeSocket: WebSocket | null = null;
let reconnectTimer: NodeJS.Timeout | undefined;
let expiryTimer: NodeJS.Timeout | undefined;
let updateInitialTimer: NodeJS.Timeout | undefined;
let updateIntervalTimer: NodeJS.Timeout | undefined;
let updateInProgress = false;
let activeRequests = 0;
let reconnectAttempts = 0;
let stopping = false;
let selfDestructStarted = false;

const MAX_UPDATE_ZIP_BYTES = 50 * 1024 * 1024;

const UPDATE_INITIAL_DELAY_MS = 30_000;
const UPDATE_CHECK_INTERVAL_MS = Math.max(
  30_000,
  Number(process.env.NOMSOD_SUPPORT_UPDATE_INTERVAL_MS || 120_000) || 120_000
);

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(n => Number(n));
  const pb = b.split(".").map(n => Number(n));
  for (let i = 0; i < 3; i++) {
    const da = Number.isFinite(pa[i]) ? pa[i] : 0;
    const db = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function deriveUpdateOrigin(wsEndpoint: string): string | null {
  try {
    const u = new URL(wsEndpoint);
    if (u.protocol === "wss:") return `https://${u.host}`;
    if (u.protocol === "ws:") return `http://${u.host}`;
    return null;
  } catch {
    return null;
  }
}

function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function writeSupportStatus(state: string): void {
  if (!persistent) return;
  const payload = JSON.stringify({
    state,
    version,
    sessionId: sessionId || "",
    label: os.hostname(),
    updatedAtMs: Date.now()
  });
  void fs
    .mkdir(path.dirname(statusFilePath), { recursive: true })
    .then(() => fs.writeFile(statusFilePath, payload, "utf8"))
    .catch(() => {});
}

async function checkAndApplySupportUpdate(): Promise<void> {
  if (
    process.platform !== "win32" ||
    !persistent ||
    !supportToken ||
    stopping ||
    selfDestructStarted ||
    updateInProgress ||
    process.env.NOMSOD_SUPPORT_AUTO_UPDATE === "0"
  ) {
    return;
  }
  // Never interrupt a running async command or active sync RPC
  if (activeRequests > 0 || jobManager.listJobs().some(j => j.status === "running")) {
    return;
  }

  const origin = deriveUpdateOrigin(wsUrl);
  if (!origin) return;

  updateInProgress = true;
  try {
    const manifestUrl = `${origin}/releases/latest/support-windows.json`;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 15_000);
    let manifestRes: Response;
    try {
      manifestRes = await fetch(manifestUrl, {
        signal: ac.signal,
        redirect: "error",
        headers: { "cache-control": "no-store" }
      });
    } finally {
      clearTimeout(t);
    }
    if (!manifestRes.ok) return;

    const manifest = (await manifestRes.json()) as {
      version?: string;
      url?: string;
      sha256?: string;
    };
    const nextVer = typeof manifest?.version === "string" ? manifest.version.trim() : "";
    const nextSha = typeof manifest?.sha256 === "string" ? manifest.sha256.trim().toLowerCase() : "";
    const nextUrl = typeof manifest?.url === "string" ? manifest.url.trim() : "";

    if (!/^\d+\.\d+\.\d+$/.test(nextVer) || !/^[a-f0-9]{64}$/.test(nextSha) || !nextUrl) {
      return;
    }
    if (compareSemver(nextVer, version) <= 0) {
      return;
    }

    // Fail-closed: only allow downloads from the same origin as the Support hub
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

    console.log(`[support-agent] new version available: v${version} -> v${nextVer}; downloading...`);
    const tmpDir = path.join(workDir, "tmp");
    await fs.mkdir(tmpDir, { recursive: true });
    const zipPath = path.join(tmpDir, `support-update-${nextVer}.zip`);
    const stageDir = path.join(tmpDir, `app-next-${nextVer}`);

    const dlAc = new AbortController();
    const dlTimer = setTimeout(() => dlAc.abort(), 60_000);
    let buf: Buffer;
    try {
      const dlRes = await fetch(nextUrl, {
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

    // Verify critical entry files exist before swapping
    await fs.access(path.join(stageDir, "dist", "agent", "support-main.js"));
    await fs.access(path.join(stageDir, "VERSION"));

    const appDir = path.join(workDir, "app");
    const prevDir = path.join(workDir, "app.prev");
    const launcherPath = path.join(workDir, "NomsodSupportLauncher.exe");
    const swapScriptPath = path.join(tmpDir, "apply-update.ps1");

    // Re-check before committing swap to avoid racing with selfDestruct or in-flight RPCs
    if (
      stopping ||
      selfDestructStarted ||
      activeRequests > 0 ||
      jobManager.listJobs().some(j => j.status === "running")
    ) {
      return;
    }

    // Fast-path when supervised by NomsodSupportLauncher.exe (Tray + Supervisor):
    // Hand off the staged directory and exit with APPLY_UPDATE_EXIT_CODE (75) so the
    // supervisor swaps app/ atomically and relaunches node.exe without touching Task Scheduler.
    if (isSupervised) {
      const markerPath = path.join(tmpDir, "pending-update.json");
      await fs.writeFile(
        markerPath,
        JSON.stringify({ version: nextVer, stageDir, zipPath }),
        "utf8"
      );
      writeSupportStatus(`Updating to v${nextVer}...`);
      console.log(`[support-agent] handing off update v${nextVer} to supervisor...`);
      await shutdownGracefully();
      process.exit(APPLY_UPDATE_EXIT_CODE);
    }

    // Legacy unsupervised path (e.g. upgrading older Support Mode installs):
    // Swap app/, upgrade NomsodSupportLauncher.exe to the Tray+Supervisor version if available,
    // NEVER call Stop-ScheduledTask from inside the task tree, and verify the new process starts.
    const nodeExePath = process.execPath;
    const swapScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      "$ErrorActionPreference = 'Stop'",
      `$WorkDir = '${psSingleQuote(workDir)}'`,
      `$LogFile = Join-Path $WorkDir 'tmp\\apply-update.log'`,
      "function Write-UpdLog([string]$m) { try { Add-Content -LiteralPath $LogFile -Value ('[' + (Get-Date).ToUniversalTime().ToString('o') + '] ' + $m) -Encoding UTF8 } catch {} }",
      "Write-UpdLog 'apply-update.ps1 started'",
      "Set-Location -LiteralPath $WorkDir",
      `$ParentPid = ${process.pid}`,
      `$AppDir = '${psSingleQuote(appDir)}'`,
      `$PrevDir = '${psSingleQuote(prevDir)}'`,
      `$StageDir = '${psSingleQuote(stageDir)}'`,
      `$ZipPath = '${psSingleQuote(zipPath)}'`,
      `$TaskName = '${psSingleQuote(taskName || "")}'`,
      `$LauncherPath = '${psSingleQuote(launcherPath)}'`,
      `$NodeExe = '${psSingleQuote(nodeExePath)}'`,
      `$WsUrl = '${psSingleQuote(wsUrl)}'`,
      `$SessionType = '${psSingleQuote(sessionType)}'`,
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

    writeSupportStatus(`Updating to v${nextVer}...`);
    await fs.writeFile(swapScriptPath, swapScript, "utf8");
    console.log(`[support-agent] applying update v${nextVer} and restarting...`);

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", swapScriptPath],
      { cwd: workDir, detached: true, stdio: "ignore", windowsHide: true }
    );
    child.unref();

    // Give detached PowerShell a brief window to initialize before parent exits
    await new Promise(resolve => setTimeout(resolve, 1200));
    await shutdownGracefully();
    process.exit(0);
  } catch (err) {
    console.warn("[support-agent] auto-update check failed:", err instanceof Error ? err.message : String(err));
  } finally {
    updateInProgress = false;
  }
}

function startSupportAutoUpdater(): void {
  if (process.platform !== "win32" || !persistent || process.env.NOMSOD_SUPPORT_AUTO_UPDATE === "0") {
    return;
  }
  updateInitialTimer = setTimeout(() => {
    void checkAndApplySupportUpdate();
  }, UPDATE_INITIAL_DELAY_MS);
  updateInitialTimer.unref?.();
  updateIntervalTimer = setInterval(() => {
    void checkAndApplySupportUpdate();
  }, UPDATE_CHECK_INTERVAL_MS);
  updateIntervalTimer.unref?.();
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resilientLookup(
  hostname: string,
  options: any,
  callback: (...args: any[]) => void
): void {
  dns.lookup(hostname, options, async (error: NodeJS.ErrnoException | null, address: any, family: any) => {
    if (!error) {
      if (options && typeof options === "object" && options.all === true) {
        callback(null, address);
      } else {
        callback(null, address, family);
      }
      return;
    }

    if (!["ENOTFOUND", "EAI_AGAIN"].includes(error.code || "")) {
      callback(error);
      return;
    }

    try {
      const [v4, v6] = await Promise.allSettled([
        fallbackResolver.resolve4(hostname),
        fallbackResolver.resolve6(hostname)
      ]);
      const addresses: Array<{ address: string; family: 4 | 6 }> = [];
      if (v4.status === "fulfilled") {
        addresses.push(...v4.value.map(addr => ({ address: addr, family: 4 as const })));
      }
      if (v6.status === "fulfilled") {
        addresses.push(...v6.value.map(addr => ({ address: addr, family: 6 as const })));
      }
      if (addresses.length === 0) {
        callback(error);
        return;
      }
      if (options && typeof options === "object" && options.all === true) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    } catch {
      callback(error);
    }
  });
}

function extractSafeActionDetail(params: Record<string, unknown>): string {
  return typeof params.path === "string"
    ? params.path
    : typeof params.command === "string"
      ? params.command
      : typeof params.query === "string"
        ? params.query
        : typeof params.url === "string"
          ? params.url
          : typeof params.selector === "string"
            ? params.selector
            : typeof params.text === "string"
              ? "[redacted]"
              : typeof params.key === "string"
                ? params.key
                : typeof params.title === "string"
                  ? params.title
                  : "";
}

function isAllowedSupportMethod(method: string): boolean {
  if (
    method === "agent.ping" ||
    method === "shell.exec" ||
    method === "support.self_destruct"
  ) {
    return true;
  }
  return (
    method.startsWith("system.") ||
    method.startsWith("fs.") ||
    method.startsWith("job.") ||
    method.startsWith("desktop.") ||
    method.startsWith("browser.")
  );
}

async function loadSavedState(): Promise<void> {
  if (!persistent) return;
  try {
    const raw = await fs.readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SupportStateFile>;
    if (typeof parsed.wsUrl === "string" && parsed.wsUrl.trim()) {
      wsUrl = parsed.wsUrl.trim();
    }
    if (typeof parsed.supportToken === "string" && parsed.supportToken.trim()) {
      supportToken = parsed.supportToken.trim();
    }
    if (typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
      sessionId = parsed.sessionId.trim();
    }
    if (typeof parsed.taskName === "string" && parsed.taskName.trim()) {
      taskName = parsed.taskName.trim();
    }
    if (typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)) {
      expiresAtMs = parsed.expiresAtMs;
    } else if (parsed.expiresAtMs === null) {
      expiresAtMs = null;
    }
  } catch {
    // No saved state yet (first run) or unreadable state file
  }
}

async function saveStateAtomic(): Promise<void> {
  if (!persistent || !supportToken) return;
  const payload: SupportStateFile = {
    wsUrl,
    supportToken,
    sessionId: sessionId || "support_pending",
    ...(taskName ? { taskName } : {}),
    expiresAtMs
  };
  await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    workDir,
    `.state.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  try {
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600
    });
    if (process.platform !== "win32") {
      await fs.chmod(tmpPath, 0o600).catch(() => undefined);
    }
    await fs.rename(tmpPath, stateFilePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function scheduleExpiryTimer(): void {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
    return;
  }
  const remainingMs = expiresAtMs - Date.now();
  if (remainingMs <= 0) {
    void selfDestruct("support_session_expired");
    return;
  }
  // Cap setTimeout delay to signed 32-bit int max (~24.8 days) and re-arm if longer
  const maxTimeoutMs = 2_147_483_647;
  const delayMs = Math.min(remainingMs, maxTimeoutMs);
  expiryTimer = setTimeout(() => {
    if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
      void selfDestruct("support_session_expired");
    } else {
      scheduleExpiryTimer();
    }
  }, delayMs);
  expiryTimer.unref();
}

async function selfDestruct(reason = "support_session_ended"): Promise<void> {
  if (selfDestructStarted) return;
  selfDestructStarted = true;
  stopping = true;

  console.log(`[support-agent] initiating self-destruct (${reason})`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  if (updateInitialTimer) {
    clearTimeout(updateInitialTimer);
    updateInitialTimer = undefined;
  }
  if (updateIntervalTimer) {
    clearInterval(updateIntervalTimer);
    updateIntervalTimer = undefined;
  }

  if (activeSocket) {
    const ws = activeSocket;
    activeSocket = null;
    try {
      ws.close(1000, "support self-destruct");
    } catch {
      try {
        ws.terminate();
      } catch {}
    }
  }

  // 1. Cancel running jobs and close browser/desktop helpers within a 5s budget
  await Promise.allSettled([
    Promise.race([
      Promise.allSettled([jobManager.cancelAll(), shutdownActions()]),
      sleep(5_000)
    ])
  ]);

  // 2. Remove scheduled task if registered
  if (taskName && process.platform === "win32") {
    try {
      await execFileAsync("schtasks.exe", ["/Delete", "/TN", taskName, "/F"], {
        windowsHide: true,
        timeout: 5_000
      });
    } catch {
      // Best-effort task removal
    }
  }

  // 3. Spawn detached cleanup loop to delete workDir after process exits (avoid cmd.exe %VAR% expansion)
  if (process.platform === "win32" && workDir) {
    const resolvedDir = path.resolve(workDir);
    const psCleanup =
      `$d = '${psSingleQuote(resolvedDir)}'; ` +
      `for ($i = 0; $i -lt 15; $i++) { ` +
      `Start-Sleep -Seconds 1; ` +
      `if (-not (Test-Path -LiteralPath $d)) { break }; ` +
      `Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue ` +
      `}`;
    try {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCleanup],
        {
          cwd: process.env.SystemRoot || "C:\\Windows",
          detached: true,
          stdio: "ignore",
          windowsHide: true
        }
      );
      child.unref();
    } catch {
      // Ignore spawn failure on exit
    }
  }

  process.exit(0);
}

async function handleRequest(request: SupportGatewayRequest): Promise<unknown> {
  const method = typeof request.method === "string" ? request.method : "";
  if (!isAllowedSupportMethod(method)) {
    throw new Error(`Method "${method}" is not allowed in support mode.`);
  }

  if (method === "agent.ping") {
    return {
      pong: true,
      agentTime: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime())
    };
  }

  if (method === "support.self_destruct") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    const reason = typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : "rpc_self_destruct";
    const timer = setTimeout(() => {
      void selfDestruct(reason);
    }, 150);
    timer.unref();
    return { ok: true, scheduledCleanup: true };
  }

  if (method === "job.start") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    return jobManager.start({
      command: String(params.command || ""),
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      shell: typeof params.shell === "string" ? params.shell : undefined,
      timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined
    });
  }

  if (method === "job.status") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    const jobId = String(params.jobId || "");
    const maxLines = typeof params.maxLines === "number" ? params.maxLines : undefined;
    const outputMode: "tail" | "head_tail" =
      params.outputMode === "head_tail" ? "head_tail" : "tail";
    const waitMs =
      typeof params.waitMs === "number" && Number.isFinite(params.waitMs) && params.waitMs > 0
        ? Math.min(Math.trunc(params.waitMs), 25_000)
        : 0;
    const record =
      waitMs > 0
        ? await jobManager.waitForStatus(jobId, maxLines, waitMs, outputMode)
        : jobManager.getStatus(jobId, maxLines, outputMode);
    if (!record) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return record;
  }

  if (method === "job.cancel") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    return jobManager.cancel(String(params.jobId || ""));
  }

  if (method === "job.send_input") {
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    return jobManager.sendInput(
      String(params.jobId || ""),
      typeof params.input === "string" ? params.input : "",
      {
        appendNewline: typeof params.appendNewline === "boolean" ? params.appendNewline : undefined,
        closeStdin: typeof params.closeStdin === "boolean" ? params.closeStdin : undefined
      }
    );
  }

  if (method === "job.list") {
    return { jobs: jobManager.listJobs(), lastAction: jobManager.getLastAction() };
  }

  const start = Date.now();
  const params =
    request.params && typeof request.params === "object"
      ? (request.params as Record<string, unknown>)
      : {};
  try {
    const result = await executeAction(method, request.params);
    jobManager.recordAction(method, extractSafeActionDetail(params), Date.now() - start, "completed");
    return result;
  } catch (error) {
    jobManager.recordAction(method, extractSafeActionDetail(params), Date.now() - start, "failed");
    throw error;
  }
}

function buildSupportDescriptor(): SupportDeviceDescriptor {
  const hostname = os.hostname();
  return {
    deviceId: sessionId || "support_pending",
    displayName: hostname,
    hostname,
    platform: process.platform,
    arch: process.arch,
    version,
    capabilities: [
      "system.info",
      "fs.list",
      "fs.read",
      "fs.read_range",
      "fs.search",
      "fs.patch",
      "fs.write",
      "shell.exec",
      "jobs.async",
      "visual.image",
      "visual.screenshot",
      "browser.cdp",
      "desktop.automation",
      "text.utf8-strict",
      "support.guest"
    ],
    isSupportGuest: true,
    supportMode: persistent ? "persistent" : "ephemeral",
    ...(sessionId ? { supportSessionId: sessionId } : {}),
    expiresAtMs,
    sessionType
  };
}

function scheduleReconnect(): void {
  if (stopping || selfDestructStarted) return;
  if (reconnectTimer) return;
  const delayMs = Math.min(MAX_RECONNECT_MS, INITIAL_RECONNECT_MS * 2 ** Math.min(reconnectAttempts, 6));
  reconnectAttempts += 1;
  console.warn(`[support-agent] reconnecting to ${wsUrl} in ${delayMs}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, delayMs);
}

function connect(): void {
  if (stopping || selfDestructStarted) return;

  const ws = new WebSocket(wsUrl, {
    handshakeTimeout: 15_000,
    perMessageDeflate: false,
    lookup: resilientLookup as any
  });
  activeSocket = ws;

  const liveness = new ConnectionLiveness(staleMs);
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let staleTimer: NodeJS.Timeout | undefined;

  const send = (message: SupportAgentToGateway) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  };

  const cleanupTimers = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (staleTimer) clearInterval(staleTimer);
  };

  ws.on("open", () => {
    liveness.received();
    const netSocket = (ws as any)._socket;
    if (netSocket && typeof netSocket.setKeepAlive === "function") {
      try {
        netSocket.setKeepAlive(true, 10_000);
      } catch {}
    }

    const hello: SupportAgentHello = {
      type: "hello",
      device: buildSupportDescriptor(),
      ...(supportToken ? { supportToken } : redeemToken ? { supportRedeemToken: redeemToken } : {})
    };
    send(hello);

    heartbeatTimer = setInterval(() => {
      send({ type: "heartbeat", at: Date.now() });
    }, heartbeatMs);

    staleTimer = setInterval(() => {
      if (liveness.isStale()) {
        console.warn(`[support-agent] connection stale (${wsUrl}); forcing reconnect`);
        ws.terminate();
      }
    }, Math.max(5_000, Math.floor(heartbeatMs / 2)));
  });

  ws.on("message", async raw => {
    liveness.received();

    let message: SupportGatewayMessage;
    try {
      message = JSON.parse(raw.toString()) as SupportGatewayMessage;
    } catch {
      return;
    }

    if (message.type === "heartbeat" || message.type === "hub") {
      return;
    }

    if (message.type === "paired") {
      const paired = message as SupportGatewayPaired;
      const incomingToken =
        (typeof paired.supportToken === "string" && paired.supportToken.trim()) ||
        (typeof paired.deviceToken === "string" && paired.deviceToken.trim()) ||
        "";
      if (incomingToken) {
        supportToken = incomingToken;
        redeemToken = undefined;
      }
      if (typeof paired.supportSessionId === "string" && paired.supportSessionId.trim()) {
        sessionId = paired.supportSessionId.trim();
      } else if (typeof paired.deviceId === "string" && paired.deviceId.trim()) {
        sessionId = paired.deviceId.trim();
      }
      if (typeof paired.persistent === "boolean") {
        persistent = paired.persistent;
      }
      if (typeof paired.expiresAtMs === "number" && Number.isFinite(paired.expiresAtMs)) {
        expiresAtMs = paired.expiresAtMs;
        scheduleExpiryTimer();
      } else if (paired.expiresAtMs === null) {
        expiresAtMs = null;
        scheduleExpiryTimer();
      }

      if (persistent) {
        try {
          await saveStateAtomic();
        } catch (err) {
          console.warn(
            "[support-agent] failed to persist support state:",
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      return;
    }

    if (message.type === "ready") {
      const ready = message as SupportGatewayReady;
      reconnectAttempts = 0;
      if (typeof ready.deviceId === "string" && ready.deviceId.trim() && !sessionId) {
        sessionId = ready.deviceId.trim();
      }
      writeSupportStatus("Online");
      console.log(
        `[support-agent] connected and ready: ${wsUrl} (session=${sessionId || "unknown"}, mode=${persistent ? "persistent" : "ephemeral"})`
      );
      return;
    }

    if (message.type === "request") {
      const request = message as SupportGatewayRequest;
      activeRequests += 1;
      try {
        const result = await handleRequest(request);
        send({
          type: "response",
          requestId: request.requestId,
          result
        });
      } catch (error) {
        send({
          type: "response",
          requestId: request.requestId,
          error: {
            message: error instanceof Error ? error.message : String(error)
          }
        });
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
      }
    }
  });

  ws.on("ping", data => {
    liveness.received();
    try {
      ws.pong(data);
    } catch {}
  });

  ws.on("pong", () => liveness.received());

  ws.on("error", error => {
    console.warn(`[support-agent] websocket error (${wsUrl}):`, error.message);
  });

  ws.on("close", (code, reason) => {
    cleanupTimers();
    if (activeSocket === ws) {
      activeSocket = null;
    }

    const reasonText = reason ? reason.toString() : "-";
    console.warn(`[support-agent] disconnected (${wsUrl}) code=${code} reason=${reasonText}`);

    if (code === 4000) {
      // Superseded by reconnect: exit cleanly WITHOUT reconnecting and WITHOUT self-destructing
      stopping = true;
      void Promise.allSettled([jobManager.cancelAll(), shutdownActions()]).finally(() => {
        process.exit(0);
      });
      return;
    }

    if (code === 4010) {
      void selfDestruct("support_session_revoked");
      return;
    }

    if (!stopping && !selfDestructStarted) {
      writeSupportStatus("Reconnecting...");
      scheduleReconnect();
    }
  });
}

async function shutdownGracefully(): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (expiryTimer) clearTimeout(expiryTimer);
  if (updateInitialTimer) clearTimeout(updateInitialTimer);
  if (updateIntervalTimer) clearInterval(updateIntervalTimer);
  if (activeSocket) {
    try {
      activeSocket.close(1001, "support agent shutdown");
    } catch {}
    activeSocket = null;
  }
  await Promise.allSettled([jobManager.cancelAll(), shutdownActions()]);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdownGracefully().finally(() => process.exit(0));
  });
}

async function run(): Promise<void> {
  await loadSavedState();

  if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
    await selfDestruct("support_session_expired");
    return;
  }

  scheduleExpiryTimer();
  startSupportAutoUpdater();
  connect();
}

run().catch(error => {
  console.error("[support-agent] fatal:", error);
  process.exitCode = 1;
});

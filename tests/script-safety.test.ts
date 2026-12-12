import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (relative: string) => readFileSync(path.resolve(relative), "utf8");

// A web call without a timeout hung the Windows updater for hours on 2026-11-03,
// and IgnoreNew + PT0S then blocked every later update run.
describe("background script safety", () => {
  it.each([
    "scripts/windows/update.ps1",
    "scripts/windows/sync-distribution.ps1",
    "scripts/windows/cloudflared-watchdog.ps1",
    "scripts/windows/ensure-cua-driver.ps1"
  ])("bounds every PowerShell web call in %s", file => {
    const calls = read(file).split(/\r?\n/).filter(line => /Invoke-(RestMethod|WebRequest)\b/.test(line));
    expect(calls.length).toBeGreaterThan(0);
    for (const line of calls) expect(line, line).toMatch(/-TimeoutSec\s+\d+/);
  });

  it.each([
    "scripts/macos/update.sh",
    "scripts/macos/sync-distribution.sh",
    "scripts/macos/ensure-cua-driver.sh"
  ])("bounds every curl in %s", file => {
    const source = read(file).replace(/\\\r?\n/g, " ");
    const calls = source.split(/\r?\n/).filter(line => /\bcurl\b/.test(line));
    expect(calls.length).toBeGreaterThan(0);
    for (const line of calls) expect(line, line).toMatch(/--max-time\s+\d+/);
  });

  it("gives periodic Windows tasks a finite execution limit", () => {
    const install = read("scripts/windows/install.ps1");
    expect(install).toMatch(/<ExecutionTimeLimit>\$ExecutionTimeLimit<\/ExecutionTimeLimit>/);
    expect(install).toMatch(/ExecutionTimeLimit = "PT30M"[\s\S]*Install-Task "NomsodMCP-Updater"/);
    expect(install).toMatch(/ExecutionTimeLimit = "PT10M"[\s\S]*Install-Task "NomsodMCP-Watchdog"/);
    const tunnel = read("scripts/windows/install-cloudflared-background.ps1");
    expect(tunnel).toMatch(/ExecutionTimeLimit = "PT5M"/);
  });

  it("pins the cloudflared metrics endpoint on both platforms", () => {
    expect(read("scripts/windows/install-cloudflared-background.ps1")).toMatch(/"--metrics",\s*\r?\n\s*\("127\.0\.0\.1:" \+ \$MetricsPort\)/);
    expect(read("scripts/macos/install-cloudflared-background.sh")).toMatch(/<string>--metrics<\/string>\s*\r?\n\s*<string>127\.0\.0\.1:\$METRICS_PORT<\/string>/);
  });

  it("defaults cloudflared metrics port away from 20241 to dedicated port 34106", () => {
    expect(read("src/supervisor/main.ts")).toMatch(/NOMSOD_CLOUDFLARED_METRICS_PORT\s*\|\|\s*34106/);
    expect(read("scripts/windows/install-cloudflared-background.ps1")).toMatch(/\$MetricsPort\s*=\s*"34106"/);
    expect(read("scripts/windows/cloudflared-watchdog.ps1")).toMatch(/\$metricsPort\s*=\s*"34106"/);
    expect(read("scripts/macos/install-cloudflared-background.sh")).toMatch(/METRICS_PORT=34106/);
    expect(read("scripts/bootstrap/windows.ps1")).toMatch(/NOMSOD_CLOUDFLARED_METRICS_PORT=34106/);
  });

  it("never restarts the tunnel from a public health probe", () => {
    const watchdog = read("scripts/windows/cloudflared-watchdog.ps1");
    expect(watchdog).not.toMatch(/mcp\.nomsod\.net/);
    expect(watchdog).not.toMatch(/NOMSOD_TUNNEL_HEALTH_URL/);
  });

  it("reclaims a stale macOS updater lock", () => {
    const update = read("scripts/macos/update.sh");
    expect(update).toMatch(/kill -0 "\$LOCK_PID"/);
    expect(update).toMatch(/echo \$\$ > "\$LOCK_DIR\/pid"/);
  });

  it("preserves macOS role app signatures across updates when Node is unchanged", () => {
    const install = read("scripts/macos/install.sh");
    expect(install).toMatch(/NODE_SHA=\$\(\/usr\/bin\/shasum -a 256 "\$NODE"/);
    expect(install).toMatch(/\/usr\/bin\/codesign --verify --deep --strict "\$APP"/);
    expect(install).not.toMatch(/<string>\$APP_VERSION<\/string>/);
  });

  it("stops lingering macOS processes after launchctl bootout to prevent EADDRINUSE loops", () => {
    const install = read("scripts/macos/install.sh");
    expect(install).toMatch(/stop_lingering_script "\$SCRIPT"/);
    expect(install).toMatch(/kill -TERM "\$PID"/);
    expect(install).toMatch(/kill -KILL "\$PID"/);
  });

  it("closes active sockets and bounds supervisor shutdown duration", () => {
    const sup = read("src/supervisor/main.ts");
    const helpers = read("src/supervisor/supervisor-helpers.ts");
    expect(sup).toMatch(/executeSupervisorShutdown\(/);
    expect(sup).toMatch(/servers:\s*\[publicServer,\s*controlServer\]/);
    expect(helpers).toMatch(/server\.closeAllConnections\?\.\(\)/);
    expect(helpers).toMatch(/forceExitTimer/);
  });

  it("exposes skip flags and best-effort Cua Driver wiring in install and update scripts", () => {
    expect(read("scripts/windows/install.ps1")).toMatch(/\[switch\]\$SkipCuaDriver/);
    expect(read("scripts/windows/install.ps1")).toMatch(/ensure-cua-driver\.ps1/);
    expect(read("scripts/windows/update.ps1")).toMatch(/\[switch\]\$SkipCuaDriver/);
    expect(read("scripts/macos/install.sh")).toMatch(/--skip-cua-driver\)/);
    expect(read("scripts/macos/install.sh")).toMatch(/ensure-cua-driver\.sh/);
    expect(read("scripts/macos/update.sh")).toMatch(/--skip-cua-driver\)/);
  });

  it("guards cloudflared installation behind Both/Supervisor mode on Windows and macOS", () => {
    const winInstall = read("scripts/windows/install.ps1");
    expect(winInstall).toMatch(/if \(\$Mode -in @\("Both", "Supervisor"\) -and \$tunnelId\)/);
    const macInstall = read("scripts/macos/install.sh");
    expect(macInstall).toMatch(/if \[ "\$MODE" = "both" \] \|\| \[ "\$MODE" = "supervisor" \]; then\s+if \[ -f "\$ROOT\/scripts\/macos\/install-cloudflared-background\.sh" \]/);
  });

  it("protects Windows npm commands from PowerShell 5.1 stderr ErrorRecord failures", () => {
    const winInstall = read("scripts/windows/install.ps1");
    expect(winInstall).toMatch(/\$ErrorActionPreference = "Continue"[\s\S]*& \$Npm (?:ci|install) --ignore-scripts --no-fund --no-audit[\s\S]*& \$Npm run build[\s\S]*finally/);
  });

  it("compiles Windows helper binaries to temp files and tolerates locked same-version helpers", () => {
    const buildControl = read("scripts/windows/build-control.ps1");
    expect(buildControl).toMatch(/\$tempPath = "\$TargetPath\.tmp\.\$PID\.exe"/);
    expect(buildControl).toMatch(/\$fullArgs = @\("\/out:\$tempPath"\) \+ @\(\$CscArgs\)/);
    expect(buildControl).toMatch(/Invoke-CscBuild -Label "Nomsod MCP Background"[\s\S]*-AllowLockedExisting/);
    expect(buildControl).toMatch(/Move-BinarySafe -SourcePath \$BackgroundOutFile -DestinationPath \$TunnelOutFile -Copy -AllowLockedExisting/);
  });

  it("skips disabled scheduled tasks in Windows watchdog.ps1", () => {
    const watchdog = read("scripts/windows/watchdog.ps1");
    expect(watchdog).toMatch(/function Test-TaskEnabled/);
    expect(watchdog).toMatch(/State -ne "Disabled"/);
    expect(watchdog).toMatch(/if \(Test-TaskEnabled \$supervisorTask\)/);
    expect(watchdog).toMatch(/if \(Test-TaskEnabled \$agentTask\)/);
  });
});

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeOpenSshPublicKey } from "../shared/ssh-mesh-types.js";
import {
  validateSshHost,
  validateSshPort,
  validateSshUsername,
  type SshTargetPlatform,
  type SshTargetProbeResult
} from "../shared/ssh-target-types.js";
import { applyFuzzyReplacement, assertSafeSystemWritePath } from "./file-safety-and-lint.js";

export interface SshTargetConnectionSpec {
  id: string;
  deviceId: string;
  host: string;
  port: number;
  username: string;
  platform: SshTargetPlatform;
  identityFile?: string;
}

export interface SshExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const DEFAULT_SSH_TIMEOUT_MS = 60_000;
const MAX_SSH_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHARS = 512_000;

function resolveIdentityFile(customPath?: string): string | undefined {
  if (customPath && customPath.trim()) {
    return customPath.trim();
  }
  const meshKey = path.join(os.homedir(), ".ssh", "nomsod_mesh_ed25519");
  if (existsSync(meshKey)) return meshKey;
  return undefined;
}

function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface SshStatResult {
  path: string;
  exists: boolean;
  type?: "symlink" | "directory" | "file" | "other";
  size?: number;
  mode?: string;
  isSymlink?: boolean;
  mtime?: string;
  birthtime?: string;
}

export function buildPosixStatCommand(targetPath: string): string {
  const q = shSingleQuote(targetPath);
  return (
    `p=${q}; ` +
    `if [ -L "$p" ] || [ -e "$p" ]; then ` +
    `if [ -L "$p" ]; then t=symlink; l=1; elif [ -d "$p" ]; then t=directory; l=0; elif [ -f "$p" ]; then t=file; l=0; else t=other; l=0; fi; ` +
    `m=$(stat -c '%s %a %Y' -- "$p" 2>/dev/null || stat -f '%z %Lp %m' -- "$p" 2>/dev/null || true); ` +
    `printf 'EXISTS %s %s %s\\n' "$t" "$l" "$m"; ` +
    `else printf 'MISSING\\n'; fi`
  );
}

export function parsePosixStatOutput(targetPath: string, stdout: string): SshStatResult {
  const line = stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
  if (line === "MISSING") {
    return { path: targetPath, exists: false };
  }
  const parts = line.split(/\s+/);
  const tag = parts[0];
  const rawType = parts[1];
  const rawLink = parts[2];
  if (
    tag !== "EXISTS" ||
    (rawType !== "symlink" && rawType !== "directory" && rawType !== "file" && rawType !== "other")
  ) {
    throw new Error(`Unexpected fs.stat output over SSH: ${line.slice(0, 120) || "<empty>"}`);
  }
  const result: SshStatResult = {
    path: targetPath,
    exists: true,
    type: rawType,
    isSymlink: rawLink === "1" || rawType === "symlink"
  };
  const rawSize = parts[3];
  const rawMode = parts[4];
  const rawMtime = parts[5];
  if (rawSize && /^\d+$/.test(rawSize)) {
    const size = Number(rawSize);
    if (Number.isSafeInteger(size)) result.size = size;
  }
  if (rawMode && /^[0-7]{1,6}$/.test(rawMode)) {
    result.mode = (Number.parseInt(rawMode, 8) & 0o777).toString(8).padStart(3, "0");
  }
  if (rawMtime && /^-?\d+$/.test(rawMtime)) {
    const epochSec = Number(rawMtime);
    if (Number.isFinite(epochSec)) {
      result.mtime = new Date(epochSec * 1000).toISOString();
    }
  }
  return result;
}

function psEncodedCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function runSshCommand(
  spec: SshTargetConnectionSpec,
  remoteCommand: string,
  options?: { stdin?: string; timeoutMs?: number }
): Promise<SshExecResult> {
  const host = validateSshHost(spec.host);
  const username = validateSshUsername(spec.username);
  const port = validateSshPort(spec.port);
  const timeoutMs = Math.min(
    Math.max(Number(options?.timeoutMs) || DEFAULT_SSH_TIMEOUT_MS, 2_000),
    MAX_SSH_TIMEOUT_MS
  );

  const args: string[] = [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-p", String(port)
  ];

  const keyFile = resolveIdentityFile(spec.identityFile);
  if (keyFile) {
    args.push("-i", keyFile);
  }

  args.push(`${username}@${host}`, remoteCommand);

  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const child = spawn("ssh", args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 2_000).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", chunk => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8");
    });
    child.on("error", err => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: err.message, timedOut });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr, timedOut });
    });

    if (typeof options?.stdin === "string") {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

async function probeSshTarget(
  spec: SshTargetConnectionSpec,
  viaNodeLabel: string
): Promise<SshTargetProbeResult> {
  const started = Date.now();
  // Works on both POSIX sh/bash and Windows cmd.exe/PowerShell
  const res = await runSshCommand(spec, "hostname && whoami", { timeoutMs: 15_000 });
  const latencyMs = Date.now() - started;

  if (res.timedOut || res.exitCode !== 0) {
    return {
      ok: false,
      id: spec.id,
      deviceId: spec.deviceId,
      viaNode: viaNodeLabel,
      latencyMs,
      error: (res.timedOut
        ? `SSH probe timed out after ${latencyMs}ms`
        : (res.stderr || res.stdout || `SSH exited with code ${res.exitCode}`)
      ).trim().slice(0, 400)
    };
  }

  const lines = res.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const remoteHostname = lines[0] || spec.host;
  const remoteUser = lines[1] || spec.username;
  const looksWindows = remoteUser.includes("\\");

  let platform: SshTargetPlatform = looksWindows ? "windows" : spec.platform;
  let remoteOs = looksWindows ? "Windows" : "POSIX";

  if (looksWindows) {
    const osRes = await runSshCommand(
      spec,
      `powershell -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_OperatingSystem).Caption"`,
      { timeoutMs: 10_000 }
    );
    if (osRes.exitCode === 0 && osRes.stdout.trim()) {
      remoteOs = osRes.stdout.trim();
    }
  } else {
    const unameRes = await runSshCommand(spec, "uname -s && uname -r -m", { timeoutMs: 10_000 });
    if (unameRes.exitCode === 0) {
      const u = unameRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const sys = (u[0] || "").toLowerCase();
      if (sys.includes("darwin")) platform = "macos";
      else if (sys.includes("linux")) platform = "linux";
      remoteOs = u.join(" ").trim() || "POSIX";
    }
  }

  return {
    ok: true,
    id: spec.id,
    deviceId: spec.deviceId,
    viaNode: viaNodeLabel,
    latencyMs,
    platform,
    remoteHostname,
    remoteOs,
    username: remoteUser
  };
}

function runWindowsPs(spec: SshTargetConnectionSpec, script: string, timeoutMs?: number): Promise<SshExecResult> {
  const fullScript = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n${script}`;
  const encoded = psEncodedCommand(fullScript);
  const cmdLine = `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded}`;
  // Windows OpenSSH default shell (cmd.exe) enforces an 8191-char command line limit.
  // Stream UTF-8 base64 over stdin when the command line would approach that ceiling.
  if (cmdLine.length > 7000) {
    const scriptB64 = Buffer.from(fullScript, "utf8").toString("base64");
    const stdinBootstrap = psEncodedCommand(
      "$b=[Console]::In.ReadToEnd().Trim(); if($b){ Invoke-Expression ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))) }"
    );
    return runSshCommand(
      spec,
      `powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${stdinBootstrap}`,
      { stdin: scriptB64, timeoutMs }
    );
  }
  return runSshCommand(spec, cmdLine, { timeoutMs });
}

export async function executeSshTargetRpc(
  spec: SshTargetConnectionSpec,
  method: string,
  params: Record<string, unknown> = {},
  viaNodeLabel = os.hostname(),
  timeoutMs?: number
): Promise<unknown> {
  if (method === "ssh.probe") {
    return probeSshTarget(spec, viaNodeLabel);
  }

  if (method === "agent.ping") {
    const pingTimeout = timeoutMs ?? 10_000;
    const res = await runSshCommand(spec, "echo nomsod-pong", { timeoutMs: pingTimeout });
    if (res.timedOut) {
      throw new Error(`SSH ping timed out after ${pingTimeout}ms`);
    }
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || `SSH ping exited with code ${res.exitCode}`).trim().slice(0, 400));
    }
    return {
      pong: true,
      agentTime: new Date().toISOString(),
      transport: "ssh",
      viaNode: viaNodeLabel
    };
  }

  const isWinTarget = spec.platform === "windows";

  if (method === "shell.exec") {
    const command = String(params.command || "");
    if (!command.trim()) throw new Error("command is required.");
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;
    const reqTimeout = typeof params.timeoutMs === "number" ? params.timeoutMs : timeoutMs;

    let res: SshExecResult;
    if (isWinTarget) {
      const script = cwd
        ? `Set-Location -LiteralPath '${cwd.replace(/'/g, "''")}'; ${command}`
        : command;
      res = await runWindowsPs(spec, script, reqTimeout);
    } else {
      const remoteCmd = cwd ? `cd ${shSingleQuote(cwd)} && ${command}` : command;
      res = await runSshCommand(spec, remoteCmd, { timeoutMs: reqTimeout });
    }
    if (res.timedOut) {
      throw new Error(`SSH command timed out after ${reqTimeout || DEFAULT_SSH_TIMEOUT_MS}ms`);
    }
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      shell: isWinTarget ? "ssh:powershell" : "ssh:sh",
      encoding: "utf-8"
    };
  }

  if (method === "system.info") {
    if (isWinTarget) {
      const script =
        `$os=Get-CimInstance Win32_OperatingSystem; $cs=Get-CimInstance Win32_ComputerSystem; ` +
        `@{ hostname=$env:COMPUTERNAME; platform='win32'; arch=$env:PROCESSOR_ARCHITECTURE; os=$os.Caption; version=$os.Version; totalMemMB=[math]::Round($cs.TotalPhysicalMemory/1MB); freeMemMB=[math]::Round($os.FreePhysicalMemory/1KB); user=$env:USERNAME; transport='ssh' } | ConvertTo-Json -Compress`;
      const res = await runWindowsPs(spec, script, 20_000);
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "system.info failed over SSH");
      return JSON.parse(res.stdout.trim());
    }
    const res = await runSshCommand(
      spec,
      `printf '{"hostname":"%s","platform":"%s","arch":"%s","release":"%s","user":"%s","transport":"ssh"}\\n' "$(hostname)" "$(uname -s | tr A-Z a-z)" "$(uname -m)" "$(uname -r)" "$(whoami)"`,
      { timeoutMs: 15_000 }
    );
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "system.info failed over SSH");
    return JSON.parse(res.stdout.trim());
  }

  if (method === "fs.list") {
    const dirPath = String(params.path || (isWinTarget ? "C:\\" : "."));
    const limit = typeof params.limit === "number" ? Math.min(Math.max(1, Math.trunc(params.limit)), 500) : 200;
    if (isWinTarget) {
      const script =
        `$items = Get-ChildItem -LiteralPath '${dirPath.replace(/'/g, "''")}' -Force -ErrorAction Stop | Select-Object -First ${limit} | ForEach-Object { @{ name=$_.Name; type=$(if($_.PSIsContainer){'directory'}else{'file'}); size=$(if($_.PSIsContainer){0}else{$_.Length}); modifiedAt=$_.LastWriteTimeUtc.ToString('o') } }; ` +
        `@{ path='${dirPath.replace(/'/g, "''")}'; entries=@($items) } | ConvertTo-Json -Depth 4 -Compress`;
      const res = await runWindowsPs(spec, script, 20_000);
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.list failed over SSH");
      return JSON.parse(res.stdout.trim());
    }
    const res = await runSshCommand(
      spec,
      `ls -la ${shSingleQuote(dirPath)} | head -n ${limit + 3}`,
      { timeoutMs: 15_000 }
    );
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.list failed over SSH");
    return { path: dirPath, rawListing: res.stdout };
  }

  if (method === "fs.read" || method === "fs.read_range") {
    const filePath = String(params.path || "");
    if (!filePath) throw new Error("path is required.");
    let content: string;
    if (isWinTarget) {
      const script = `[Convert]::ToBase64String([System.IO.File]::ReadAllBytes('${filePath.replace(/'/g, "''")}'))`;
      const res = await runWindowsPs(spec, script, 30_000);
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.read failed over SSH");
      content = Buffer.from(res.stdout.trim(), "base64").toString("utf8");
    } else {
      const res = await runSshCommand(spec, `base64 ${shSingleQuote(filePath)}`, { timeoutMs: 30_000 });
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.read failed over SSH");
      content = Buffer.from(res.stdout.replace(/\s+/g, ""), "base64").toString("utf8");
    }
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    if (method === "fs.read_range") {
      const allLines = content.split(/\r?\n/);
      const startLine = Math.max(1, Math.trunc(Number(params.startLine) || 1));
      const maxLines = Math.min(500, Math.max(1, Math.trunc(Number(params.maxLines) || 200)));
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
      return {
        path: filePath,
        encoding: "utf-8",
        sha256,
        totalLines: allLines.length,
        startLine,
        endLine: startLine + slice.length - 1,
        linesReturned: slice.length,
        complete: startLine - 1 + slice.length >= allLines.length,
        lines: slice.map((text, idx) => ({ line: startLine + idx, text }))
      };
    }
    return {
      path: filePath,
      encoding: "utf-8",
      sha256,
      bytes: Buffer.byteLength(content, "utf8"),
      content
    };
  }

  if (method === "fs.write") {
    const filePath = String(params.path || "");
    const content = typeof params.content === "string" ? params.content : "";
    if (!filePath) throw new Error("path is required.");
    assertSafeSystemWritePath(filePath);
    const expectedSha256 = typeof params.expectedSha256 === "string" ? params.expectedSha256 : undefined;
    if (expectedSha256) {
      const current = (await executeSshTargetRpc(spec, "fs.read", { path: filePath }, viaNodeLabel)) as { sha256: string };
      if (current.sha256 !== expectedSha256) {
        throw new Error(`SHA-256 mismatch for ${filePath}: expected ${expectedSha256}, got ${current.sha256}`);
      }
    }
    const b64 = Buffer.from(content, "utf8").toString("base64");
    if (isWinTarget) {
      const escaped = filePath.replace(/'/g, "''");
      const script =
        `$p='${escaped}'; $dir=Split-Path -Parent $p; if($dir){New-Item -ItemType Directory -Force -Path $dir | Out-Null}; ` +
        `[System.IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${b64}'))`;
      const res = await runWindowsPs(spec, script, 30_000);
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.write failed over SSH");
    } else {
      const res = await runSshCommand(
        spec,
        `mkdir -p "$(dirname ${shSingleQuote(filePath)})" && base64 -d > ${shSingleQuote(filePath)}`,
        { stdin: b64, timeoutMs: 30_000 }
      );
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.write failed over SSH");
    }
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    return { path: filePath, bytesWritten: Buffer.byteLength(content, "utf8"), sha256 };
  }

  if (method === "fs.patch") {
    const filePath = String(params.path || "");
    const expectedSha256 = String(params.expectedSha256 || "");
    const replacements = Array.isArray(params.replacements) ? params.replacements : [];
    const fuzzyMatch = Boolean(params.fuzzyMatch);
    if (!filePath || !expectedSha256) throw new Error("path and expectedSha256 are required.");
    assertSafeSystemWritePath(filePath);

    const current = (await executeSshTargetRpc(spec, "fs.read", { path: filePath }, viaNodeLabel)) as {
      content: string;
      sha256: string;
    };
    if (current.sha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${filePath}: expected ${expectedSha256}, got ${current.sha256}`);
    }
    let updated = current.content;
    let applied = 0;
    for (const rep of replacements as Array<{ oldText: string; newText: string; expectedOccurrences?: number }>) {
      const expected = typeof rep.expectedOccurrences === "number" ? rep.expectedOccurrences : 1;
      if (fuzzyMatch) {
        const res = applyFuzzyReplacement(updated, rep.oldText, rep.newText, expected);
        if (!res) {
          throw new Error(`Replacement text not found (expected ${expected} occurrence(s)) in ${filePath}`);
        }
        updated = res.content;
        applied += res.actualOccurrences;
      } else {
        const count = updated.split(rep.oldText).length - 1;
        if (count !== expected) {
          throw new Error(`Expected ${expected} occurrence(s) in ${filePath}, found ${count}`);
        }
        updated = updated.split(rep.oldText).join(rep.newText);
        applied += count;
      }
    }
    const written = (await executeSshTargetRpc(spec, "fs.write", { path: filePath, content: updated }, viaNodeLabel)) as {
      bytesWritten: number;
      sha256: string;
    };
    return { path: filePath, bytesWritten: written.bytesWritten, sha256: written.sha256, replacementsApplied: applied };
  }

  if (method === "fs.stat" || method === "fs.info") {
    const targetPath = String(params.path || "");
    if (!targetPath) throw new Error("path is required.");
    if (isWinTarget) {
      const escaped = targetPath.replace(/'/g, "''");
      const script =
        `$p='${escaped}'; if(Test-Path -LiteralPath $p){ $i=Get-Item -LiteralPath $p -Force; $isLink=[bool]($i.Attributes -band [IO.FileAttributes]::ReparsePoint); $t=if($isLink){'symlink'}elseif($i.PSIsContainer){'directory'}else{'file'}; @{ exists=$true; path=$p; type=$t; size=$(if($i.PSIsContainer){0}else{$i.Length}); isSymlink=$isLink; mtime=$i.LastWriteTimeUtc.ToString('o'); birthtime=$i.CreationTimeUtc.ToString('o') } | ConvertTo-Json -Compress } else { @{ exists=$false; path=$p } | ConvertTo-Json -Compress }`;
      const res = await runWindowsPs(spec, script, 15_000);
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || `${method} failed over SSH`);
      return JSON.parse(res.stdout.trim());
    }
    const res = await runSshCommand(spec, buildPosixStatCommand(targetPath), { timeoutMs: 15_000 });
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || `${method} failed over SSH`);
    return parsePosixStatOutput(targetPath, res.stdout);
  }

  if (method === "fs.mkdir") {
    const dirPath = String(params.path || "");
    if (!dirPath) throw new Error("path is required.");
    assertSafeSystemWritePath(dirPath);
    const res = isWinTarget
      ? await runWindowsPs(spec, `New-Item -ItemType Directory -Force -Path '${dirPath.replace(/'/g, "''")}' | Out-Null`, 15_000)
      : await runSshCommand(spec, `mkdir -p ${shSingleQuote(dirPath)}`, { timeoutMs: 15_000 });
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.mkdir failed over SSH");
    return { ok: true, path: dirPath };
  }

  if (method === "fs.move") {
    const src = String(params.sourcePath || params.from || "");
    const dst = String(params.destinationPath || params.to || "");
    if (!src || !dst) throw new Error("sourcePath and destinationPath are required.");
    assertSafeSystemWritePath(src);
    assertSafeSystemWritePath(dst);
    const overwrite = params.overwrite === true;
    let res: SshExecResult;
    if (isWinTarget) {
      const escSrc = src.replace(/'/g, "''");
      const escDst = dst.replace(/'/g, "''");
      const script = overwrite
        ? `Move-Item -LiteralPath '${escSrc}' -Destination '${escDst}' -Force`
        : `if (Test-Path -LiteralPath '${escDst}') { [Console]::Error.WriteLine('Destination already exists'); exit 1 }; Move-Item -LiteralPath '${escSrc}' -Destination '${escDst}'`;
      res = await runWindowsPs(spec, script, 15_000);
    } else {
      const qSrc = shSingleQuote(src);
      const qDst = shSingleQuote(dst);
      const cmd = overwrite
        ? `mv -f ${qSrc} ${qDst}`
        : `if [ -e ${qDst} ] || [ -L ${qDst} ]; then echo 'Destination already exists' >&2; exit 1; fi; mv ${qSrc} ${qDst}`;
      res = await runSshCommand(spec, cmd, { timeoutMs: 15_000 });
    }
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "fs.move failed over SSH");
    return { ok: true, sourcePath: src, destinationPath: dst };
  }

  if (method === "system.processes") {
    const limit = typeof params.limit === "number" ? Math.min(Math.max(1, Math.trunc(params.limit)), 100) : 25;
    if (isWinTarget) {
      const script = `Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First ${limit} | ForEach-Object { @{ pid=$_.Id; name=$_.ProcessName; memoryMB=[math]::Round($_.WorkingSet64/1MB,1) } } | ConvertTo-Json -Compress`;
      const res = await runWindowsPs(spec, script, 15_000);
      if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "system.processes failed over SSH");
      return { processes: JSON.parse(res.stdout.trim()) };
    }
    const res = await runSshCommand(spec, `ps aux | head -n ${limit + 1}`, { timeoutMs: 15_000 });
    if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || "system.processes failed over SSH");
    return { rawProcesses: res.stdout };
  }

  if (method === "ssh.sync_keys") {
    const rawActive = Array.isArray(params.activeKeys) ? params.activeKeys : [];
    const rawRevoked = Array.isArray(params.revokedKeys) ? params.revokedKeys : [];
    const activeByBody = new Map<string, string>();
    for (const raw of rawActive) {
      if (typeof raw !== "string") continue;
      const full = normalizeOpenSshPublicKey(raw, true);
      const body = normalizeOpenSshPublicKey(raw, false);
      if (full && body && !activeByBody.has(body)) {
        activeByBody.set(body, full);
      }
    }
    const activeKeys = Array.from(activeByBody.values());
    const activeBodies = new Set(activeByBody.keys());
    const revokedBodies = new Set<string>();
    for (const raw of rawRevoked) {
      if (typeof raw !== "string") continue;
      const body = normalizeOpenSshPublicKey(raw, false);
      if (body && !activeBodies.has(body)) {
        revokedBodies.add(body);
      }
    }

    if (activeKeys.length === 0) {
      throw new Error("Refusing to sync empty activeKeys list to SSH target.");
    }

    const payloadB64 = Buffer.from(
      JSON.stringify({
        activeKeys,
        revokedBodies: Array.from(revokedBodies)
      }),
      "utf8"
    ).toString("base64");

    if (isWinTarget) {
      const script = [
        `$payload = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json`,
        `$active = @($payload.activeKeys)`,
        `$revoked = @($payload.revokedBodies)`,
        `$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`,
        `$targetFile = if ($isAdmin) { 'C:\\ProgramData\\ssh\\administrators_authorized_keys' } else { Join-Path (Join-Path $env:USERPROFILE '.ssh') 'authorized_keys' }`,
        `$dir = Split-Path -Parent $targetFile`,
        `if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }`,
        `$existed = Test-Path -LiteralPath $targetFile`,
        `$curLines = if ($existed) { [System.IO.File]::ReadAllLines($targetFile, [System.Text.Encoding]::UTF8) } else { @() }`,
        `$kept = New-Object System.Collections.Generic.List[string]`,
        `$seenBodies = New-Object 'System.Collections.Generic.HashSet[string]'`,
        `$removed = 0`,
        `foreach ($line in $curLines) {`,
        `  if (-not $line) { continue }`,
        `  $t = $line.Trim()`,
        `  if (-not $t) { continue }`,
        `  $parts = $t -split '\\s+'`,
        `  $body = if ($parts.Length -ge 2) { $parts[0] + ' ' + $parts[1] } else { '' }`,
        `  if ($body -and ($revoked -ccontains $body)) { $removed++; continue }`,
        `  if ($body) { [void]$seenBodies.Add($body) }`,
        `  $kept.Add($t)`,
        `}`,
        `$added = 0`,
        `foreach ($k in $active) {`,
        `  $parts = $k.Trim() -split '\\s+'`,
        `  $body = if ($parts.Length -ge 2) { $parts[0] + ' ' + $parts[1] } else { '' }`,
        `  if ($body -and (-not $seenBodies.Contains($body))) {`,
        `    $kept.Add($k.Trim())`,
        `    [void]$seenBodies.Add($body)`,
        `    $added++`,
        `  }`,
        `}`,
        `if ($added -gt 0 -or $removed -gt 0 -or (-not $existed)) {`,
        `  $outText = ($kept -join "\`n") + "\`n"`,
        `  $tmpFile = "$targetFile.$PID.tmp"`,
        `  [System.IO.File]::WriteAllText($tmpFile, $outText, (New-Object System.Text.UTF8Encoding($false)))`,
        `  Move-Item -LiteralPath $tmpFile -Destination $targetFile -Force`,
        `  if ($isAdmin) { & icacls $targetFile /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null; if ($LASTEXITCODE -ne 0) { throw "icacls failed ($LASTEXITCODE)" } }`,
        `}`,
        `@{ ok = $true; added = $added; removed = $removed; totalClusterKeys = $active.Count; filePath = $targetFile } | ConvertTo-Json -Compress`
      ].join("; ");
      const res = await runWindowsPs(spec, script, 25_000);
      if (res.timedOut) {
        throw new Error("SSH key sync timed out on Windows target");
      }
      if (res.exitCode !== 0) {
        throw new Error(res.stderr || res.stdout || "ssh.sync_keys failed on Windows target");
      }
      return { ...JSON.parse(res.stdout.trim()), viaNode: viaNodeLabel };
    }

    // POSIX (Linux / macOS): read existing ~/.ssh/authorized_keys, merge in Node, write atomically via base64
    const readRes = await runSshCommand(
      spec,
      `mkdir -p ~/.ssh && chmod 700 ~/.ssh && if [ -f ~/.ssh/authorized_keys ]; then base64 ~/.ssh/authorized_keys | tr -d '\\r\\n'; fi`,
      { timeoutMs: 15_000 }
    );
    if (readRes.timedOut) {
      throw new Error("SSH key sync timed out reading remote ~/.ssh/authorized_keys");
    }
    if (readRes.exitCode !== 0) {
      throw new Error(readRes.stderr || readRes.stdout || "Failed to read remote ~/.ssh/authorized_keys");
    }
    const existingRaw = readRes.stdout.trim()
      ? Buffer.from(readRes.stdout.trim(), "base64").toString("utf8")
      : "";
    const kept: string[] = [];
    const seenBodies = new Set<string>();
    let removed = 0;
    for (const rawLine of existingRaw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      const body = parts.length >= 2 ? `${parts[0]} ${parts[1]}` : "";
      if (body && revokedBodies.has(body)) {
        removed++;
        continue;
      }
      if (body) seenBodies.add(body);
      kept.push(line);
    }
    let added = 0;
    for (const k of activeKeys) {
      const parts = k.split(/\s+/);
      const body = parts.length >= 2 ? `${parts[0]} ${parts[1]}` : "";
      if (body && !seenBodies.has(body)) {
        kept.push(k);
        seenBodies.add(body);
        added++;
      }
    }
    if (added > 0 || removed > 0 || !existingRaw) {
      const nextB64 = Buffer.from(`${kept.join("\n")}\n`, "utf8").toString("base64");
      const writeRes = await runSshCommand(
        spec,
        `tmp=~/.ssh/authorized_keys.nomsod.$$.tmp && base64 -d > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" ~/.ssh/authorized_keys`,
        { stdin: nextB64, timeoutMs: 20_000 }
      );
      if (writeRes.timedOut) {
        throw new Error("SSH key sync timed out writing remote ~/.ssh/authorized_keys");
      }
      if (writeRes.exitCode !== 0) {
        throw new Error(writeRes.stderr || writeRes.stdout || "Failed to update remote ~/.ssh/authorized_keys");
      }
    }
    return {
      ok: true,
      added,
      removed,
      totalClusterKeys: activeKeys.length,
      filePath: "~/.ssh/authorized_keys",
      viaNode: viaNodeLabel
    };
  }

  throw new Error(
    `Method "${method}" is not supported on agentless SSH target "${spec.deviceId}". Supported: execute_command, filesystem read/write/patch/list/info/mkdir/move, get_system_info, list_processes.`
  );
}

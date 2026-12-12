#!/usr/bin/env node
/**
 * Cross-platform parallel SSH Mesh dev-repo sync (`npm run sync:repos`).
 * Runs `git pull --ff-only origin main` concurrently across registered SSH Mesh
 * peer nodes (Windows, macOS, Linux) that have opted in via NOMSOD_DEV_REPO_DIR.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

export function resolveRuntimeRoot(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (env.NOMSOD_RUNTIME_ROOT && env.NOMSOD_RUNTIME_ROOT.trim()) {
    return env.NOMSOD_RUNTIME_ROOT.trim();
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return path.join(localAppData, "Nomsod MCP");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Nomsod MCP");
  }
  return path.join(homeDir, ".local", "share", "nomsod-mcp");
}

export function selectPeerTargets(mesh, options = {}) {
  const aliasesFilter = Array.isArray(options.aliases) ? options.aliases.filter(Boolean) : [];
  const includeLocal = Boolean(options.includeLocal);
  const normHost = h => String(h || "").trim().toLowerCase().replace(/\.local$/, "");
  const localHost = normHost(options.localHostname || os.hostname() || "");
  const seen = new Map();

  const nodes = mesh && typeof mesh === "object" && mesh.nodes && typeof mesh.nodes === "object" ? mesh.nodes : {};
  for (const node of Object.values(nodes)) {
    if (!node || typeof node !== "object" || !node.alias) continue;
    const alias = String(node.alias).trim();
    if (!alias) continue;
    if (aliasesFilter.length > 0 && !aliasesFilter.includes(alias)) continue;
    const hostname = normHost(node.hostname);
    if (!includeLocal && localHost && hostname === localHost) continue;

    const existing = seen.get(alias);
    if (!existing || Number(node.updatedAtMs || 0) > Number(existing.updatedAtMs || 0)) {
      seen.set(alias, {
        alias,
        displayName: String(node.displayName || alias),
        hostname: String(node.hostname || ""),
        platform: String(node.platform || "linux"),
        updatedAtMs: Number(node.updatedAtMs || 0)
      });
    }
  }

  return [...seen.values()].sort((a, b) => a.alias.localeCompare(b.alias));
}

const POSIX_REMOTE_SCRIPT = [
  'export GIT_TERMINAL_PROMPT=0',
  'ENV_FILE="$HOME/Library/Application Support/Nomsod MCP/.env"',
  '[ -f "$ENV_FILE" ] || ENV_FILE="$HOME/.local/share/nomsod-mcp/.env"',
  'if [ ! -f "$ENV_FILE" ]; then echo "STATUS=skipped:no-env"; exit 0; fi',
  'REPO_DIR=$(sed -n \'s/^[[:space:]]*NOMSOD_DEV_REPO_DIR[[:space:]]*=[[:space:]]*//p\' "$ENV_FILE" | tail -n 1 | tr -d \'\\r\' | sed -e \'s/^[[:space:]]*//\' -e \'s/[[:space:]]*$//\' -e \'s/^"\\(.*\\)"$/\\1/\' -e "s/^\'\\(.*\\)\'$/\\1/")',
  'if [ -z "$REPO_DIR" ]; then echo "STATUS=skipped:no-repo-configured"; exit 0; fi',
  'if [ ! -d "$REPO_DIR/.git" ]; then echo "STATUS=skipped:missing-git-dir REPO=$REPO_DIR"; exit 0; fi',
  'BRANCH=$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)',
  'if [ "$BRANCH" != "main" ]; then echo "STATUS=skipped:branch=$BRANCH REPO=$REPO_DIR"; exit 0; fi',
  'DIRTY=$(git -C "$REPO_DIR" status --porcelain 2>/dev/null || true)',
  'if [ -n "$DIRTY" ]; then echo "STATUS=skipped:dirty REPO=$REPO_DIR"; exit 0; fi',
  'BEFORE=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || true)',
  'if ! git -C "$REPO_DIR" fetch --prune origin >/dev/null 2>&1; then echo "STATUS=error:fetch-failed REPO=$REPO_DIR"; exit 0; fi',
  'if ! git -C "$REPO_DIR" pull --ff-only origin main >/dev/null 2>&1; then echo "STATUS=skipped:cannot-ff REPO=$REPO_DIR"; exit 0; fi',
  'AFTER=$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || true)',
  'if [ "$AFTER" = "$BEFORE" ]; then',
  '  echo "STATUS=up-to-date SHA=$AFTER REPO=$REPO_DIR"',
  'else',
  '  echo "STATUS=synced FROM=$BEFORE TO=$AFTER REPO=$REPO_DIR"',
  'fi'
].join("\n");

const WIN_REMOTE_SCRIPT = [
  "$env:GIT_TERMINAL_PROMPT = '0'",
  "$envFile = Join-Path $env:LOCALAPPDATA 'Nomsod MCP\\.env'",
  "if (-not (Test-Path $envFile)) { Write-Output 'STATUS=skipped:no-env'; exit 0 }",
  "$repoDir = ''",
  "foreach ($line in [IO.File]::ReadAllLines($envFile)) {",
  "  if ($line -match '^\\s*NOMSOD_DEV_REPO_DIR\\s*=\\s*(.+?)\\s*$') {",
  "    $repoDir = $Matches[1].Trim().Trim('\"').Trim(\"'\")",
  "    break",
  "  }",
  "}",
  "if (-not $repoDir) { Write-Output 'STATUS=skipped:no-repo-configured'; exit 0 }",
  "if (-not (Test-Path (Join-Path $repoDir '.git'))) { Write-Output \"STATUS=skipped:missing-git-dir REPO=$repoDir\"; exit 0 }",
  "$branch = (& git -C $repoDir rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()",
  "if ($branch -ne 'main') { Write-Output \"STATUS=skipped:branch=$branch REPO=$repoDir\"; exit 0 }",
  "$dirty = (& git -C $repoDir status --porcelain 2>$null | Out-String).Trim()",
  "if ($dirty) { Write-Output \"STATUS=skipped:dirty REPO=$repoDir\"; exit 0 }",
  "$before = (& git -C $repoDir rev-parse --short HEAD 2>$null | Out-String).Trim()",
  "& git -C $repoDir fetch --prune origin 1>$null 2>$null",
  "if ($LASTEXITCODE -ne 0) { Write-Output \"STATUS=error:fetch-failed REPO=$repoDir\"; exit 0 }",
  "& git -C $repoDir pull --ff-only origin main 1>$null 2>$null",
  "if ($LASTEXITCODE -ne 0) { Write-Output \"STATUS=skipped:cannot-ff REPO=$repoDir\"; exit 0 }",
  "$after = (& git -C $repoDir rev-parse --short HEAD 2>$null | Out-String).Trim()",
  "if ($after -eq $before) {",
  "  Write-Output \"STATUS=up-to-date SHA=$after REPO=$repoDir\"",
  "} else {",
  "  Write-Output \"STATUS=synced FROM=$before TO=$after REPO=$repoDir\"",
  "}"
].join("\n");

export function buildSshArgs(target, connectTimeoutSeconds = 5) {
  const timeout = Math.max(1, Math.min(60, Number(connectTimeoutSeconds) || 5));
  const baseArgs = ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${timeout}`, target.alias];
  if (target.platform === "win32") {
    const encoded = Buffer.from(WIN_REMOTE_SCRIPT, "utf16le").toString("base64");
    return [...baseArgs, `powershell -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`];
  }
  const encoded = Buffer.from(POSIX_REMOTE_SCRIPT, "utf8").toString("base64");
  return [...baseArgs, `printf '%s' '${encoded}' | (base64 -d 2>/dev/null || base64 -D) | /bin/sh`];
}

export function parseRemoteStatusOutput(stdout, stderr, exitCode) {
  const combined = `${stdout || ""}\n${stderr || ""}`.trim();
  const lines = combined.split(/\r?\n/);
  let statusLine = null;
  for (const line of lines) {
    if (line.startsWith("STATUS=")) statusLine = line.slice("STATUS=".length).trim();
  }
  if (!statusLine) {
    if (exitCode !== 0) {
      return { status: "unreachable", detail: `unreachable (exit=${exitCode})` };
    }
    return { status: "unknown", detail: combined.slice(0, 200) || "empty output" };
  }
  const firstToken = statusLine.split(/\s+/)[0] || "unknown";
  const statusKind = firstToken.split(":")[0] || "unknown";
  return { status: statusKind, detail: statusLine };
}

function defaultSshRunner(args, timeoutMs) {
  return new Promise(resolve => {
    execFile("ssh", args, { timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code =
        err && typeof err.code === "number"
          ? err.code
          : err
            ? 255
            : 0;
      resolve({ exitCode: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export async function syncClusterRepos(options = {}) {
  const runtimeRoot = options.runtimeRoot || resolveRuntimeRoot();
  const meshPath = options.meshPath || path.join(runtimeRoot, "data", "ssh-mesh.json");
  const connectTimeoutSeconds = Number(options.connectTimeoutSeconds || 5);
  const sshRunner = options.sshRunner || defaultSshRunner;

  let mesh = null;
  if (options.mesh) {
    mesh = options.mesh;
  } else if (existsSync(meshPath)) {
    try {
      mesh = JSON.parse(readFileSync(meshPath, "utf8"));
    } catch (err) {
      return {
        ok: false,
        error: `Failed to parse ssh-mesh.json: ${err instanceof Error ? err.message : String(err)}`,
        results: []
      };
    }
  }

  const targets = selectPeerTargets(mesh, {
    aliases: options.aliases,
    includeLocal: options.includeLocal,
    localHostname: options.localHostname
  });

  if (targets.length === 0) {
    return { ok: true, results: [] };
  }

  const commandTimeoutMs = Math.max(15_000, (connectTimeoutSeconds + 25) * 1000);
  const settled = await Promise.allSettled(
    targets.map(async target => {
      const args = buildSshArgs(target, connectTimeoutSeconds);
      const res = await sshRunner(args, commandTimeoutMs, target);
      const parsed = parseRemoteStatusOutput(res.stdout, res.stderr, res.exitCode);
      return {
        node: target.displayName,
        alias: target.alias,
        platform: target.platform,
        status: parsed.status,
        detail: parsed.detail
      };
    })
  );

  const results = settled.map((item, idx) => {
    if (item.status === "fulfilled") return item.value;
    const t = targets[idx];
    return {
      node: t.displayName,
      alias: t.alias,
      platform: t.platform,
      status: "error",
      detail: item.reason instanceof Error ? item.reason.message : String(item.reason)
    };
  });

  const hasError = results.some(r => r.status === "error");
  return { ok: !hasError, results };
}

function parseCliArgs(argv) {
  const opts = {
    json: false,
    includeLocal: false,
    aliases: [],
    connectTimeoutSeconds: 5,
    runtimeRoot: undefined
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--include-local") opts.includeLocal = true;
    else if (arg === "--runtime-root" && argv[i + 1]) opts.runtimeRoot = argv[++i];
    else if (arg === "--alias" && argv[i + 1]) opts.aliases.push(argv[++i]);
    else if (arg === "--timeout" && argv[i + 1]) opts.connectTimeoutSeconds = Number(argv[++i]) || 5;
  }
  return opts;
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  const norm = p => {
    let r = path.resolve(p);
    try { r = realpathSync(r); } catch { /* ignore */ }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(process.argv[1]) === norm(__filename);
}

if (isDirectCliRun()) {
  const cli = parseCliArgs(process.argv.slice(2));
  const out = await syncClusterRepos(cli);
  if (cli.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  } else if (out.results.length === 0) {
    process.stdout.write("No SSH Mesh peer nodes found to sync.\n");
  } else {
    const pad = (s, w) => String(s).padEnd(w);
    process.stdout.write(`${pad("Node", 14)} ${pad("Alias", 16)} ${pad("Platform", 10)} Result\n`);
    process.stdout.write(`${pad("----", 14)} ${pad("-----", 16)} ${pad("--------", 10)} ------\n`);
    for (const r of out.results) {
      process.stdout.write(`${pad(r.node, 14)} ${pad(r.alias, 16)} ${pad(r.platform, 10)} ${r.detail}\n`);
    }
  }
  process.exitCode = out.ok ? 0 : 1;
}

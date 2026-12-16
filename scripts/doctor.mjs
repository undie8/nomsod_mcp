#!/usr/bin/env node
/**
 * Nomsod MCP Cross-Platform Preflight Doctor (`npm run doctor`).
 * Verifies version parity, Node.js engine, build artifacts, .env coverage,
 * optional NOMSOD_DEV_REPO_DIR state, and local Supervisor/Guardian health.
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export function resolveDefaultRuntimeRoot(platform = process.platform, env = process.env, homeDir = os.homedir()) {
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

export function parseDotEnvKeys(content) {
  const keys = new Map();
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) keys.set(key, val);
  }
  return keys;
}

function runGit(args, cwd) {
  return new Promise(resolve => {
    execFile("git", args, { cwd, timeout: 10_000, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? "").trim(),
        stderr: String(stderr ?? "").trim()
      });
    });
  });
}

async function probeLocalHealth(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 200) };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDoctor(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const runtimeRoot = options.runtimeRoot || resolveDefaultRuntimeRoot();
  const offline = Boolean(options.offline);
  const checks = [];

  const push = (id, status, message) => {
    checks.push({ id, status, message });
  };

  // 1. Node.js engine version
  const nodeMajor = Number(String(process.versions.node).split(".")[0] || 0);
  if (nodeMajor >= 22) {
    push("node-version", "pass", `Node.js v${process.versions.node} (>= 22 required)`);
  } else {
    push("node-version", "fail", `Node.js v${process.versions.node} is below required >= 22.0.0`);
  }

  // 2. Version parity: VERSION == package.json == package-lock.json == Cargo.toml == Cargo.lock
  try {
    const verFile = readFileSync(path.join(repoRoot, "VERSION"), "utf8").trim();
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const lockPath = path.join(repoRoot, "package-lock.json");
    const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : null;
    const cargoPath = path.join(repoRoot, "native", "nomsod-native", "Cargo.toml");
    const hasCargoToml = existsSync(cargoPath);
    const cargoMatch = hasCargoToml
      ? readFileSync(cargoPath, "utf8").match(/^\s*version\s*=\s*"([^"]+)"/m)
      : null;
    const cargoLockPath = path.join(repoRoot, "native", "nomsod-native", "Cargo.lock");
    const hasCargoLock = existsSync(cargoLockPath);
    const cargoLockMatch = hasCargoLock
      ? readFileSync(cargoLockPath, "utf8").match(/name\s*=\s*"nomsod-native"\r?\nversion\s*=\s*"([^"]+)"/)
      : null;
    const captureCargoPath = path.join(repoRoot, "native", "nomsod-capture", "Cargo.toml");
    const hasCaptureCargoToml = existsSync(captureCargoPath);
    const captureCargoMatch = hasCaptureCargoToml
      ? readFileSync(captureCargoPath, "utf8").match(/^\s*version\s*=\s*"([^"]+)"/m)
      : null;
    const captureCargoLockPath = path.join(repoRoot, "native", "nomsod-capture", "Cargo.lock");
    const hasCaptureCargoLock = existsSync(captureCargoLockPath);
    const captureCargoLockMatch = hasCaptureCargoLock
      ? readFileSync(captureCargoLockPath, "utf8").match(/name\s*=\s*"nomsod-capture"\r?\nversion\s*=\s*"([^"]+)"/)
      : null;
    const pkgVer = String(pkg.version || "").trim();
    const lockVer = lock ? String(lock.version || "").trim() : verFile;
    const lockRootVer = lock?.packages?.[""]?.version ? String(lock.packages[""].version).trim() : lockVer;
    const cargoVer = hasCargoToml ? (cargoMatch ? cargoMatch[1].trim() : "") : verFile;
    const cargoLockVer = hasCargoLock ? (cargoLockMatch ? cargoLockMatch[1].trim() : "") : verFile;
    const captureCargoVer = hasCaptureCargoToml ? (captureCargoMatch ? captureCargoMatch[1].trim() : "") : verFile;
    const captureCargoLockVer = hasCaptureCargoLock
      ? (captureCargoLockMatch ? captureCargoLockMatch[1].trim() : "")
      : verFile;

    if (
      verFile &&
      verFile === pkgVer &&
      verFile === lockVer &&
      verFile === lockRootVer &&
      verFile === cargoVer &&
      verFile === cargoLockVer &&
      verFile === captureCargoVer &&
      verFile === captureCargoLockVer
    ) {
      push(
        "version-parity",
        "pass",
        `VERSION, package.json, package-lock.json, and Rust Cargo manifests/locks all match (${verFile})`
      );
    } else {
      push(
        "version-parity",
        "fail",
        `Version mismatch: VERSION=${verFile}, package.json=${pkgVer}, lock=${lockVer}/${lockRootVer}, nomsod-native=${cargoVer}/${cargoLockVer}, nomsod-capture=${captureCargoVer}/${captureCargoLockVer}`
      );
    }
  } catch (err) {
    push("version-parity", "fail", `Failed to inspect version files: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Compiled dist artifacts
  const distSupervisor = path.join(repoRoot, "dist", "bootstrap", "supervisor.js");
  const distGateway = path.join(repoRoot, "dist", "gateway", "main.js");
  if (existsSync(distSupervisor) && existsSync(distGateway)) {
    push("build-dist", "pass", "dist/ compiled artifacts present");
  } else {
    push("build-dist", "warn", "dist/ artifacts missing — run `npm run build`");
  }

  // 4. .env vs .env.example check
  const envExamplePath = path.join(repoRoot, ".env.example");
  const envCandidates = [
    options.envFile,
    process.env.NOMSOD_ENV_FILE,
    path.join(runtimeRoot, ".env"),
    path.join(repoRoot, ".env")
  ].filter(Boolean);
  const activeEnvPath = envCandidates.find(p => existsSync(p)) || null;
  let activeEnvMap = new Map();

  if (!activeEnvPath) {
    push("env-file", "warn", `No active .env found (checked runtime root ${runtimeRoot} and repo root)`);
  } else {
    try {
      activeEnvMap = parseDotEnvKeys(readFileSync(activeEnvPath, "utf8"));
      if (existsSync(envExamplePath)) {
        const exampleMap = parseDotEnvKeys(readFileSync(envExamplePath, "utf8"));
        const missingKeys = [...exampleMap.keys()].filter(k => !activeEnvMap.has(k));
        if (missingKeys.length === 0) {
          push("env-file", "pass", `Active .env (${activeEnvPath}) covers all ${exampleMap.size} required keys`);
        } else {
          push(
            "env-file",
            "warn",
            `Active .env (${activeEnvPath}) missing ${missingKeys.length} key(s) from .env.example: ${missingKeys.slice(0, 6).join(", ")}${missingKeys.length > 6 ? "..." : ""}`
          );
        }
      } else {
        push("env-file", "pass", `Active .env found at ${activeEnvPath}`);
      }
    } catch (err) {
      push("env-file", "warn", `Could not read .env at ${activeEnvPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 5. NOMSOD_DEV_REPO_DIR check (opt-in auto-sync)
  const devRepoDir = (options.devRepoDir ?? activeEnvMap.get("NOMSOD_DEV_REPO_DIR") ?? process.env.NOMSOD_DEV_REPO_DIR ?? "").trim();
  if (!devRepoDir) {
    push("dev-repo-sync", "pass", "NOMSOD_DEV_REPO_DIR not set (opt-in dev repo sync disabled)");
  } else if (!existsSync(path.join(devRepoDir, ".git"))) {
    push("dev-repo-sync", "warn", `NOMSOD_DEV_REPO_DIR (${devRepoDir}) does not contain a .git directory`);
  } else {
    const [branchRes, statusRes] = await Promise.all([
      runGit(["rev-parse", "--abbrev-ref", "HEAD"], devRepoDir),
      runGit(["status", "--porcelain"], devRepoDir)
    ]);
    const branch = branchRes.stdout || "unknown";
    const dirty = Boolean(statusRes.stdout);
    if (branch === "main" && !dirty) {
      push("dev-repo-sync", "pass", `NOMSOD_DEV_REPO_DIR (${devRepoDir}) on clean main branch`);
    } else {
      push(
        "dev-repo-sync",
        "warn",
        `NOMSOD_DEV_REPO_DIR (${devRepoDir}) branch=${branch}${dirty ? ", working tree dirty (auto ff-only sync will skip)" : ""}`
      );
    }
  }

  // 5b. Unresolved incidents.log check (bounded 128 KB tail read, honoring NOMSOD_LOG_DIR)
  const resolvedLogDir =
    activeEnvMap.get("NOMSOD_LOG_DIR")?.trim() ||
    process.env.NOMSOD_LOG_DIR?.trim() ||
    path.join(runtimeRoot, "data", "logs");
  const incidentsPath = path.join(resolvedLogDir, "incidents.log");
  if (existsSync(incidentsPath)) {
    try {
      const st = statSync(incidentsPath);
      if (st.isFile() && st.size > 0) {
        const maxBytes = 128 * 1024;
        const readSize = Math.min(st.size, maxBytes);
        const offset = Math.max(0, st.size - readSize);
        const buf = Buffer.allocUnsafe(readSize);
        const fd = openSync(incidentsPath, "r");
        try {
          readSync(fd, buf, 0, readSize, offset);
        } finally {
          closeSync(fd);
        }
        let incRaw = buf.toString("utf8");
        if (offset > 0) {
          const firstNl = incRaw.indexOf("\n");
          if (firstNl >= 0) incRaw = incRaw.slice(firstNl + 1);
        }
        const incLines = incRaw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        if (incLines.length > 0) {
          const countLabel = `${incLines.length}${offset > 0 ? "+" : ""}`;
          push(
            "incidents-log",
            "warn",
            `${countLabel} unresolved incident(s) in ${incidentsPath} (last: ${incLines[incLines.length - 1].slice(0, 120)})`
          );
        } else {
          push("incidents-log", "pass", "No unresolved incidents in incidents.log");
        }
      } else {
        push("incidents-log", "pass", "No unresolved incidents in incidents.log");
      }
    } catch {
      push("incidents-log", "warn", `Could not read ${incidentsPath}`);
    }
  } else {
    push("incidents-log", "pass", "No unresolved incidents.log");
  }

  // 6. Local Supervisor & Guardian health probes
  if (!offline) {
    const gwPort = Number(activeEnvMap.get("NOMSOD_GATEWAY_PORT") || process.env.NOMSOD_GATEWAY_PORT || 3219);
    const guardianPort = Number(
      activeEnvMap.get("NOMSOD_AGENT_GUARDIAN_HEALTH_PORT") || process.env.NOMSOD_AGENT_GUARDIAN_HEALTH_PORT || 3232
    );
    const [gwHealth, guardianHealth] = await Promise.all([
      probeLocalHealth(`http://127.0.0.1:${gwPort}/health`),
      probeLocalHealth(`http://127.0.0.1:${guardianPort}/health`)
    ]);
    if (gwHealth.ok) {
      push("supervisor-health", "pass", `Local Supervisor healthy on 127.0.0.1:${gwPort}`);
    } else {
      push("supervisor-health", "warn", `Local Supervisor not reachable on 127.0.0.1:${gwPort} (${gwHealth.error || `HTTP ${gwHealth.status}`})`);
    }
    if (guardianHealth.ok) {
      push("guardian-health", "pass", `Local Agent Guardian healthy on 127.0.0.1:${guardianPort}`);
    } else {
      push("guardian-health", "warn", `Local Agent Guardian not reachable on 127.0.0.1:${guardianPort} (${guardianHealth.error || `HTTP ${guardianHealth.status}`})`);
    }
  }

  const failCount = checks.filter(c => c.status === "fail").length;
  const warnCount = checks.filter(c => c.status === "warn").length;
  return {
    ok: failCount === 0,
    failCount,
    warnCount,
    checks
  };
}

function parseCliArgs(argv) {
  const opts = { json: false, offline: false, runtimeRoot: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--offline") opts.offline = true;
    else if (arg === "--runtime-root" && argv[i + 1]) {
      opts.runtimeRoot = argv[++i];
    }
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
  const report = await runDoctor(cli);
  if (cli.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    for (const c of report.checks) {
      const tag = c.status === "pass" ? "[PASS]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
      process.stdout.write(`${tag} ${c.id}: ${c.message}\n`);
    }
    process.stdout.write(
      `\nDoctor summary: ${report.ok ? "OK" : "FAILED"} (${report.checks.length} checks, ${report.warnCount} warning(s), ${report.failCount} failure(s))\n`
    );
  }
  process.exitCode = report.ok ? 0 : 1;
}

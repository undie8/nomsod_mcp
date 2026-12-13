#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MINI_MANIFEST_URL = "https://mini.nomsod.net/install/manifest.json";

const MINI_DRIFT_PREFIXES = [
  "src/mini/",
  "deploy/nomsod-mini/",
  "scripts/mini/",
  "scripts/windows/NomsodMini",
  "scripts/windows/build-mini-control.",
  "scripts/macos/NomsodMini",
  "scripts/macos/build-mini-control."
];

const MINI_DRIFT_EXACT = new Set(["src/bootstrap/mini.ts"]);

const MINI_GIT_PATHSPECS = [
  ":(glob)src/mini/**",
  "src/bootstrap/mini.ts",
  ":(glob)deploy/nomsod-mini/**",
  ":(glob)scripts/mini/**",
  ":(glob)scripts/windows/NomsodMini**",
  ":(glob)scripts/windows/build-mini-control.*",
  ":(glob)scripts/macos/NomsodMini**",
  ":(glob)scripts/macos/build-mini-control.*"
];

export function stripBom(raw) {
  const text = String(raw);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Hashes package-lock.json while stripping the root workspace package version
 * so pure patch bumps do not force redundant `npm ci` runs.
 */
export function computeNormalizedLockfileHash(rawLockfile) {
  const parsed = JSON.parse(stripBom(rawLockfile));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("package-lock.json must contain a JSON object");
  }
  const clone = structuredClone(parsed);
  delete clone.version;
  if (clone.packages && typeof clone.packages === "object" && clone.packages[""] && typeof clone.packages[""] === "object") {
    delete clone.packages[""].version;
  }
  return createHash("sha256").update(JSON.stringify(clone)).digest("hex");
}

/**
 * Strips the crate package `version = "..."` line inside `[package]` of Cargo.toml
 * without touching dependency versions in other sections.
 */
export function stripCargoTomlPackageVersion(rawToml) {
  const lines = String(rawToml).split(/\r?\n/);
  let inPackage = false;
  let stripped = false;
  const out = lines.map(line => {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      inPackage = trimmed === "[package]";
      return line;
    }
    if (inPackage && !stripped && /^version\s*=\s*"[^"]*"/.test(trimmed)) {
      stripped = true;
      return 'version = "__IGNORED__"';
    }
    return line;
  });
  return out.join("\n");
}

/**
 * Strips the `version = "..."` line for `name = "nomsod-native"` inside Cargo.lock.
 */
export function stripCargoLockSelfVersion(rawLock, crateName = "nomsod-native") {
  const lines = String(rawLock).split(/\r?\n/);
  let inTargetPkg = false;
  let stripped = false;
  const out = lines.map(line => {
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      inTargetPkg = false;
      return line;
    }
    if (trimmed === `name = "${crateName}"`) {
      inTargetPkg = true;
      return line;
    }
    if (inTargetPkg && !stripped && /^version\s*=\s*"[^"]*"/.test(trimmed)) {
      stripped = true;
      return 'version = "__IGNORED__"';
    }
    return line;
  });
  return out.join("\n");
}

function collectFilesSorted(baseDir, relPrefix, acc) {
  if (!fs.existsSync(baseDir)) return;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(baseDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectFilesSorted(fullPath, relPath, acc);
    } else if (entry.isFile()) {
      acc.push({ relPath, fullPath });
    }
  }
}

export function computeNativeCrateHash(crateDir) {
  const resolved = path.resolve(crateDir);
  const hash = createHash("sha256");
  const cargoTomlPath = path.join(resolved, "Cargo.toml");
  if (!fs.existsSync(cargoTomlPath)) {
    throw new Error(`Missing Cargo.toml at ${cargoTomlPath}`);
  }
  hash.update("Cargo.toml\0");
  hash.update(stripCargoTomlPackageVersion(fs.readFileSync(cargoTomlPath, "utf8")));
  hash.update("\0");

  const cargoLockPath = path.join(resolved, "Cargo.lock");
  if (fs.existsSync(cargoLockPath)) {
    hash.update("Cargo.lock\0");
    hash.update(stripCargoLockSelfVersion(fs.readFileSync(cargoLockPath, "utf8")));
    hash.update("\0");
  }

  const buildRsPath = path.join(resolved, "build.rs");
  if (fs.existsSync(buildRsPath)) {
    hash.update("build.rs\0");
    hash.update(fs.readFileSync(buildRsPath));
    hash.update("\0");
  }

  const srcFiles = [];
  collectFilesSorted(path.join(resolved, "src"), "src", srcFiles);
  for (const file of srcFiles) {
    hash.update(`${file.relPath}\0`);
    hash.update(fs.readFileSync(file.fullPath));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function computeMacControlHash(rootDir) {
  const resolved = path.resolve(rootDir);
  const hash = createHash("sha256");
  hash.update(`root\0${resolved}\0`);
  const inputs = [
    "scripts/macos/NomsodMcpMenuBar.swift",
    "scripts/macos/build-control.sh",
    "assets/nomsod-mcp-transparent.png"
  ];
  for (const rel of inputs) {
    const full = path.join(resolved, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing macOS control input: ${full}`);
    }
    hash.update(`${rel}\0`);
    hash.update(fs.readFileSync(full));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function normalizeRepoPath(filePath) {
  return String(filePath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function classifyMiniDrift(filePaths) {
  const matched = [];
  const seen = new Set();
  for (const raw of filePaths || []) {
    const rel = normalizeRepoPath(raw);
    if (!rel || seen.has(rel)) continue;
    const isMini =
      MINI_DRIFT_EXACT.has(rel) ||
      MINI_DRIFT_PREFIXES.some(prefix => rel.startsWith(prefix));
    if (isMini) {
      seen.add(rel);
      matched.push(rel);
    }
  }
  return matched.sort((a, b) => a.localeCompare(b));
}

function defaultRunGit(rootDir, args, options = {}) {
  const out = execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  return options.trim === false ? out : out.trim();
}

export function parsePorcelainZ(raw) {
  const str = String(raw || "");
  if (!str) return [];
  const tokens = str.split("\0");
  const paths = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (filePath) paths.push(filePath);
    if ((x === "R" || x === "C" || y === "R" || y === "C") && i + 1 < tokens.length) {
      const origPath = tokens[++i];
      if (origPath) paths.push(origPath);
    }
  }
  return paths;
}

export function countPorcelainZRecords(raw) {
  const str = String(raw || "");
  if (!str) return 0;
  const tokens = str.split("\0");
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    count += 1;
    if ((x === "R" || x === "C" || y === "R" || y === "C") && i + 1 < tokens.length) {
      i += 1;
    }
  }
  return count;
}

export function parseValidPort(raw, fallback) {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  if (!/^\d+$/.test(text)) return NaN;
  const num = Number(text);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : NaN;
}

export function parseGitLogFilesAfter(rawLog, builtAtMs) {
  const files = [];
  let inNewerCommit = false;
  for (const line of String(rawLog || "").split(/\r?\n/)) {
    if (line.startsWith("@@@")) {
      const [, committedAt] = line.slice(3).split("|");
      const ts = Date.parse(committedAt || "");
      inNewerCommit = Number.isFinite(ts) && Number.isFinite(builtAtMs) && ts > builtAtMs;
      continue;
    }
    if (inNewerCommit && line.trim()) {
      files.push(line.trim());
    }
  }
  return classifyMiniDrift(files);
}

export function resolveVerifyStampPath(rootDir, runGit = defaultRunGit) {
  const gitDirRaw = String(runGit(rootDir, ["rev-parse", "--git-dir"]) || "").trim();
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(rootDir, gitDirRaw);
  return path.join(gitDir, "nomsod-verified-sha");
}

export function writeVerifyStamp(rootDir, runGit = defaultRunGit) {
  const sha = String(runGit(rootDir, ["rev-parse", "HEAD"]) || "").trim();
  const dirty = String(runGit(rootDir, ["-c", "core.quotepath=false", "status", "--porcelain", "-z"], { trim: false }) || "");
  if (dirty.length > 0) {
    return { written: false, reason: "dirty_working_tree", sha };
  }
  const stampPath = resolveVerifyStampPath(rootDir, runGit);
  const payload = {
    sha,
    verifiedAt: new Date().toISOString(),
    nodeVersion: process.version
  };
  fs.writeFileSync(stampPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { written: true, stampPath, ...payload };
}

export function checkVerifyStamp(rootDir, runGit = defaultRunGit) {
  const sha = String(runGit(rootDir, ["rev-parse", "HEAD"]) || "").trim();
  const dirty = String(runGit(rootDir, ["-c", "core.quotepath=false", "status", "--porcelain", "-z"], { trim: false }) || "");
  if (dirty.length > 0) {
    return { valid: false, reason: "working tree is dirty; commit changes and re-verify", sha };
  }
  const stampPath = resolveVerifyStampPath(rootDir, runGit);
  if (!fs.existsSync(stampPath)) {
    return { valid: false, reason: "no verified-commit stamp found; run `npm run verify` first", sha };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    if (parsed && parsed.sha === sha) {
      return {
        valid: true,
        sha,
        verifiedAt: typeof parsed.verifiedAt === "string" ? parsed.verifiedAt : undefined
      };
    }
    return {
      valid: false,
      reason: `HEAD (${sha.slice(0, 7)}) does not match verified SHA (${String(parsed?.sha || "none").slice(0, 7)})`,
      sha,
      stampedSha: parsed?.sha
    };
  } catch {
    return { valid: false, reason: "verified-commit stamp is unreadable", sha };
  }
}

export async function fetchJsonNoRedirect(urlStr, timeoutMs = 4_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const resp = await fetch(urlStr, {
      method: "GET",
      redirect: "error",
      headers: { "cache-control": "no-cache" },
      signal: controller.signal
    });
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `HTTP ${resp.status}` };
    }
    const json = await resp.json();
    return { ok: true, status: resp.status, json };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function detectMiniDrift(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const manifestUrl = options.manifestUrl || DEFAULT_MINI_MANIFEST_URL;
  const runGit = options.runGit || defaultRunGit;
  const versionPath = path.join(rootDir, "VERSION");
  const repoVersion = fs.existsSync(versionPath) ? fs.readFileSync(versionPath, "utf8").trim() : null;

  let manifest = options.manifestData ?? null;
  let manifestError = null;
  if (!manifest) {
    const fetched = await fetchJsonNoRedirect(manifestUrl, options.timeoutMs ?? 5_000);
    if (fetched.ok && fetched.json && typeof fetched.json === "object") {
      manifest = fetched.json;
    } else {
      manifestError = fetched.error || "unavailable";
    }
  }

  const builtAtMs = manifest && typeof manifest.builtAt === "string" ? Date.parse(manifest.builtAt) : NaN;
  let latestMiniCommit = null;
  let changedFilesSinceBuild = [];
  let dirtyMiniFiles = [];
  let shallowRepository = false;
  try {
    try {
      shallowRepository = String(runGit(rootDir, ["rev-parse", "--is-shallow-repository"]) || "").trim() === "true";
    } catch {
      shallowRepository = false;
    }
    // Pass pathspecs directly without fs.existsSync filtering so deleted tracked Mini files are detected.
    const logLine = String(
      runGit(rootDir, ["log", "-n", "1", "--format=%H|%cI|%s", "--", ...MINI_GIT_PATHSPECS]) || ""
    ).trim();
    if (logLine) {
      const [sha, committedAt, ...subjectParts] = logLine.split("|");
      latestMiniCommit = { sha, committedAt, subject: subjectParts.join("|") };
    }
    if (Number.isFinite(builtAtMs)) {
      // Pad --after backwards by 24h to avoid git's inclusive second-granularity cutoff, then filter strictly (> builtAtMs) in JS.
      const windowStartIso = new Date(builtAtMs - 86_400_000).toISOString();
      const logRaw = runGit(
        rootDir,
        [
          "-c",
          "core.quotepath=false",
          "log",
          `--after=${windowStartIso}`,
          "--name-only",
          "--format=@@@%H|%cI",
          "--",
          ...MINI_GIT_PATHSPECS
        ],
        { trim: false }
      );
      changedFilesSinceBuild = parseGitLogFilesAfter(logRaw, builtAtMs);
    }
    const dirtyRaw = runGit(
      rootDir,
      ["-c", "core.quotepath=false", "status", "--porcelain", "-z"],
      { trim: false }
    );
    dirtyMiniFiles = classifyMiniDrift(parsePorcelainZ(dirtyRaw));
  } catch {
    // Non-git runtime directories still report manifest version info.
  }

  const latestCommitMs = latestMiniCommit ? Date.parse(latestMiniCommit.committedAt) : NaN;
  const codeDrift =
    changedFilesSinceBuild.length > 0 ||
    (Number.isFinite(builtAtMs) && Number.isFinite(latestCommitMs) && latestCommitMs > builtAtMs) ||
    dirtyMiniFiles.length > 0;
  const agentVersion = manifest && typeof manifest.agentVersion === "string" ? manifest.agentVersion : null;
  const versionMismatch = Boolean(repoVersion && agentVersion && repoVersion !== agentVersion);

  return {
    manifestUrl,
    manifestReachable: Boolean(manifest),
    manifestError,
    repoVersion,
    agentVersion,
    minAgentVersion: manifest && typeof manifest.minAgentVersion === "string" ? manifest.minAgentVersion : null,
    builtAt: manifest && typeof manifest.builtAt === "string" ? manifest.builtAt : null,
    latestMiniCommit,
    changedFilesSinceBuild,
    dirtyMiniFiles,
    shallowRepository,
    codeDrift,
    versionMismatch
  };
}

export function parseDotEnvFile(envPath) {
  const map = new Map();
  if (!fs.existsSync(envPath)) return map;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    map.set(key, value);
  }
  return map;
}

export function resolveRuntimeControlConfig(runtimeRoot) {
  const resolved = path.resolve(runtimeRoot);
  const envMap = parseDotEnvFile(path.join(resolved, ".env"));
  const gatewayHostRaw = (envMap.get("NOMSOD_GATEWAY_HOST") || "127.0.0.1").trim();
  const gatewayHost = ["0.0.0.0", "::", "[::]"].includes(gatewayHostRaw) ? "127.0.0.1" : gatewayHostRaw;
  const gatewayPort = parseValidPort(envMap.get("NOMSOD_GATEWAY_PORT"), 3219);
  const defaultControlPort = Number.isInteger(gatewayPort) && gatewayPort <= 65533 ? gatewayPort + 2 : NaN;
  const controlPort = parseValidPort(envMap.get("NOMSOD_CONTROL_PORT"), defaultControlPort);
  let controlKey = (envMap.get("NOMSOD_CONTROL_KEY") || "").trim();
  if (!controlKey) {
    const rawKeyPath = (envMap.get("NOMSOD_CONTROL_KEY_PATH") || "").trim();
    const keyPath = rawKeyPath ? path.resolve(resolved, rawKeyPath) : path.join(resolved, "data", "control.key");
    if (fs.existsSync(keyPath)) {
      controlKey = fs.readFileSync(keyPath, "utf8").trim();
    }
  }
  const nodeName = (envMap.get("NOMSOD_NODE_NAME") || "").trim();
  return { runtimeRoot: resolved, gatewayHost, gatewayPort, controlPort, controlKey, nodeName, envMap };
}

export function callLocalControlApi({
  runtimeRoot,
  method = "GET",
  urlPath,
  body,
  timeoutMs = 4_000,
  maxResponseBytes = 1024 * 1024
}) {
  const cfg = resolveRuntimeControlConfig(runtimeRoot);
  if (!cfg.controlKey) {
    return Promise.resolve({ ok: false, status: 0, error: "control_key_missing" });
  }
  if (!Number.isInteger(cfg.controlPort) || cfg.controlPort < 1 || cfg.controlPort > 65535) {
    return Promise.resolve({ ok: false, status: 0, error: "invalid_control_port" });
  }
  if (typeof urlPath !== "string" || !urlPath.startsWith("/") || urlPath.startsWith("//") || /[\r\n\0]/.test(urlPath)) {
    return Promise.resolve({ ok: false, status: 0, error: "invalid_url_path" });
  }
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.min(60_000, Math.floor(Number(timeoutMs)))
      : 4_000;
  const effectiveMaxBytes =
    Number.isFinite(Number(maxResponseBytes)) && Number(maxResponseBytes) > 0
      ? Math.floor(Number(maxResponseBytes))
      : 1024 * 1024;
  const payload = method === "POST" ? JSON.stringify(body ?? {}) : undefined;
  return new Promise(resolve => {
    let settled = false;
    let req;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(value);
    };
    const wallTimer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish({ ok: false, status: 0, error: "timeout" });
    }, effectiveTimeoutMs);
    wallTimer.unref?.();
    const headers = {
      "x-nomsod-control-key": cfg.controlKey
    };
    if (payload !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));
    }
    try {
      req = http.request(
        {
          hostname: "127.0.0.1",
          port: cfg.controlPort,
          path: urlPath,
          method,
          timeout: effectiveTimeoutMs,
          headers
        },
        res => {
          const declaredLen = Number(res.headers["content-length"] || "");
          if (Number.isFinite(declaredLen) && declaredLen > effectiveMaxBytes) {
            req.destroy();
            res.destroy();
            finish({ ok: false, status: 0, error: "response_too_large" });
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          res.on("data", chunk => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > effectiveMaxBytes) {
              req.destroy();
              res.destroy();
              finish({ ok: false, status: 0, error: "response_too_large" });
              return;
            }
            chunks.push(buf);
          });
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let json = {};
            try {
              json = raw ? JSON.parse(raw) : {};
            } catch {
              json = { raw };
            }
            const status = res.statusCode || 0;
            finish({ ok: status >= 200 && status < 300, status, json });
          });
          res.on("error", err => finish({ ok: false, status: 0, error: err.message }));
          res.on("close", () => {
            if (!settled) finish({ ok: false, status: 0, error: "connection_closed" });
          });
        }
      );
      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, status: 0, error: "timeout" });
      });
      req.on("error", err => finish({ ok: false, status: 0, error: err.message }));
      if (payload !== undefined) req.write(payload);
      req.end();
    } catch (err) {
      finish({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

const BOOLEAN_FLAGS = new Set(["json", "body-stdin"]);

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest);

  if (command === "lock-hash") {
    const filePath = positional[0] || "package-lock.json";
    process.stdout.write(computeNormalizedLockfileHash(fs.readFileSync(filePath, "utf8")) + "\n");
    return;
  }
  if (command === "native-hash") {
    const crateDir = positional[0] || "native/nomsod-native";
    process.stdout.write(computeNativeCrateHash(crateDir) + "\n");
    return;
  }
  if (command === "mac-control-hash") {
    const rootDir = positional[0] || process.cwd();
    process.stdout.write(computeMacControlHash(rootDir) + "\n");
    return;
  }
  if (command === "write-verify-stamp") {
    const rootDir = positional[0] || process.cwd();
    const res = writeVerifyStamp(rootDir);
    if (flags.json) {
      process.stdout.write(JSON.stringify(res) + "\n");
    } else if (res.written) {
      process.stdout.write(`Stamped verified commit ${res.sha.slice(0, 7)} at ${res.verifiedAt}\n`);
    } else {
      process.stdout.write(`Skipped verify stamp (${res.reason}).\n`);
    }
    return;
  }
  if (command === "check-verify-stamp") {
    const rootDir = positional[0] || process.cwd();
    const res = checkVerifyStamp(rootDir);
    if (flags.json) {
      process.stdout.write(JSON.stringify(res) + "\n");
    } else if (res.valid) {
      process.stdout.write(`Verified commit ${res.sha.slice(0, 7)} (verifiedAt=${res.verifiedAt || "unknown"})\n`);
    } else {
      process.stderr.write(`Verify stamp invalid: ${res.reason}\n`);
    }
    process.exit(res.valid ? 0 : 1);
  }
  if (command === "mini-drift") {
    const res = await detectMiniDrift({
      rootDir: typeof flags.root === "string" ? flags.root : process.cwd(),
      manifestUrl: typeof flags["manifest-url"] === "string" ? flags["manifest-url"] : DEFAULT_MINI_MANIFEST_URL
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    if (!res.manifestReachable) {
      process.stdout.write(`Mini manifest unreachable (${res.manifestUrl}): ${res.manifestError}\n`);
      return;
    }
    const label = res.codeDrift
      ? "CODE DRIFT (rebuild recommended)"
      : res.versionMismatch
        ? "version label differs (no Mini code changes since last build)"
        : "up to date";
    process.stdout.write(
      `Nomsod Mini (${res.manifestUrl}): agent=${res.agentVersion} repo=${res.repoVersion || "?"} builtAt=${res.builtAt || "?"} -> ${label}\n`
    );
    if (res.changedFilesSinceBuild.length > 0) {
      process.stdout.write(`  Changed since Mini build: ${res.changedFilesSinceBuild.join(", ")}\n`);
    }
    if (res.dirtyMiniFiles.length > 0) {
      process.stdout.write(`  Uncommitted Mini files:   ${res.dirtyMiniFiles.join(", ")}\n`);
    }
    if (res.shallowRepository) {
      process.stdout.write("  Note: shallow git clone; commit drift window may be incomplete.\n");
    }
    return;
  }
  if (command === "control-call") {
    const runtimeRoot = typeof flags["runtime-root"] === "string" ? flags["runtime-root"] : process.cwd();
    const method = typeof flags.method === "string" ? flags.method.toUpperCase() : "GET";
    const urlPath = typeof flags.path === "string" ? flags.path : "/cluster/update-lease";
    const timeoutMs = typeof flags.timeout === "string" ? Number(flags.timeout) || 4_000 : 4_000;
    if (flags.body === true) {
      throw new Error("--body requires a JSON string value");
    }
    if (flags["body-base64"] === true) {
      throw new Error("--body-base64 requires a Base64 string value");
    }
    const hasBody = typeof flags.body === "string" && flags.body.length > 0;
    const hasBodyBase64 = typeof flags["body-base64"] === "string" && flags["body-base64"].length > 0;
    const hasBodyStdin = flags["body-stdin"] === true;
    if ([hasBody, hasBodyBase64, hasBodyStdin].filter(Boolean).length > 1) {
      throw new Error("Specify only one of --body, --body-base64, or --body-stdin");
    }
    let body;
    if (hasBodyBase64) {
      const b64 = flags["body-base64"].trim();
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
        throw new Error("Invalid --body-base64 payload");
      }
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      body = decoded.trim() ? JSON.parse(decoded) : {};
    } else if (hasBodyStdin) {
      const stdinRaw = fs.readFileSync(0, "utf8");
      body = stdinRaw.trim() ? JSON.parse(stdinRaw) : {};
    } else if (hasBody) {
      body = JSON.parse(flags.body);
    }
    const res = await callLocalControlApi({ runtimeRoot, method, urlPath, body, timeoutMs });
    process.stdout.write(JSON.stringify(res) + "\n");
    return;
  }
  process.stderr.write(
    "Usage: release-utils.mjs <lock-hash|native-hash|mac-control-hash|write-verify-stamp|check-verify-stamp|mini-drift|control-call>\n"
  );
  process.exit(2);
}

const isEntry = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();
if (isEntry) {
  main().catch(err => {
    process.stderr.write(`release-utils error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

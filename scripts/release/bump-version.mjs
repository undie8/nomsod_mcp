#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export const VERSION_FILE_PATHS = [
  "VERSION",
  "package.json",
  "package-lock.json",
  "native/nomsod-native/Cargo.toml",
  "native/nomsod-native/Cargo.lock",
  "native/nomsod-capture/Cargo.toml",
  "native/nomsod-capture/Cargo.lock"
];

export function bumpSemver(current, kind) {
  const match = SEMVER_RE.exec(String(current || "").trim());
  if (!match) {
    throw new Error(`Invalid semantic version: "${current}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (kind === "patch") return `${major}.${minor}.${patch + 1}`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  if (kind === "major") return `${major + 1}.0.0`;
  if (SEMVER_RE.test(String(kind || "").trim())) return String(kind).trim();
  throw new Error(`Invalid bump kind or target version: "${kind}" (expected patch, minor, major, or X.Y.Z)`);
}

function readCargoTomlPackageVersion(raw) {
  const lines = raw.split(/\r?\n/);
  let inPackage = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      inPackage = trimmed === "[package]";
      continue;
    }
    if (inPackage) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (m) return m[1].trim();
    }
  }
  return null;
}

function replaceCargoTomlPackageVersion(raw, nextVersion) {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let inPackage = false;
  let replaced = false;
  const updated = lines.map(line => {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      inPackage = trimmed === "[package]";
      return line;
    }
    if (inPackage && !replaced && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
      replaced = true;
      return line.replace(/(version\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`);
    }
    return line;
  });
  if (!replaced) {
    throw new Error("Could not locate [package] version in Cargo.toml");
  }
  return updated.join(eol);
}

function readCargoLockSelfVersion(raw, crateName = "nomsod-native") {
  const lines = raw.split(/\r?\n/);
  let inTarget = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      inTarget = false;
      continue;
    }
    if (trimmed === `name = "${crateName}"`) {
      inTarget = true;
      continue;
    }
    if (inTarget) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (m) return m[1].trim();
    }
  }
  return null;
}

function replaceCargoLockSelfVersion(raw, nextVersion, crateName = "nomsod-native") {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let inTarget = false;
  let replaced = false;
  const updated = lines.map(line => {
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      inTarget = false;
      return line;
    }
    if (trimmed === `name = "${crateName}"`) {
      inTarget = true;
      return line;
    }
    if (inTarget && !replaced && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
      replaced = true;
      return line.replace(/(version\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`);
    }
    return line;
  });
  if (!replaced) {
    throw new Error(`Could not locate [[package]] version for ${crateName} in Cargo.lock`);
  }
  return updated.join(eol);
}

function readJsonStringToken(raw, startIdx) {
  let i = startIdx + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      const literal = raw.slice(startIdx, i + 1);
      return { start: startIdx, end: i + 1, value: JSON.parse(literal) };
    }
    i += 1;
  }
  throw new Error("Unterminated JSON string literal");
}

function skipJsonWhitespace(raw, idx) {
  let i = idx;
  while (i < raw.length && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) {
    i += 1;
  }
  return i;
}

function skipJsonValue(raw, idx) {
  const i = skipJsonWhitespace(raw, idx);
  if (i >= raw.length) throw new Error("Unexpected end of JSON");
  const ch = raw[i];
  if (ch === '"') return readJsonStringToken(raw, i).end;
  if (ch === "{" || ch === "[") {
    let depth = 1;
    let j = i + 1;
    while (j < raw.length && depth > 0) {
      const c = raw[j];
      if (c === '"') {
        j = readJsonStringToken(raw, j).end;
        continue;
      }
      if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") depth -= 1;
      j += 1;
    }
    if (depth !== 0) throw new Error("Unterminated JSON container");
    return j;
  }
  let j = i;
  while (j < raw.length && !",}] \t\r\n".includes(raw[j])) {
    j += 1;
  }
  return j;
}

function findJsonObjectPropertyValueSpan(raw, objectStartIdx, keyPath) {
  let i = skipJsonWhitespace(raw, objectStartIdx);
  if (raw[i] !== "{") return null;
  i = skipJsonWhitespace(raw, i + 1);
  if (raw[i] === "}") return null;

  const [targetKey, ...restPath] = keyPath;
  while (i < raw.length) {
    i = skipJsonWhitespace(raw, i);
    if (raw[i] === "}") return null;
    if (raw[i] !== '"') throw new Error(`Expected JSON object key at offset ${i}`);
    const keyTok = readJsonStringToken(raw, i);
    i = skipJsonWhitespace(raw, keyTok.end);
    if (raw[i] !== ":") throw new Error(`Expected ':' after key "${keyTok.value}" at offset ${i}`);
    const valStart = skipJsonWhitespace(raw, i + 1);
    if (keyTok.value === targetKey) {
      if (restPath.length === 0) {
        if (raw[valStart] !== '"') return null;
        return readJsonStringToken(raw, valStart);
      }
      if (raw[valStart] === "{") {
        return findJsonObjectPropertyValueSpan(raw, valStart, restPath);
      }
      return null;
    }
    i = skipJsonWhitespace(raw, skipJsonValue(raw, valStart));
    if (raw[i] === ",") {
      i += 1;
      continue;
    }
    if (raw[i] === "}") return null;
    throw new Error(`Expected ',' or '}' at offset ${i}`);
  }
  return null;
}

function replaceJsonStringAtPath(raw, keyPath, expectedOld, nextVersion, label) {
  const rootStart = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  const span = findJsonObjectPropertyValueSpan(raw, rootStart, keyPath);
  const pathDesc = keyPath.join(".");
  if (!span || span.value !== expectedOld) {
    throw new Error(`Could not locate ${pathDesc} = "${expectedOld}" in ${label}`);
  }
  return raw.slice(0, span.start) + JSON.stringify(nextVersion) + raw.slice(span.end);
}

function stripBom(raw) {
  const text = String(raw);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function replaceJsonRootVersion(raw, expectedOld, nextVersion, label) {
  const updated = replaceJsonStringAtPath(raw, ["version"], expectedOld, nextVersion, label);
  const parsed = JSON.parse(stripBom(updated));
  if (parsed.version !== nextVersion) {
    throw new Error(`Post-update root version verification failed for ${label}`);
  }
  return updated;
}

function replaceLockfileVersions(raw, expectedOld, nextVersion) {
  const afterTop = replaceJsonRootVersion(raw, expectedOld, nextVersion, "package-lock.json");
  const afterPkg = replaceJsonStringAtPath(
    afterTop,
    ["packages", "", "version"],
    expectedOld,
    nextVersion,
    "package-lock.json"
  );
  const parsed = JSON.parse(stripBom(afterPkg));
  if (parsed.version !== nextVersion || parsed.packages?.[""]?.version !== nextVersion) {
    throw new Error("Post-update lockfile version verification failed");
  }
  return afterPkg;
}

export function readVersionParity(rootDir) {
  const resolved = path.resolve(rootDir);
  const found = {};

  const versionPath = path.join(resolved, "VERSION");
  found["VERSION"] = stripBom(fs.readFileSync(versionPath, "utf8")).trim();

  const pkgPath = path.join(resolved, "package.json");
  found["package.json"] = String(JSON.parse(stripBom(fs.readFileSync(pkgPath, "utf8"))).version || "").trim();

  const lockPath = path.join(resolved, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(stripBom(fs.readFileSync(lockPath, "utf8")));
    found["package-lock.json"] = String(lock.version || "").trim();
    found['package-lock.json#packages[""]'] = String(lock.packages?.[""]?.version || "").trim();
  }

  const cargoTomlPath = path.join(resolved, "native/nomsod-native/Cargo.toml");
  if (fs.existsSync(cargoTomlPath)) {
    found["native/nomsod-native/Cargo.toml"] = readCargoTomlPackageVersion(fs.readFileSync(cargoTomlPath, "utf8")) || "";
  }

  const cargoLockPath = path.join(resolved, "native/nomsod-native/Cargo.lock");
  if (fs.existsSync(cargoLockPath)) {
    found["native/nomsod-native/Cargo.lock"] = readCargoLockSelfVersion(fs.readFileSync(cargoLockPath, "utf8")) || "";
  }

  const captureCargoTomlPath = path.join(resolved, "native/nomsod-capture/Cargo.toml");
  if (fs.existsSync(captureCargoTomlPath)) {
    found["native/nomsod-capture/Cargo.toml"] =
      readCargoTomlPackageVersion(fs.readFileSync(captureCargoTomlPath, "utf8")) || "";
  }

  const captureCargoLockPath = path.join(resolved, "native/nomsod-capture/Cargo.lock");
  if (fs.existsSync(captureCargoLockPath)) {
    found["native/nomsod-capture/Cargo.lock"] =
      readCargoLockSelfVersion(fs.readFileSync(captureCargoLockPath, "utf8"), "nomsod-capture") || "";
  }

  const unique = Array.from(new Set(Object.values(found)));
  return {
    ok: unique.length === 1 && SEMVER_RE.test(unique[0]),
    version: unique[0] || "",
    files: found
  };
}

const SLEEP_SAB = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms) {
  if (SLEEP_SAB) {
    Atomics.wait(SLEEP_SAB, 0, 0, ms);
    return;
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Busy-wait fallback only when SharedArrayBuffer is unavailable.
  }
}

function writeAtomic(filePath, content) {
  const suffix = Math.random().toString(16).slice(2, 8);
  const tmpPath = `${filePath}.bump.${process.pid}.${Date.now()}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxAttempts) {
          sleepSync(25 * attempt);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

export function updateVersionFiles(rootDir, targetKindOrVersion) {
  const resolved = path.resolve(rootDir);
  const before = readVersionParity(resolved);
  if (!before.ok) {
    const detail = Object.entries(before.files)
      .map(([k, v]) => `${k}=${v || "(missing)"}`)
      .join(", ");
    throw new Error(`Version parity mismatch before bump: ${detail}`);
  }
  const nextVersion = bumpSemver(before.version, targetKindOrVersion);
  if (nextVersion === before.version) {
    throw new Error(`Target version (${nextVersion}) equals current version.`);
  }

  const plan = [];
  const addPlan = (rel, transform) => {
    const fullPath = path.join(resolved, rel);
    if (!fs.existsSync(fullPath)) return;
    const original = fs.readFileSync(fullPath, "utf8");
    const updated = transform(original);
    plan.push({ rel, fullPath, original, updated });
  };

  addPlan("VERSION", raw => `${nextVersion}${raw.includes("\r\n") ? "\r\n" : "\n"}`);
  addPlan("package.json", raw => replaceJsonRootVersion(raw, before.version, nextVersion, "package.json"));
  addPlan("package-lock.json", raw => replaceLockfileVersions(raw, before.version, nextVersion));
  addPlan("native/nomsod-native/Cargo.toml", raw => replaceCargoTomlPackageVersion(raw, nextVersion));
  addPlan("native/nomsod-native/Cargo.lock", raw => replaceCargoLockSelfVersion(raw, nextVersion));
  addPlan("native/nomsod-capture/Cargo.toml", raw => replaceCargoTomlPackageVersion(raw, nextVersion));
  addPlan("native/nomsod-capture/Cargo.lock", raw => replaceCargoLockSelfVersion(raw, nextVersion, "nomsod-capture"));

  const written = [];
  try {
    for (const item of plan) {
      writeAtomic(item.fullPath, item.updated);
      written.push(item);
    }
    const after = readVersionParity(resolved);
    if (!after.ok || after.version !== nextVersion) {
      throw new Error(`Version parity check failed after write: ${JSON.stringify(after.files)}`);
    }
  } catch (err) {
    for (const item of written.reverse()) {
      try {
        writeAtomic(item.fullPath, item.original);
      } catch {
        // Best-effort rollback of already-written version files.
      }
    }
    throw err;
  }

  return {
    previousVersion: before.version,
    version: nextVersion,
    updatedFiles: plan.map(p => p.rel)
  };
}

function runGit(rootDir, args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  }).trim();
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    bump: "",
    commit: false,
    allowDirty: false,
    skipFetch: false,
    allowNonMain: false,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bump" || arg === "--version") opts.bump = argv[++i] || "";
    else if (arg === "--root") opts.root = argv[++i] || opts.root;
    else if (arg === "--commit") opts.commit = true;
    else if (arg === "--allow-dirty") opts.allowDirty = true;
    else if (arg === "--skip-fetch") opts.skipFetch = true;
    else if (arg === "--allow-non-main") opts.allowNonMain = true;
    else if (arg === "--json") opts.json = true;
    else if (!arg.startsWith("--") && !opts.bump) opts.bump = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.bump) {
    throw new Error("Usage: bump-version.mjs <patch|minor|major|X.Y.Z> [--root <dir>] [--commit] [--skip-fetch] [--allow-dirty]");
  }
  const rootDir = path.resolve(opts.root);
  const hasGit = fs.existsSync(path.join(rootDir, ".git"));
  if (hasGit) {
    if (!opts.allowNonMain) {
      const branch = runGit(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch !== "main") {
        throw new Error(`Refusing to bump version on branch '${branch}' (expected 'main'; pass --allow-non-main to override).`);
      }
    }
    if (!opts.allowDirty) {
      const dirty = runGit(rootDir, ["status", "--porcelain"]);
      if (dirty) {
        throw new Error("Refusing to bump version with a dirty working tree. Commit or stash changes first (or pass --allow-dirty).");
      }
    }
    if (!opts.skipFetch) {
      runGit(rootDir, ["fetch", "--prune", "origin", "main"]);
      const behindRaw = runGit(rootDir, ["rev-list", "--count", "HEAD..origin/main"]);
      const behind = Number(behindRaw || 0);
      if (behind > 0) {
        throw new Error(`Local branch is behind origin/main by ${behind} commit(s). Pull/rebase before bumping.`);
      }
    }
  }

  const snapshots = [];
  for (const rel of VERSION_FILE_PATHS) {
    const fullPath = path.join(rootDir, rel);
    if (fs.existsSync(fullPath)) {
      snapshots.push({ fullPath, original: fs.readFileSync(fullPath, "utf8") });
    }
  }

  const result = updateVersionFiles(rootDir, opts.bump);
  let commitSha = null;
  if (opts.commit && hasGit) {
    try {
      // Pass --only so unrelated pre-staged files (e.g. under --allow-dirty) are never swept into the release bump commit.
      runGit(rootDir, ["commit", "--only", "-m", `chore(release): v${result.version}`, "--", ...result.updatedFiles]);
    } catch (err) {
      for (const snap of snapshots.reverse()) {
        try {
          writeAtomic(snap.fullPath, snap.original);
        } catch {
          // Best-effort rollback of version files if git commit fails.
        }
      }
      throw err;
    }
    try {
      commitSha = runGit(rootDir, ["rev-parse", "--short", "HEAD"]);
    } catch {
      commitSha = "committed";
    }
  }

  const output = { ...result, committed: Boolean(commitSha), commitSha };
  if (opts.json) {
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  } else {
    process.stdout.write(`Bumped version ${result.previousVersion} -> ${result.version} (${result.updatedFiles.length} files).\n`);
    if (commitSha) {
      process.stdout.write(`Created commit ${commitSha}: chore(release): v${result.version}\n`);
    }
  }
}

const isEntry = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();
if (isEntry) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`bump-version error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

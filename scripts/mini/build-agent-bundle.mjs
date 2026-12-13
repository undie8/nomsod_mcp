#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { build as esbuild } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../..");
const BUNDLE_FILENAME = "agent-bundle.tgz";
const MANIFEST_FILENAME = "manifest.json";
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const TAR_BLOCK_SIZE = 512;
const EXPECTED_ENTRIES = ["VERSION", "agent-bundle.mjs", "package.json", "worker-bundle.mjs"];
const JS_ENTRIES = ["agent-bundle.mjs", "worker-bundle.mjs"];

const FORBIDDEN_IMPORT_SEGMENTS = [
  "/src/mini/",
  "/src/supervisor/",
  "/src/gateway/",
  "/src/dashboard-ui/",
  "/extensions/gemini-workers/"
];

const FORBIDDEN_PACKAGES = ["@modelcontextprotocol/"];

const FORBIDDEN_EXTENSIONS = [".ts", ".tsx", ".map", ".env", ".pem", ".key"];

const FORBIDDEN_CONTENT_RULES = [
  { name: "source_map_url", re: /sourceMappingURL=/i },
  { name: "private_key_pem", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "certificate_pem", re: /-----BEGIN CERTIFICATE-----/ },
  { name: "mini_secret_token", re: /\b(?:nme|nmd|nma|nmr|nmc|nms|nmx)_[A-Za-z0-9_-]{12,}\b/ },
  { name: "mini_admin_session_secret_env", re: /\bNOMSOD_MINI_ADMIN_SESSION_SECRET\b/ },
  { name: "mini_google_secret_env", re: /\bNOMSOD_MINI_GOOGLE_CLIENT_SECRET\b/ },
  { name: "mini_rpc_private_key_env", re: /\bNOMSOD_MINI_ADMIN_RPC(?:_SERVER)?_PRIVATE_KEY\b/ },
  { name: "workers_token_env", re: /\bNOMSOD_WORKERS_TOKEN\b/ },
  { name: "synology_docker_path", re: /\/volume1\/docker\//i },
  { name: "admin_mini_hostname", re: /\badmin-mini\.nomsod\.net\b/i },
  { name: "internal_host_label", re: /\bkksm[12]\b/i },
  {
    name: "tailscale_cgnat_ip",
    re: /(?<![0-9.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![0-9.])/
  },
  { name: "windows_user_path", re: /[A-Za-z]:(?:\\|\\\\)Users(?:\\|\\\\)[^\\\s"'`<>]+/i },
  { name: "macos_user_path", re: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: "linux_home_path", re: /\/home\/[A-Za-z0-9._-]+\// }
];

const ESM_CJS_BANNER =
  'import { createRequire as __nomsodCreateRequire } from "node:module"; const require = __nomsodCreateRequire(import.meta.url);';

function toPosixPath(value) {
  return value.replace(/\\/g, "/");
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function writeOctal(target, value, offset, length) {
  const digits = value.toString(8).padStart(length - 1, "0");
  if (digits.length > length - 1) {
    throw new Error(`Tar field overflow for value ${value}`);
  }
  target.write(digits, offset, length - 1, "ascii");
  target[offset + length - 1] = 0;
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

/**
 * Encodes `{ name, data }` file objects into a deterministic POSIX ustar `.tar.gz` buffer.
 */
export function createDeterministicTarGz(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chunks = [];
  for (const entry of sorted) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const nameBytes = Buffer.from(entry.name, "utf8");
    if (nameBytes.byteLength === 0 || nameBytes.byteLength > 100) {
      throw new Error(`Invalid ustar filename length: ${entry.name}`);
    }
    if (entry.name.startsWith("/") || entry.name.includes("\\") || entry.name.includes("..")) {
      throw new Error(`Unsafe ustar entry name: ${entry.name}`);
    }
    const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
    nameBytes.copy(header, 0);
    writeOctal(header, entry.mode ?? 0o644, 100, 8);
    writeOctal(header, 0, 108, 8);
    writeOctal(header, 0, 116, 8);
    writeOctal(header, data.byteLength, 124, 12);
    writeOctal(header, 0, 136, 12);
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // regular file ('0')
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 4, "ascii");
    header.write("root", 297, 4, "ascii");

    let checksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
      checksum += header[i];
    }
    const chkText = checksum.toString(8).padStart(6, "0");
    header.write(chkText, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    chunks.push(data);
    const remainder = data.byteLength % TAR_BLOCK_SIZE;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9, mtime: 0 });
  if (gz.byteLength >= 10) {
    // Normalize RFC 1952 gzip OS flag byte (offset 9) to 0xff (unknown) for cross-OS determinism.
    gz[9] = 0xff;
  }
  return gz;
}

/**
 * Parses and strictly validates a POSIX ustar tar buffer (regular safe files + checksums only).
 */
export function parseUstarEntries(tarBuffer) {
  if (tarBuffer.byteLength === 0 || tarBuffer.byteLength % TAR_BLOCK_SIZE !== 0) {
    throw new Error("Tar payload is not aligned to 512-byte blocks");
  }
  const entries = [];
  let offset = 0;
  while (offset < tarBuffer.byteLength) {
    if (isZeroBlock(tarBuffer, offset)) {
      break;
    }
    const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE);
    const magic = header.subarray(257, 262).toString("ascii");
    if (magic !== "ustar") {
      throw new Error(`Invalid ustar header magic at offset ${offset}`);
    }
    const storedChecksumRaw = header.subarray(148, 156).toString("ascii").replace(/\0.*$/, "").trim();
    const storedChecksum = Number.parseInt(storedChecksumRaw, 8);
    let computedChecksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
      computedChecksum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (!Number.isSafeInteger(storedChecksum) || storedChecksum !== computedChecksum) {
      throw new Error(`Tar header checksum mismatch at offset ${offset}`);
    }
    const nameRaw = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefixRaw = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw;
    if (
      !name ||
      name.startsWith("/") ||
      name.includes("\\") ||
      name.split("/").some(seg => seg === ".." || seg === "")
    ) {
      throw new Error(`Unsafe tar entry path: ${name}`);
    }
    const typeFlag = header[156];
    if (typeFlag !== 0x30 && typeFlag !== 0x00) {
      throw new Error(`Disallowed tar entry type (${typeFlag}) for ${name}`);
    }
    const sizeRaw = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = Number.parseInt(sizeRaw || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ARCHIVE_BYTES) {
      throw new Error(`Invalid tar entry size for ${name}`);
    }
    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuffer.byteLength) {
      throw new Error(`Truncated tar entry payload for ${name}`);
    }
    entries.push({ name, size, data: tarBuffer.subarray(dataStart, dataEnd) });
    offset = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }
  return entries;
}

function isForbiddenModulePath(posixPath) {
  return FORBIDDEN_IMPORT_SEGMENTS.some(seg => posixPath.includes(seg));
}

function createForbidServerModulesPlugin(repoRoot) {
  const normalizedRoot = toPosixPath(path.resolve(repoRoot));
  return {
    name: "forbid-server-modules",
    setup(buildApi) {
      buildApi.onResolve({ filter: /.*/ }, args => {
        if (FORBIDDEN_PACKAGES.some(prefix => args.path.startsWith(prefix))) {
          return {
            errors: [{ text: `Forbidden server package imported by agent bundle: ${args.path}` }]
          };
        }
        if (args.path.startsWith(".") && args.resolveDir) {
          const candidate = toPosixPath(path.resolve(args.resolveDir, args.path));
          if (candidate.startsWith(normalizedRoot) && isForbiddenModulePath(candidate)) {
            return {
              errors: [
                {
                  text: `Forbidden server module imported by agent bundle: ${args.path} (from ${args.importer})`
                }
              ]
            };
          }
        }
        return null;
      });
    }
  };
}

function readRepoVersion(repoRoot) {
  const versionFile = path.join(repoRoot, "VERSION");
  try {
    const raw = readFileSync(versionFile, "utf8").trim();
    if (raw) return raw;
  } catch {}
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  return String(pkg.version || "0.0.0");
}

function assertCleanMetafile(label, metafile, repoRoot) {
  const normalizedRoot = toPosixPath(path.resolve(repoRoot));
  for (const inputRel of Object.keys(metafile.inputs || {})) {
    const fullPosix = toPosixPath(path.resolve(repoRoot, inputRel));
    if (fullPosix.startsWith(normalizedRoot) && isForbiddenModulePath(fullPosix)) {
      throw new Error(`${label} pulled forbidden server input into bundle graph: ${inputRel}`);
    }
    if (FORBIDDEN_PACKAGES.some(prefix => inputRel.includes(prefix))) {
      throw new Error(`${label} pulled forbidden package into bundle graph: ${inputRel}`);
    }
  }
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Audits an output directory containing `manifest.json` and `agent-bundle.tgz`.
 */
export function auditAgentBundleDir({
  outDir,
  repoRoot = DEFAULT_REPO_ROOT,
  runSyntaxCheck = true
}) {
  const findings = [];
  const resolvedOut = path.resolve(outDir);
  const manifestPath = path.join(resolvedOut, MANIFEST_FILENAME);
  const bundlePath = path.join(resolvedOut, BUNDLE_FILENAME);

  let manifest = null;
  try {
    const manifestStat = lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      findings.push("manifest.json is a symlink or not a regular file");
      return { ok: false, findings, manifest: null, entries: [] };
    }
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    findings.push(`Failed to read/parse manifest.json: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, findings, manifest: null, entries: [] };
  }

  const requiredKeys = [
    "agentVersion",
    "minAgentVersion",
    "nodeMinVersion",
    "filename",
    "sha256",
    "sizeBytes",
    "builtAt"
  ];
  const actualKeys = Object.keys(manifest).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify([...requiredKeys].sort())) {
    findings.push(`manifest.json keys mismatch: ${actualKeys.join(", ")}`);
  }
  if (manifest.filename !== BUNDLE_FILENAME) {
    findings.push(`manifest.json filename must be ${BUNDLE_FILENAME}`);
  }
  if (typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    findings.push("manifest.json sha256 must be a 64-character lowercase hex digest");
  }
  if (!Number.isSafeInteger(manifest.sizeBytes) || manifest.sizeBytes <= 0 || manifest.sizeBytes > MAX_ARCHIVE_BYTES) {
    findings.push("manifest.json sizeBytes is invalid");
  }
  if (typeof manifest.agentVersion !== "string" || !manifest.agentVersion.trim()) {
    findings.push("manifest.json agentVersion is missing");
  }
  if (typeof manifest.minAgentVersion !== "string" || !manifest.minAgentVersion.trim()) {
    findings.push("manifest.json minAgentVersion is missing");
  }
  if (typeof manifest.nodeMinVersion !== "string" || !manifest.nodeMinVersion.trim()) {
    findings.push("manifest.json nodeMinVersion is missing");
  }

  let archiveBuf;
  try {
    const stat = lstatSync(bundlePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      findings.push("agent-bundle.tgz is a symlink or not a regular file");
      return { ok: false, findings, manifest, entries: [] };
    }
    archiveBuf = readFileSync(bundlePath);
  } catch (err) {
    findings.push(`Failed to read agent-bundle.tgz: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, findings, manifest, entries: [] };
  }

  if (archiveBuf.byteLength !== manifest.sizeBytes) {
    findings.push(`Size mismatch: manifest=${manifest.sizeBytes}, actual=${archiveBuf.byteLength}`);
  }
  const actualSha = sha256Hex(archiveBuf);
  if (actualSha !== manifest.sha256) {
    findings.push(`SHA-256 mismatch: manifest=${manifest.sha256}, actual=${actualSha}`);
  }

  let entries = [];
  try {
    const tarBuf = gunzipSync(archiveBuf, { maxOutputLength: MAX_ARCHIVE_BYTES });
    entries = parseUstarEntries(tarBuf);
  } catch (err) {
    findings.push(`Archive unpack validation failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, findings, manifest, entries: [] };
  }

  const names = entries.map(e => e.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(EXPECTED_ENTRIES)) {
    findings.push(`Unexpected archive entry list: ${names.join(", ")}`);
  }

  const resolvedRoot = path.resolve(repoRoot);
  const rootPatterns = Array.from(
    new Set([
      resolvedRoot,
      toPosixPath(resolvedRoot),
      resolvedRoot.replace(/\\/g, "\\\\")
    ])
  )
    .filter(p => p.length >= 4)
    .map(p => ({ name: "dev_workspace_path", re: new RegExp(escapeRegExp(p), "i") }));

  const rules = [...FORBIDDEN_CONTENT_RULES, ...rootPatterns];
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    for (const ext of FORBIDDEN_EXTENSIONS) {
      if (lower.endsWith(ext)) {
        findings.push(`Disallowed file extension in archive: ${entry.name}`);
      }
    }
    if (isForbiddenModulePath(`/${lower}`)) {
      findings.push(`Disallowed server path in archive: ${entry.name}`);
    }
    const text = entry.data.toString("utf8");
    for (const rule of rules) {
      const match = rule.re.exec(text);
      if (match) {
        findings.push(`Forbidden content (${rule.name}) detected in ${entry.name}: ${match[0].slice(0, 48)}`);
      }
    }
    if (entry.name === "package.json") {
      try {
        const parsedPkg = JSON.parse(text);
        if (parsedPkg.type !== "module") {
          findings.push("Bundled package.json must declare type=module");
        }
      } catch {
        findings.push("Bundled package.json is not valid JSON");
      }
    }
  }

  if (runSyntaxCheck && findings.length === 0) {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "nomsod-mini-agent-check-"));
    try {
      for (const jsName of JS_ENTRIES) {
        const found = entries.find(e => e.name === jsName);
        if (!found) continue;
        const target = path.join(tmpDir, jsName);
        writeFileSync(target, found.data);
        try {
          execFileSync(process.execPath, ["--check", target], { stdio: "pipe" });
        } catch (err) {
          findings.push(
            `Syntax check failed for ${jsName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    manifest,
    entries: entries.map(e => ({ name: e.name, size: e.size }))
  };
}

async function bundleEntry(repoRoot, entryRelPath, label) {
  const result = await esbuild({
    entryPoints: [path.join(repoRoot, entryRelPath)],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    sourcemap: false,
    metafile: true,
    write: false,
    external: ["bufferutil", "utf-8-validate"],
    banner: { js: ESM_CJS_BANNER },
    plugins: [createForbidServerModulesPlugin(repoRoot)]
  });
  assertCleanMetafile(label, result.metafile, repoRoot);
  const file = result.outputFiles[0];
  if (!file) {
    throw new Error(`esbuild produced no output for ${entryRelPath}`);
  }
  return Buffer.from(file.contents);
}

function writeFileAtomic(targetPath, data) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, targetPath);
}

/**
 * Bundles the Nomsod Mini standalone Agent (`agent-bundle.mjs` + `worker-bundle.mjs`), writes
 * deterministic `agent-bundle.tgz` and `manifest.json`, and enforces the bundle audit gate.
 */
export async function buildAgentBundle({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir = path.join(repoRoot, "dist", "mini-agent"),
  minAgentVersion,
  builtAt = new Date().toISOString()
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedOut = path.resolve(outDir);
  const agentVersion = readRepoVersion(resolvedRoot);
  const effectiveMinVersion = minAgentVersion || process.env.NOMSOD_MINI_MIN_AGENT_VERSION || agentVersion;

  const [agentCode, workerCode] = await Promise.all([
    bundleEntry(resolvedRoot, "src/bootstrap/agent.ts", "agent-bundle.mjs"),
    bundleEntry(resolvedRoot, "src/agent/worker-main.ts", "worker-bundle.mjs")
  ]);

  const bundlePackageJson = `${JSON.stringify(
    {
      name: "nomsod-mini-agent",
      version: agentVersion,
      private: true,
      type: "module",
      main: "agent-bundle.mjs",
      engines: { node: ">=22" }
    },
    null,
    2
  )}\n`;

  const tgzBuffer = createDeterministicTarGz([
    { name: "VERSION", data: Buffer.from(`${agentVersion}\n`, "utf8") },
    { name: "agent-bundle.mjs", data: agentCode },
    { name: "package.json", data: Buffer.from(bundlePackageJson, "utf8") },
    { name: "worker-bundle.mjs", data: workerCode }
  ]);

  const manifest = {
    agentVersion,
    minAgentVersion: effectiveMinVersion,
    nodeMinVersion: "22",
    filename: BUNDLE_FILENAME,
    sha256: sha256Hex(tgzBuffer),
    sizeBytes: tgzBuffer.byteLength,
    builtAt
  };

  mkdirSync(resolvedOut, { recursive: true });
  writeFileAtomic(path.join(resolvedOut, BUNDLE_FILENAME), tgzBuffer);
  writeFileAtomic(path.join(resolvedOut, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);

  const audit = auditAgentBundleDir({ outDir: resolvedOut, repoRoot: resolvedRoot, runSyntaxCheck: true });
  if (!audit.ok) {
    throw new Error(`Agent bundle audit failed:\n- ${audit.findings.join("\n- ")}`);
  }
  return audit;
}

function parseCli(argv) {
  const opts = {
    auditOnly: false,
    json: false,
    outDir: path.join(DEFAULT_REPO_ROOT, "dist", "mini-agent"),
    minAgentVersion: undefined
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--audit-only") {
      opts.auditOnly = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--out-dir") {
      opts.outDir = path.resolve(argv[++i] ?? "");
    } else if (arg === "--min-agent-version") {
      opts.minAgentVersion = argv[++i];
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryArg === __filename) {
  try {
    const opts = parseCli(process.argv.slice(2));
    const report = opts.auditOnly
      ? auditAgentBundleDir({ outDir: opts.outDir, repoRoot: DEFAULT_REPO_ROOT, runSyntaxCheck: true })
      : await buildAgentBundle({
          repoRoot: DEFAULT_REPO_ROOT,
          outDir: opts.outDir,
          minAgentVersion: opts.minAgentVersion
        });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (report.ok) {
      const m = report.manifest;
      process.stdout.write(
        `[mini-agent-bundle] OK version=${m.agentVersion} size=${m.sizeBytes} sha256=${m.sha256}\n`
      );
      for (const entry of report.entries) {
        process.stdout.write(`  - ${entry.name} (${entry.size} bytes)\n`);
      }
    } else {
      process.stderr.write("[mini-agent-bundle] AUDIT FAILED:\n");
      for (const finding of report.findings) {
        process.stderr.write(`  - ${finding}\n`);
      }
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(
      `[mini-agent-bundle] ERROR: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
  }
}

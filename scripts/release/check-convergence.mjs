#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MINI_MANIFEST_URL,
  callLocalControlApi,
  countPorcelainZRecords,
  detectMiniDrift,
  fetchJsonNoRedirect,
  resolveRuntimeControlConfig,
  stripBom
} from "./release-utils.mjs";

export function buildLocalNodeNames(candidates = []) {
  const names = new Set();
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed) names.add(trimmed);
  }
  return names;
}

export function matchesLocalNode(node, localNames) {
  if (!node || !localNames || localNames.size === 0) return false;
  for (const candidate of [node.name, node.hostname]) {
    if (typeof candidate !== "string") continue;
    const lower = candidate.trim().toLowerCase();
    if (lower && localNames.has(lower)) return true;
  }
  return false;
}

function defaultRuntimeRoot() {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "Nomsod MCP");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Nomsod MCP");
  }
  return path.join(os.homedir(), ".local", "share", "nomsod-mcp");
}

function readLocalManifest(runtimeRoot, name) {
  const p = path.join(runtimeRoot, "data", "distribution", "releases", "latest", name);
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(p, "utf8")));
    return {
      source: "local-dist",
      version: typeof parsed.version === "string" ? parsed.version : "?",
      publishedAt: typeof parsed.publishedAt === "string" ? parsed.publishedAt : null
    };
  } catch {
    return null;
  }
}

async function readChannelManifest(runtimeRoot, publicBase, name) {
  const local = readLocalManifest(runtimeRoot, name);
  if (local) return local;
  const fetched = await fetchJsonNoRedirect(`${publicBase.replace(/\/+$/, "")}/releases/latest/${name}`, 4_000);
  if (fetched.ok && fetched.json && typeof fetched.json === "object") {
    return {
      source: "public-https",
      version: typeof fetched.json.version === "string" ? fetched.json.version : "?",
      publishedAt: typeof fetched.json.publishedAt === "string" ? fetched.json.publishedAt : null
    };
  }
  return { source: "error", version: "?", publishedAt: null, error: fetched.error || "unavailable" };
}

function readGitSummary(rootDir) {
  if (!fs.existsSync(path.join(rootDir, ".git"))) return null;
  const run = args =>
    execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }).trim();
  try {
    const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
    const sha = run(["rev-parse", "--short", "HEAD"]);
    const dirtyRaw = execFileSync("git", ["-c", "core.quotepath=false", "status", "--porcelain", "-z"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const dirtyCount = countPorcelainZRecords(dirtyRaw);
    let ahead = null;
    let behind = null;
    try {
      const counts = run(["rev-list", "--left-right", "--count", "HEAD...origin/main"]).split(/\s+/);
      ahead = Number(counts[0] || 0);
      behind = Number(counts[1] || 0);
    } catch {
      // No origin/main tracking ref.
    }
    return { branch, sha, dirtyCount, ahead, behind };
  } catch {
    return null;
  }
}

export async function collectConvergenceSnapshot(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const runtimeRoot = path.resolve(options.runtimeRoot || defaultRuntimeRoot());
  const publicBase = (options.publicBase || "https://mcp.nomsod.net").replace(/\/+$/, "");
  const miniManifestUrl = options.miniManifestUrl || DEFAULT_MINI_MANIFEST_URL;
  const versionFile = path.join(rootDir, "VERSION");
  const repoVersion = fs.existsSync(versionFile) ? stripBom(fs.readFileSync(versionFile, "utf8")).trim() : null;
  const expectedVersion = options.expectedVersion || repoVersion || "";
  const cfg = resolveRuntimeControlConfig(runtimeRoot);

  const skipLocal = Boolean(options.skipLocal);
  const formattedHost =
    cfg.gatewayHost.includes(":") && !cfg.gatewayHost.startsWith("[")
      ? `[${cfg.gatewayHost}]`
      : cfg.gatewayHost;
  const localHealthPromise =
    Number.isInteger(cfg.gatewayPort) && cfg.gatewayPort >= 1 && cfg.gatewayPort <= 65535
      ? fetchJsonNoRedirect(`http://${formattedHost}:${cfg.gatewayPort}/health`, 3_000)
      : Promise.resolve({ ok: false, error: "invalid_gateway_port" });

  const [winManifest, macManifest, supportManifest, localHealth, devicesRes, runtimeRes, leaseRes, mini] =
    await Promise.all([
      readChannelManifest(runtimeRoot, publicBase, "windows.json"),
      readChannelManifest(runtimeRoot, publicBase, "macos.json"),
      readChannelManifest(runtimeRoot, publicBase, "support-windows.json"),
      localHealthPromise,
      callLocalControlApi({ runtimeRoot, method: "GET", urlPath: "/devices?include=core", timeoutMs: 4_000 }),
      callLocalControlApi({ runtimeRoot, method: "GET", urlPath: "/runtime", timeoutMs: 4_000 }),
      callLocalControlApi({ runtimeRoot, method: "GET", urlPath: "/cluster/update-lease", timeoutMs: 3_000 }),
      detectMiniDrift({ rootDir, manifestUrl: miniManifestUrl, timeoutMs: 4_000 })
    ]);

  const devicesOk = Boolean(devicesRes.ok);
  const rawDevices = Array.isArray(devicesRes.json?.devices)
    ? devicesRes.json.devices
    : Array.isArray(devicesRes.json)
      ? devicesRes.json
      : [];
  const coreNodes = rawDevices
    .filter(d => d && typeof d === "object" && !d.isSupportGuest && !d.isSshTarget && !d.isMiniNode && !d.isMiniDevice)
    .map(d => ({
      name: String(d.displayName || d.hostname || "unknown"),
      hostname: typeof d.hostname === "string" && d.hostname.trim() ? d.hostname.trim() : null,
      platform: `${d.platform || "?"}/${d.arch || "?"}`,
      version: String(d.version || "?"),
      online: Boolean(d.online),
      skippedLocal: false
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const peerHubs = Array.isArray(runtimeRes.json?.cluster?.peers)
    ? runtimeRes.json.cluster.peers.map(p => ({
        name: String(p.gatewayNode || p.nodeName || p.url || "peer"),
        reachable: Boolean(p.reachable),
        tunnelReady: Boolean(p.tunnelReady),
        version: typeof p.version === "string" ? p.version : "-"
      }))
    : [];

  const localGateway = localHealth.ok
    ? {
        reachable: true,
        nodeName: cfg.nodeName || String(runtimeRes.json?.nodeName || os.hostname()),
        version: String(localHealth.json?.version || "?"),
        tunnelReady: Boolean(localHealth.json?.tunnelReady),
        readyTunnelPeers: Number(localHealth.json?.cluster?.readyTunnelPeers ?? 0)
      }
    : {
        reachable: false,
        nodeName: cfg.nodeName || os.hostname(),
        version: "?",
        tunnelReady: false,
        readyTunnelPeers: 0,
        error: localHealth.error
      };

  const osHost = os.hostname();
  const localNames = buildLocalNodeNames([cfg.nodeName, runtimeRes.json?.nodeName, osHost, osHost.split(".")[0]]);
  for (const node of coreNodes) {
    if (skipLocal && matchesLocalNode(node, localNames)) {
      node.skippedLocal = true;
    }
  }
  const lagging = [];
  if (expectedVersion) {
    if (winManifest.version !== expectedVersion) lagging.push(`manifest:windows=${winManifest.version}`);
    if (macManifest.version !== expectedVersion) lagging.push(`manifest:macos=${macManifest.version}`);
    if (supportManifest.version !== expectedVersion) lagging.push(`manifest:support-windows=${supportManifest.version}`);
    if (!skipLocal) {
      if (!localGateway.reachable) {
        lagging.push(`hub:${localGateway.nodeName}=unreachable`);
      } else if (localGateway.version !== expectedVersion) {
        lagging.push(`hub:${localGateway.nodeName}=${localGateway.version}`);
      }
    }
    if (!devicesOk) {
      lagging.push(`devices:error=${devicesRes.error || `http_${devicesRes.status}`}`);
    }
    for (const peer of peerHubs) {
      if (peer.reachable && peer.version !== "-" && peer.version !== "?" && peer.version !== expectedVersion) {
        lagging.push(`hub:${peer.name}=${peer.version}`);
      }
    }
    for (const node of coreNodes) {
      if (node.skippedLocal) {
        continue;
      }
      if (node.online && node.version !== expectedVersion) {
        lagging.push(`node:${node.name}=${node.version}`);
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    expectedVersion,
    repoVersion,
    skipLocal,
    localNames: Array.from(localNames),
    git: readGitSummary(rootDir),
    channels: {
      windows: winManifest,
      macos: macManifest,
      supportWindows: supportManifest
    },
    localGateway,
    devicesOk,
    devicesError: devicesOk ? undefined : devicesRes.error || `HTTP ${devicesRes.status}`,
    peerHubs,
    coreNodes,
    updateLease: leaseRes.ok ? leaseRes.json?.lease ?? null : null,
    mini: {
      agentVersion: mini.agentVersion,
      minAgentVersion: mini.minAgentVersion,
      builtAt: mini.builtAt,
      codeDrift: mini.codeDrift,
      versionMismatch: mini.versionMismatch,
      reachable: mini.manifestReachable,
      changedFilesSinceBuild: mini.changedFilesSinceBuild,
      dirtyMiniFiles: mini.dirtyMiniFiles
    },
    converged: Boolean(expectedVersion) && lagging.length === 0,
    lagging
  };
}

function formatTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i] ?? "").length)));
  const fmt = cols => cols.map((c, i) => String(c ?? "").padEnd(widths[i])).join("  ");
  return [fmt(headers), fmt(widths.map(w => "-".repeat(w))), ...rows.map(fmt)].join("\n");
}

export function renderConvergenceText(snap) {
  const lines = [];
  const gitInfo = snap.git
    ? `${snap.git.branch}@${snap.git.sha}` +
      (snap.git.dirtyCount > 0 ? ` dirty=${snap.git.dirtyCount}` : " clean") +
      (snap.git.ahead !== null ? ` (ahead=${snap.git.ahead} behind=${snap.git.behind})` : "")
    : "no-git";
  lines.push(`Target version: ${snap.expectedVersion || "?"} | Repo: ${snap.repoVersion || "?"} | Git: ${gitInfo}`);

  const rows = [
    ["manifest/windows", snap.channels.windows.source, snap.channels.windows.version, snap.channels.windows.version === snap.expectedVersion ? "MATCH" : "LAG"],
    ["manifest/macos", snap.channels.macos.source, snap.channels.macos.version, snap.channels.macos.version === snap.expectedVersion ? "MATCH" : "LAG"],
    ["manifest/support-win", snap.channels.supportWindows.source, snap.channels.supportWindows.version, snap.channels.supportWindows.version === snap.expectedVersion ? "MATCH" : "LAG"],
    [
      `hub/${snap.localGateway.nodeName}`,
      snap.localGateway.reachable ? (snap.localGateway.tunnelReady ? "tunnel:ready" : "tunnel:down") : "unreachable",
      snap.localGateway.version,
      snap.localGateway.reachable && snap.localGateway.version === snap.expectedVersion
        ? "MATCH"
        : snap.skipLocal
          ? "SKIPPED"
          : "LAG"
    ]
  ];
  for (const peer of snap.peerHubs) {
    rows.push([
      `peer/${peer.name}`,
      peer.reachable ? (peer.tunnelReady ? "tunnel:ready" : "tunnel:down") : "unreachable",
      peer.version,
      !peer.reachable
        ? "OFFLINE"
        : peer.version === "-" || peer.version === "?"
          ? "UNKNOWN"
          : peer.version === snap.expectedVersion
            ? "MATCH"
            : "LAG"
    ]);
  }
  if (snap.devicesOk === false) {
    rows.push(["nodes/core", snap.devicesError || "query failed", "-", "ERROR"]);
  }
  const localNameSet = Array.isArray(snap.localNames) ? buildLocalNodeNames(snap.localNames) : null;
  for (const node of snap.coreNodes) {
    const isSkippedLocal = Boolean(node.skippedLocal || (snap.skipLocal && localNameSet && matchesLocalNode(node, localNameSet)));
    rows.push([
      `node/${node.name}`,
      `${node.platform} (${node.online ? "online" : "offline"})`,
      node.version,
      !node.online
        ? "OFFLINE"
        : node.version === snap.expectedVersion
          ? "MATCH"
          : isSkippedLocal
            ? "SKIPPED"
            : "LAG"
    ]);
  }
  const miniStatus = !snap.mini.reachable
    ? "UNREACHABLE"
    : snap.mini.codeDrift
      ? "CODE_DRIFT"
      : snap.mini.versionMismatch
        ? "NO_CODE_DRIFT"
        : "MATCH";
  rows.push([
    "mini/KKSM2",
    snap.mini.builtAt ? `built ${snap.mini.builtAt.slice(0, 19)}Z` : "mini.nomsod.net",
    snap.mini.agentVersion || "?",
    miniStatus
  ]);

  lines.push(formatTable(["Target", "State", "Version", "Status"], rows));
  if (snap.updateLease) {
    lines.push(
      `Active Hub update lease: holder=${snap.updateLease.nodeName} target=${snap.updateLease.targetVersion} confirmed=${snap.updateLease.confirmed}`
    );
  }
  lines.push(snap.converged ? "Status: CONVERGED" : `Status: WAITING (${snap.lagging.join(", ")})`);
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    runtimeRoot: defaultRuntimeRoot(),
    publicBase: "https://mcp.nomsod.net",
    miniManifestUrl: DEFAULT_MINI_MANIFEST_URL,
    expectedVersion: "",
    skipLocal: false,
    wait: false,
    timeout: 180,
    interval: 5,
    json: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") opts.root = argv[++i] || opts.root;
    else if (arg === "--runtime-root") opts.runtimeRoot = argv[++i] || opts.runtimeRoot;
    else if (arg === "--public-base") opts.publicBase = argv[++i] || opts.publicBase;
    else if (arg === "--mini-manifest-url") opts.miniManifestUrl = argv[++i] || opts.miniManifestUrl;
    else if (arg === "--expected-version") opts.expectedVersion = argv[++i] || "";
    else if (arg === "--skip-local") opts.skipLocal = true;
    else if (arg === "--wait") opts.wait = true;
    else if (arg === "--timeout") {
      const rawTimeout = argv[++i];
      const parsedTimeout = rawTimeout !== undefined && rawTimeout !== "" ? Number(rawTimeout) : NaN;
      opts.timeout = Number.isFinite(parsedTimeout) ? Math.max(5, parsedTimeout) : 180;
    } else if (arg === "--interval") {
      const rawInterval = argv[++i];
      const parsedInterval = rawInterval !== undefined && rawInterval !== "" ? Number(rawInterval) : NaN;
      opts.interval = Number.isFinite(parsedInterval) ? Math.max(1, parsedInterval) : 5;
    }
    else if (arg === "--json") opts.json = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const deadline = Date.now() + opts.timeout * 1_000;
  let lastSnap = await collectConvergenceSnapshot(opts);
  while (opts.wait && !lastSnap.converged && Date.now() < deadline) {
    if (!opts.json) {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
      process.stdout.write(`[wait ${remaining}s] pending: ${lastSnap.lagging.join(", ")}\n`);
    }
    await sleep(opts.interval * 1_000);
    lastSnap = await collectConvergenceSnapshot(opts);
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(lastSnap, null, 2) + "\n");
  } else {
    process.stdout.write(renderConvergenceText(lastSnap) + "\n");
  }
  if (opts.wait && !lastSnap.converged) {
    process.exit(1);
  }
}

const resolvedArgv = process.argv[1] ? path.resolve(process.argv[1]) : "";
const resolvedSelf = fileURLToPath(import.meta.url);
const isEntry = Boolean(
  resolvedArgv &&
    (process.platform === "win32"
      ? resolvedArgv.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedArgv === resolvedSelf)
);
if (isEntry) {
  main().catch(err => {
    process.stderr.write(`check-convergence error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

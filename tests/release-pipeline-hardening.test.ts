import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error ESM .mjs script without .d.ts
import { bumpSemver, readVersionParity, updateVersionFiles } from "../scripts/release/bump-version.mjs";
// @ts-expect-error ESM .mjs script without .d.ts
import { buildLocalNodeNames, matchesLocalNode, renderConvergenceText } from "../scripts/release/check-convergence.mjs";
// @ts-expect-error ESM .mjs script without .d.ts
import { callLocalControlApi, classifyMiniDrift, computeNativeCrateHash, computeNormalizedLockfileHash, countPorcelainZRecords, parseGitLogFilesAfter, parsePorcelainZ, resolveRuntimeControlConfig, stripCargoLockSelfVersion, stripCargoTomlPackageVersion } from "../scripts/release/release-utils.mjs";
import { signClusterToken } from "../src/shared/cluster-token.js";
import { PEER_SYNC_TOKEN_PREFIX, sha256Utf8, verifyPeerResponseSig } from "../src/supervisor/cluster-sync-utils.js";
import { createDistributionPeerResolver } from "../src/supervisor/distribution-peers.js";
import { UpdateLeaseCoordinator, createClusterUpdateService } from "../src/supervisor/update-coordinator.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(".");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("release-utils hashing and Mini drift classification", () => {
  it("ignores root workspace version in package-lock.json while hashing dependency changes", () => {
    const base = JSON.stringify({
      name: "nomsod-mcp",
      version: "0.4.149",
      lockfileVersion: 3,
      packages: {
        "": { name: "nomsod-mcp", version: "0.4.149" },
        "node_modules/ws": { version: "8.22.0", integrity: "sha512-aaa" }
      }
    });
    const bumped = JSON.stringify({
      name: "nomsod-mcp",
      version: "0.4.150",
      lockfileVersion: 3,
      packages: {
        "": { name: "nomsod-mcp", version: "0.4.150" },
        "node_modules/ws": { version: "8.22.0", integrity: "sha512-aaa" }
      }
    });
    const depChanged = JSON.stringify({
      name: "nomsod-mcp",
      version: "0.4.150",
      lockfileVersion: 3,
      packages: {
        "": { name: "nomsod-mcp", version: "0.4.150" },
        "node_modules/ws": { version: "8.22.1", integrity: "sha512-bbb" }
      }
    });

    expect(computeNormalizedLockfileHash(base)).toBe(computeNormalizedLockfileHash(bumped));
    expect(computeNormalizedLockfileHash(base)).not.toBe(computeNormalizedLockfileHash(depChanged));
  });

  it("ignores crate package version while catching dependency or Rust source edits", () => {
    const dir = makeTempDir("nomsod-native-hash-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "Cargo.toml"),
      '[package]\nname = "nomsod-native"\nversion = "0.4.149"\n\n[dependencies]\nserde = { version = "1.0" }\n'
    );
    fs.writeFileSync(
      path.join(dir, "Cargo.lock"),
      '[[package]]\nname = "nomsod-native"\nversion = "0.4.149"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n'
    );
    fs.writeFileSync(path.join(dir, "src", "main.rs"), "fn main() {}\n");

    const h1 = computeNativeCrateHash(dir);
    fs.writeFileSync(
      path.join(dir, "Cargo.toml"),
      '[package]\nname = "nomsod-native"\nversion = "0.4.150"\n\n[dependencies]\nserde = { version = "1.0" }\n'
    );
    fs.writeFileSync(
      path.join(dir, "Cargo.lock"),
      '[[package]]\nname = "nomsod-native"\nversion = "0.4.150"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n'
    );
    expect(computeNativeCrateHash(dir)).toBe(h1);

    fs.writeFileSync(path.join(dir, "src", "main.rs"), 'fn main() { println!("hi"); }\n');
    expect(computeNativeCrateHash(dir)).not.toBe(h1);

    expect(stripCargoTomlPackageVersion('[package]\nversion = "1.2.3"\n[dependencies]\nversion = "9.9.9"\n')).toContain(
      'version = "9.9.9"'
    );
    expect(stripCargoLockSelfVersion('[[package]]\nname = "other"\nversion = "2.0.0"\n')).toContain('version = "2.0.0"');
  });

  it("classifies only Mini-related paths as Mini drift", () => {
    const matched = classifyMiniDrift([
      "src/gateway/oauth.ts",
      "scripts/release/publish.ps1",
      "src\\mini\\server.ts",
      "deploy/nomsod-mini/Dockerfile",
      "scripts/mini/build-agent-bundle.mjs",
      "scripts/windows/NomsodMiniControl.cs",
      "scripts/macos/NomsodMiniMenuBar.swift",
      "src/bootstrap/mini.ts"
    ]);
    expect(matched).toEqual([
      "deploy/nomsod-mini/Dockerfile",
      "scripts/macos/NomsodMiniMenuBar.swift",
      "scripts/mini/build-agent-bundle.mjs",
      "scripts/windows/NomsodMiniControl.cs",
      "src/bootstrap/mini.ts",
      "src/mini/server.ts"
    ]);
    expect(classifyMiniDrift(["src/supervisor/main.ts", "VERSION"])).toEqual([]);
  });

  it("preserves leading space on first porcelain -z entry and extracts rename pairs", () => {
    const raw = " M src/mini/server.ts\0R  src/mini/new.ts\0src/mini/old.ts\0?? src/gateway/other.ts\0";
    expect(parsePorcelainZ(raw)).toEqual([
      "src/mini/server.ts",
      "src/mini/new.ts",
      "src/mini/old.ts",
      "src/gateway/other.ts"
    ]);
    expect(classifyMiniDrift(parsePorcelainZ(raw))).toEqual([
      "src/mini/new.ts",
      "src/mini/old.ts",
      "src/mini/server.ts"
    ]);
    expect(countPorcelainZRecords(raw)).toBe(3);
  });

  it("handles UTF-8 BOM lockfiles, relative control key paths, missing CLI flag values, and sync http.request errors", async () => {
    const rawLock = JSON.stringify({
      name: "nomsod-mcp",
      version: "0.4.149",
      lockfileVersion: 3,
      packages: { "": { name: "nomsod-mcp", version: "0.4.149" } }
    });
    expect(computeNormalizedLockfileHash(`\uFEFF${rawLock}`)).toBe(computeNormalizedLockfileHash(rawLock));

    const dir = makeTempDir("nomsod-ctrl-rel-");
    fs.mkdirSync(path.join(dir, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(dir, "secrets", "control.key"), "rel-secret-key\n");
    fs.writeFileSync(path.join(dir, ".env"), "NOMSOD_CONTROL_PORT=3221\nNOMSOD_CONTROL_KEY_PATH=secrets/control.key\n");
    expect(resolveRuntimeControlConfig(dir).controlKey).toBe("rel-secret-key");

    fs.writeFileSync(path.join(dir, ".env"), "NOMSOD_CONTROL_PORT=3221\nNOMSOD_CONTROL_KEY=bad\u0001key\n");
    const invalidHeaderRes = await callLocalControlApi({ runtimeRoot: dir, urlPath: "/cluster/update-lease", timeoutMs: 500 });
    expect(invalidHeaderRes.ok).toBe(false);
    expect(invalidHeaderRes.status).toBe(0);

    const utilsPath = path.join(REPO_ROOT, "scripts/release/release-utils.mjs");
    let flagFailed = false;
    try {
      await execFileAsync(
        process.execPath,
        [utilsPath, "control-call", "--runtime-root", dir, "--body-base64", "--timeout", "4000"],
        { encoding: "utf8", windowsHide: true }
      );
    } catch {
      flagFailed = true;
    }
    expect(flagFailed).toBe(true);

    const lockFile = path.join(dir, "package-lock.json");
    fs.writeFileSync(lockFile, rawLock, "utf8");
    const entryArg = process.platform === "win32" ? utilsPath.toLowerCase() : utilsPath;
    const { stdout } = await execFileAsync(process.execPath, [entryArg, "lock-hash", lockFile], {
      encoding: "utf8",
      windowsHide: true
    });
    expect(stdout.trim()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches local node by hostname or display name and renders SKIPPED when skipLocal is active", () => {
    const localNames = buildLocalNodeNames(["Undie-Hub", "UNDIE.local", "undie"]);
    expect(matchesLocalNode({ name: "Undie Desktop", hostname: "undie.local" }, localNames)).toBe(true);
    expect(matchesLocalNode({ name: "undie-hub", hostname: "other" }, localNames)).toBe(true);
    expect(matchesLocalNode({ name: "mac", hostname: "mac.local" }, localNames)).toBe(false);

    const text = renderConvergenceText({
      expectedVersion: "0.4.150",
      repoVersion: "0.4.150",
      skipLocal: true,
      localNames: Array.from(localNames),
      git: null,
      channels: {
        windows: { source: "local-dist", version: "0.4.150" },
        macos: { source: "local-dist", version: "0.4.150" },
        supportWindows: { source: "local-dist", version: "0.4.150" }
      },
      localGateway: { reachable: true, nodeName: "Undie-Hub", version: "0.4.149", tunnelReady: true },
      devicesOk: true,
      peerHubs: [],
      coreNodes: [
        { name: "Undie Desktop", hostname: "undie.local", platform: "win32/x64", version: "0.4.149", online: true, skippedLocal: true },
        { name: "mac", hostname: "mac.local", platform: "darwin/arm64", version: "0.4.150", online: true, skippedLocal: false }
      ],
      updateLease: null,
      mini: { reachable: true, codeDrift: false, versionMismatch: false, agentVersion: "0.4.150", builtAt: null },
      converged: true,
      lagging: []
    });
    expect(text).toMatch(/hub\/Undie-Hub.*SKIPPED/);
    expect(text).toMatch(/node\/Undie Desktop.*SKIPPED/);
    expect(text).toMatch(/node\/mac.*MATCH/);
    expect(text).toContain("Status: CONVERGED");
  });

  it("filters git log Mini drift files strictly after builtAtMs", () => {
    const builtAtMs = Date.parse("2026-12-13T10:00:00Z");
    const rawLog = [
      "@@@aaa1111|2026-12-13T10:00:00Z",
      "src/mini/equal.ts",
      "@@@bbb2222|2026-12-13T09:59:59Z",
      "src/mini/older.ts",
      "@@@ccc3333|2026-12-13T10:00:01Z",
      "src/mini/newer.ts",
      "src/gateway/ignored.ts"
    ].join("\n");
    expect(parseGitLogFilesAfter(rawLog, builtAtMs)).toEqual(["src/mini/newer.ts"]);
  });

  it("rejects invalid control ports and unsafe URL paths in callLocalControlApi", async () => {
    const dir = makeTempDir("nomsod-ctrl-cfg-");
    fs.writeFileSync(path.join(dir, ".env"), "NOMSOD_CONTROL_PORT=abc\nNOMSOD_CONTROL_KEY=test-key\n");
    const badPort = await callLocalControlApi({ runtimeRoot: dir, urlPath: "/cluster/update-lease" });
    expect(badPort).toEqual({ ok: false, status: 0, error: "invalid_control_port" });

    fs.writeFileSync(path.join(dir, ".env"), "NOMSOD_CONTROL_PORT=3221\nNOMSOD_CONTROL_KEY=test-key\n");
    expect(await callLocalControlApi({ runtimeRoot: dir, urlPath: "cluster/update-lease" })).toEqual({
      ok: false,
      status: 0,
      error: "invalid_url_path"
    });
    expect(await callLocalControlApi({ runtimeRoot: dir, urlPath: "//evil.local/x" })).toEqual({
      ok: false,
      status: 0,
      error: "invalid_url_path"
    });
    expect(await callLocalControlApi({ runtimeRoot: dir, urlPath: "/ok\r\nX-Inject: 1" })).toEqual({
      ok: false,
      status: 0,
      error: "invalid_url_path"
    });
  });

  it.skipIf(process.platform !== "win32")(
    "passes control-call --body-base64 intact through Windows PowerShell 5.1",
    async () => {
      const received: { key?: string; body?: string; url?: string } = {};
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", c => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          received.key = String(req.headers["x-nomsod-control-key"] || "");
          received.body = Buffer.concat(chunks).toString("utf8");
          received.url = req.url;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, echo: JSON.parse(received.body) }));
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const runtimeDir = makeTempDir("nomsod-ps51-ctrl-");
        fs.writeFileSync(path.join(runtimeDir, ".env"), `NOMSOD_CONTROL_PORT=${port}\nNOMSOD_CONTROL_KEY=k-secret-1\n`);
        const utilsPath = path.join(REPO_ROOT, "scripts/release/release-utils.mjs");
        const psCode = [
          "$json = @{ reason = 'release_published'; targetVersion = '0.4.150' } | ConvertTo-Json -Compress",
          "$b64 = [Convert]::ToBase64String((New-Object Text.UTF8Encoding($false)).GetBytes($json))",
          `& node '${utilsPath.replace(/'/g, "''")}' control-call --runtime-root '${runtimeDir.replace(/'/g, "''")}' --method POST --path /cluster/update-nudge-peers --body-base64 $b64 --timeout 4000`
        ].join("\n");
        const encoded = Buffer.from(psCode, "utf16le").toString("base64");
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
          { encoding: "utf8", windowsHide: true }
        );
        const parsed = JSON.parse(stdout.trim());
        expect(parsed.ok).toBe(true);
        expect(parsed.status).toBe(200);
        expect(received.key).toBe("k-secret-1");
        expect(received.url).toBe("/cluster/update-nudge-peers");
        expect(JSON.parse(received.body || "{}")).toEqual({
          reason: "release_published",
          targetVersion: "0.4.150"
        });
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  );
});

describe("bump-version.mjs atomic 5-file version bump", () => {
  function seedVersionFixture(version: string, cargoLockVersion = version): string {
    const dir = makeTempDir("nomsod-bump-");
    fs.mkdirSync(path.join(dir, "native", "nomsod-native"), { recursive: true });
    fs.writeFileSync(path.join(dir, "VERSION"), `${version}\n`);
    fs.writeFileSync(path.join(dir, "package.json"), `{\n  "name": "nomsod-mcp",\n  "version": "${version}"\n}\n`);
    fs.writeFileSync(
      path.join(dir, "package-lock.json"),
      `{\n  "name": "nomsod-mcp",\n  "version": "${version}",\n  "packages": {\n    "": {\n      "name": "nomsod-mcp",\n      "version": "${version}"\n    }\n  }\n}\n`
    );
    fs.writeFileSync(
      path.join(dir, "native", "nomsod-native", "Cargo.toml"),
      `[package]\nname = "nomsod-native"\nversion = "${version}"\nedition = "2021"\n`
    );
    fs.writeFileSync(
      path.join(dir, "native", "nomsod-native", "Cargo.lock"),
      `[[package]]\nname = "nomsod-native"\nversion = "${cargoLockVersion}"\n`
    );
    return dir;
  }

  it("computes patch, minor, major, and explicit semver targets", () => {
    expect(bumpSemver("0.4.149", "patch")).toBe("0.4.150");
    expect(bumpSemver("0.4.149", "minor")).toBe("0.5.0");
    expect(bumpSemver("0.4.149", "major")).toBe("1.0.0");
    expect(bumpSemver("0.4.149", "0.9.1")).toBe("0.9.1");
  });

  it("updates all 5 version files cleanly and validates parity", () => {
    const dir = seedVersionFixture("0.4.149");
    const res = updateVersionFiles(dir, "patch");
    expect(res.previousVersion).toBe("0.4.149");
    expect(res.version).toBe("0.4.150");
    expect(res.updatedFiles).toHaveLength(5);
    const parity = readVersionParity(dir);
    expect(parity.ok).toBe(true);
    expect(parity.version).toBe("0.4.150");
  });

  it("refuses to bump when any version file is out of sync", () => {
    const dir = seedVersionFixture("0.4.149", "0.4.148");
    expect(() => updateVersionFiles(dir, "patch")).toThrow(/parity mismatch/i);
  });

  it("updates package-lock.json when packages[''] has nested objects before version", () => {
    const dir = seedVersionFixture("0.4.149");
    fs.writeFileSync(
      path.join(dir, "package-lock.json"),
      [
        "{",
        '  "name": "nomsod-mcp",',
        '  "meta": { "version": "0.4.149" },',
        '  "version": "0.4.149",',
        '  "packages": {',
        '    "": {',
        '      "name": "nomsod-mcp",',
        '      "dependencies": { "ws": "8.22.0", "nested": { "version": "0.4.149" } },',
        '      "version": "0.4.149"',
        "    }",
        "  }",
        "}",
        ""
      ].join("\n")
    );
    const res = updateVersionFiles(dir, "patch");
    expect(res.version).toBe("0.4.150");
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
    expect(parsed.version).toBe("0.4.150");
    expect(parsed.meta.version).toBe("0.4.149");
    expect(parsed.packages[""].version).toBe("0.4.150");
    expect(parsed.packages[""].dependencies.nested.version).toBe("0.4.149");
  });

  it("handles UTF-8 BOM-prefixed package.json and package-lock.json while preserving BOM on write", () => {
    const dir = seedVersionFixture("0.4.149");
    const pkgPath = path.join(dir, "package.json");
    const lockPath = path.join(dir, "package-lock.json");
    fs.writeFileSync(pkgPath, `\uFEFF${fs.readFileSync(pkgPath, "utf8")}`, "utf8");
    fs.writeFileSync(lockPath, `\uFEFF${fs.readFileSync(lockPath, "utf8")}`, "utf8");

    expect(readVersionParity(dir).ok).toBe(true);
    const res = updateVersionFiles(dir, "patch");
    expect(res.version).toBe("0.4.150");
    const updatedPkg = fs.readFileSync(pkgPath, "utf8");
    const updatedLock = fs.readFileSync(lockPath, "utf8");
    expect(updatedPkg.startsWith("\uFEFF")).toBe(true);
    expect(updatedLock.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(updatedPkg.slice(1)).version).toBe("0.4.150");
    expect(JSON.parse(updatedLock.slice(1)).packages[""].version).toBe("0.4.150");
  });
});

describe("UpdateLeaseCoordinator and cluster rolling-update service", () => {
  it("grants, denies conflicting peer, renews for holder, expires past TTL, and breaks tentative ties", () => {
    let clock = 1_000_000;
    const coord = new UpdateLeaseCoordinator({ now: () => clock, defaultTtlMs: 60_000 });

    const first = coord.tryAcquire({ nodeName: "Undie", targetVersion: "0.4.150", confirmed: false });
    expect(first.granted).toBe(true);

    // Lower lexicographical nodeName wins simultaneous tentative tie within window.
    const tie = coord.tryAcquire({
      nodeName: "mac",
      targetVersion: "0.4.150",
      acquiredAtMs: clock + 500,
      confirmed: false
    });
    expect(tie.granted).toBe(true);
    expect(coord.confirm("mac")?.confirmed).toBe(true);

    // Once confirmed, another peer is denied until released or expired.
    const denied = coord.tryAcquire({ nodeName: "alpha", targetVersion: "0.4.150" });
    expect(denied.granted).toBe(false);
    if (!denied.granted) {
      expect(denied.holder.nodeName).toBe("mac");
    }

    // Wrong node cannot release holder's lease.
    expect(coord.release("Undie").released).toBe(false);
    expect(coord.current()?.nodeName).toBe("mac");

    // Same node renews TTL cleanly.
    clock += 30_000;
    const renewed = coord.tryAcquire({ nodeName: "MAC", targetVersion: "0.4.150", ttlMs: 60_000 });
    expect(renewed.granted).toBe(true);

    // Expires past TTL so crashed updater cannot deadlock cluster.
    clock += 61_000;
    expect(coord.current()).toBeNull();
  });

  it("rolls back granted peers when another peer denies the lease and rate-limits local nudges", async () => {
    let clock = 5_000_000;
    const calls: Array<{ peer: string; target: string }> = [];
    let nudges = 0;

    const svc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://peer-a:3224", "http://peer-b:3224"],
      getReadyTunnelPeers: () => 2,
      triggerLocalUpdater: () => {
        nudges += 1;
        return { triggered: true, reason: "ok" };
      },
      now: () => clock,
      peerJsonRequest: async (peer, _method, target) => {
        calls.push({ peer, target });
        if (target === "/internal/update-lease/acquire") {
          if (peer.includes("peer-a")) return { status: 200, json: { ok: true, granted: true } };
          return { status: 409, json: { ok: true, granted: false, holder: { nodeName: "mac" } } };
        }
        return { status: 200, json: { ok: true, released: true } };
      }
    });

    const acq = await svc.acquireAcrossCluster("0.4.150");
    expect(acq.granted).toBe(false);
    expect(svc.coordinator.current()).toBeNull();
    expect(calls.some(c => c.peer.includes("peer-a") && c.target === "/internal/update-lease/release")).toBe(true);

    expect(svc.triggerLocalWithCooldown().triggered).toBe(true);
    expect(svc.triggerLocalWithCooldown().triggered).toBe(false);
    clock += 16_000;
    expect(svc.triggerLocalWithCooldown().triggered).toBe(true);
    expect(nudges).toBe(2);
  });

  it("detects legacy peer via signed /internal/sync/digest probe when acquire returns null", async () => {
    const svc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://legacy-peer:3224"],
      getReadyTunnelPeers: () => 1,
      peerJsonRequest: async (_peer, method, target) => {
        if (target === "/internal/update-lease/acquire") return null;
        if (method === "GET" && target === "/internal/sync/digest") return { status: 200, json: { ok: true } };
        return null;
      }
    });
    const acq = await svc.acquireAcrossCluster("0.4.150");
    expect(acq.granted).toBe(true);
    expect(acq.legacyPeers).toBe(1);
    expect(acq.unreachablePeers).toBe(0);
  });

  it("fails closed on unreachable peer and unexpected 500 response instead of failing open", async () => {
    const unreachableSvc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://down-peer:3224"],
      getReadyTunnelPeers: () => 0,
      peerJsonRequest: async () => null
    });
    const r1 = await unreachableSvc.acquireAcrossCluster("0.4.150");
    expect(r1.granted).toBe(false);
    expect(r1.reason).toBe("peer_unreachable");
    expect(r1.unreachablePeers).toBe(1);
    expect(unreachableSvc.coordinator.current()).toBeNull();

    const errorSvc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://err-peer:3224"],
      getReadyTunnelPeers: () => 1,
      peerJsonRequest: async () => ({ status: 500, json: { ok: false, error: "boom" } })
    });
    const r2 = await errorSvc.acquireAcrossCluster("0.4.150");
    expect(r2.granted).toBe(false);
    expect(r2.reason).toBe("peer_error");
    expect(errorSvc.coordinator.current()).toBeNull();
  });

  it("rolls back local and granted peers on phase-2 confirmation 409 preemption", async () => {
    const releasedPeers: string[] = [];
    const svc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://peer-a:3224", "http://peer-b:3224"],
      getReadyTunnelPeers: () => 2,
      peerJsonRequest: async (peer, _method, target, bodyObj) => {
        const body = (bodyObj || {}) as Record<string, unknown>;
        if (target === "/internal/update-lease/acquire") {
          if (body.confirmed === true && peer.includes("peer-b")) {
            return { status: 409, json: { ok: true, granted: false, holder: { nodeName: "alpha" } } };
          }
          return { status: 200, json: { ok: true, granted: true } };
        }
        if (target === "/internal/update-lease/release") {
          releasedPeers.push(peer);
          return { status: 200, json: { ok: true, released: true } };
        }
        return null;
      }
    });
    const acq = await svc.acquireAcrossCluster("0.4.150");
    expect(acq.granted).toBe(false);
    expect(acq.reason).toBe("preempted_by_peer");
    expect(svc.coordinator.current()).toBeNull();
    expect(releasedPeers.sort()).toEqual(["http://peer-a:3224", "http://peer-b:3224"]);
  });

  it("serializes concurrent acquireAcrossCluster calls without overlapping phase-1 requests", async () => {
    let inFlightPhase1 = 0;
    let maxInFlightPhase1 = 0;
    const svc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://peer-a:3224"],
      getReadyTunnelPeers: () => 1,
      peerJsonRequest: async (_peer, _method, _target, bodyObj) => {
        const body = (bodyObj || {}) as Record<string, unknown>;
        if (!body.confirmed) {
          inFlightPhase1 += 1;
          maxInFlightPhase1 = Math.max(maxInFlightPhase1, inFlightPhase1);
          await new Promise(resolve => setTimeout(resolve, 25));
          inFlightPhase1 -= 1;
        }
        return { status: 200, json: { ok: true, granted: true } };
      }
    });
    const [a, b] = await Promise.all([
      svc.acquireAcrossCluster("0.4.150"),
      svc.acquireAcrossCluster("0.4.150")
    ]);
    expect(a.granted).toBe(true);
    expect(b.granted).toBe(true);
    expect(maxInFlightPhase1).toBe(1);
  });

  it("fails closed without clusterKey, retries acquire after digest 200, rolls back on rejection, serializes release, and counts legacyPeers on release", async () => {
    const noKeySvc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "",
      getPeerUrls: () => ["http://peer-a:3224"],
      getReadyTunnelPeers: () => 1,
      peerJsonRequest: async () => ({ status: 200, json: { ok: true, granted: true } })
    });
    const noKeyRes = await noKeySvc.acquireAcrossCluster("0.4.150");
    expect(noKeyRes.granted).toBe(false);
    expect(noKeyRes.reason).toBe("cluster_key_unavailable");
    expect(noKeySvc.coordinator.current()).toBeNull();

    let acquireCalls = 0;
    const retrySvc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://rebooting-peer:3224"],
      getReadyTunnelPeers: () => 1,
      peerJsonRequest: async (_peer, method, target) => {
        if (target === "/internal/update-lease/acquire") {
          acquireCalls += 1;
          if (acquireCalls === 1) return null;
          return { status: 200, json: { ok: true, granted: true } };
        }
        if (method === "GET" && target === "/internal/sync/digest") return { status: 200, json: { ok: true } };
        return { status: 200, json: { ok: true, released: true } };
      }
    });
    const retryRes = await retrySvc.acquireAcrossCluster("0.4.150");
    expect(retryRes.granted).toBe(true);
    expect(retryRes.legacyPeers).toBe(0);
    expect(acquireCalls).toBeGreaterThanOrEqual(2);

    const rolledBack: string[] = [];
    const throwSvc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://peer-ok:3224", "http://peer-throw:3224"],
      getReadyTunnelPeers: () => 2,
      peerJsonRequest: async (peer, _method, target) => {
        if (target === "/internal/update-lease/acquire") {
          if (peer.includes("peer-throw")) throw new Error("socket boom");
          return { status: 200, json: { ok: true, granted: true } };
        }
        if (target === "/internal/update-lease/release") {
          rolledBack.push(peer);
          return { status: 200, json: { ok: true, released: true } };
        }
        return null;
      }
    });
    await expect(throwSvc.acquireAcrossCluster("0.4.150")).rejects.toThrow("socket boom");
    expect(throwSvc.coordinator.current()).toBeNull();
    expect(rolledBack).toEqual(["http://peer-ok:3224"]);

    const order: string[] = [];
    const serialSvc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => ["http://peer-404:3224", "http://peer-legacy-null:3224"],
      getReadyTunnelPeers: () => 2,
      peerJsonRequest: async (peer, method, target, bodyObj) => {
        const body = (bodyObj || {}) as Record<string, unknown>;
        if (target === "/internal/update-lease/acquire") {
          order.push(body.confirmed ? "acq2" : "acq1");
          await new Promise(resolve => setTimeout(resolve, 15));
          return { status: 200, json: { ok: true, granted: true } };
        }
        if (target === "/internal/update-lease/release") {
          order.push("rel");
          if (peer.includes("peer-404")) return { status: 404, json: { ok: false } };
          return null;
        }
        if (method === "GET" && target === "/internal/sync/digest") return { status: 200, json: { ok: true } };
        return null;
      }
    });
    const acqP = serialSvc.acquireAcrossCluster("0.4.150");
    const relP = serialSvc.releaseAcrossCluster();
    const [, relRes] = await Promise.all([acqP, relP]);
    const lastAcqIdx = Math.max(order.lastIndexOf("acq1"), order.lastIndexOf("acq2"));
    expect(order.indexOf("rel")).toBeGreaterThan(lastAcqIdx);
    expect(relRes.configuredPeers).toBe(2);
    expect(relRes.peersNotified).toBe(0);
    expect(relRes.legacyPeers).toBe(2);
  });

  it("returns signed 400 on malformed JSON and strips CR/LF control chars in servePeerHttp", async () => {
    const clusterId = "cluster-test-17";
    const clusterKey = "super-secret-cluster-key-17";
    const svc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId,
      clusterKey,
      getPeerUrls: () => [],
      getReadyTunnelPeers: () => 0,
      peerJsonRequest: async () => null
    });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void svc.servePeerHttp(req, res, url).then(handled => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const sendSignedReq = async (reqPath: string, rawBody: string, reqNonce: string) => {
        const token = signClusterToken(
          PEER_SYNC_TOKEN_PREFIX,
          {
            clusterId,
            purpose: "peer-sync",
            method: "POST",
            targetHost: `127.0.0.1:${port}`,
            requestTarget: reqPath,
            reqNonce,
            expAt: Math.floor(Date.now() / 1000) + 60,
            bodySha256: sha256Utf8(rawBody)
          },
          clusterKey,
          60
        );
        return await new Promise<{ status: number; sig: string | undefined; body: Buffer }>((resolve, reject) => {
          const r = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: reqPath,
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "x-nomsod-req-nonce": reqNonce,
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(rawBody, "utf8"))
              }
            },
            resp => {
              const chunks: Buffer[] = [];
              resp.on("data", c => chunks.push(Buffer.from(c)));
              resp.on("end", () =>
                resolve({
                  status: resp.statusCode || 0,
                  sig: typeof resp.headers["x-nomsod-peer-sig"] === "string" ? resp.headers["x-nomsod-peer-sig"] : undefined,
                  body: Buffer.concat(chunks)
                })
              );
            }
          );
          r.on("error", reject);
          r.end(rawBody);
        });
      };

      const nonceBad = "nonce-malformed-json-0001";
      const badResp = await sendSignedReq("/internal/update-lease/acquire", "{not-json", nonceBad);
      expect(badResp.status).toBe(400);
      expect(JSON.parse(badResp.body.toString("utf8"))).toEqual({ ok: false, error: "invalid_json_body" });
      expect(verifyPeerResponseSig(clusterId, clusterKey, nonceBad, badResp.status, badResp.body, badResp.sig)).toBe(true);

      const nonceCtrl = "nonce-control-chars-0002";
      const ctrlResp = await sendSignedReq(
        "/internal/update-lease/acquire",
        JSON.stringify({ nodeName: "mac\r\nforged=true", targetVersion: "0.4.150\n" }),
        nonceCtrl
      );
      expect(ctrlResp.status).toBe(200);
      const ctrlJson = JSON.parse(ctrlResp.body.toString("utf8"));
      expect(ctrlJson.lease.nodeName).toBe("mac forged=true");
      expect(ctrlJson.lease.targetVersion).toBe("0.4.150");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("release & updater script safety invariants", () => {
  it("pushes origin/main before promoting releases/latest pointers and hardens publish.ps1 invariants", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "scripts/release/publish.ps1"), "utf8");
    const pushIdx = src.indexOf('Arguments @("-C", $Root, "push", "origin", "main")');
    const stageMoveIdx = src.indexOf("Move-Item -LiteralPath $releaseStageDir -Destination $releaseDir");
    const latestIdx = src.indexOf('Copy-Item $windowsManifestPath (Join-Path $latestDir "windows.json")');
    expect(pushIdx).toBeGreaterThan(0);
    expect(stageMoveIdx).toBeGreaterThan(pushIdx);
    expect(latestIdx).toBeGreaterThan(stageMoveIdx);
    expect(src).toContain('"--body-base64", $nudgeBodyB64');
    expect(src).toContain('"--", $MiniSshHost, $probeCmd');
    expect(src).toContain('"--", $MiniSshHost, $deployCmd');
    expect(src).toContain("if ($SkipVerify -and $FreshInstall)");
    expect(src).toContain('$waitArgs += "--skip-local"');
    expect(src).toContain('"--runtime-root", $runtimeRoot');
    expect(src).toContain("'^/[A-Za-z0-9._/@ -]+$'");
    expect(src).toContain("-C $SourceDir -- @childNames");
  });

  it("uses base64 control-call bodies, 195s lease wait, tunnelReady poll, and peer detection in scripts/windows/update.ps1", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "scripts/windows/update.ps1"), "utf8");
    expect(src).toContain('"--body-base64", $bodyB64');
    expect(src).toContain("-MaxWaitSeconds 195");
    expect(src).toContain("function Wait-NomsodTunnelReady");
    expect(src).toContain("function Test-NomsodHasClusterPeers");
    expect(src).toContain("function Unquote-NomsodDotEnvValue");
    expect(src).toContain("'^[A-Ma-m]'");
    expect(src).toContain("($notified + $legacy) -ge $cfgPeers");
    expect(src).toContain("if ($restoredTunnel -and $script:hubUpdateLeaseHeld)");
    expect(src).toContain("Release-NomsodHubUpdateLease -MaxAttempts 5");
    expect(src).toContain("Release-NomsodHubUpdateLease -MaxAttempts 2");
  });

  it("builds via install.sh --no-start before draining cloudflared and hardens launchd checks in scripts/macos/update.sh", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "scripts/macos/update.sh"), "utf8");
    const installIdx = src.indexOf('/scripts/macos/install.sh" "$@"');
    const uidCheckIdx = src.indexOf("cannot recycle system LaunchDaemon com.nomsod.mcp.supervisor");
    const acquireCallIdx = src.lastIndexOf("acquire_hub_update_lease");
    const drainCallIdx = src.lastIndexOf("drain_tunnel_for_supervisor_restart");
    expect(src).toContain('set -- "$ROLE" --no-start');
    expect(installIdx).toBeGreaterThan(0);
    expect(uidCheckIdx).toBeGreaterThan(installIdx);
    expect(acquireCallIdx).toBeGreaterThan(uidCheckIdx);
    expect(drainCallIdx).toBeGreaterThan(acquireCallIdx);
    expect(src).toContain("IFS='|' read -r STATUS_CODE GRANTED LEGACY_PEERS HOLDER <<EOF");
    expect(src).toContain("Number(j.json.legacyPeers||0))>=cfg");
    expect(src).toContain('/bin/launchctl print "system/com.nomsod.mcp.supervisor"');
    expect(src).toContain("ensure_tunnel_running");
    expect(src).toContain("wait_for_tunnel_ready");
    expect(src).toContain("HEALTH_DEADLINE=$(( $(date +%s) + 40 ))");
    expect(src).toContain("within 40s after restart");
    expect(src).toContain("195");
    expect(src).toContain("--body-base64");
  });

  it("retains recently verified peers in createDistributionPeerResolver across brief restarts until maxAgeMs expires", async () => {
    let clock = 1_000_000;
    let peerOnline = true;
    const resolver = createDistributionPeerResolver(34105, "cluster-test", 5_000, "secret-key", {
      requireProof: true,
      now: () => clock,
      discoverAddresses: async () => ["100.64.0.2"],
      probePeer: async () => peerOnline
    });

    expect(await resolver()).toEqual(["http://100.64.0.2:34105"]);
    expect(resolver.getRecentPeers(180_000)).toEqual(["http://100.64.0.2:34105"]);

    // Peer stops during Supervisor restart and the 5s reachability cache expires.
    peerOnline = false;
    clock += 6_000;
    expect(await resolver()).toEqual([]);
    resolver.invalidate();
    expect(await resolver()).toEqual([]);
    expect(resolver.getRecentPeers(180_000)).toEqual(["http://100.64.0.2:34105"]);

    // Once past maxAgeMs since last verification, peer ages out.
    clock += 180_001;
    expect(resolver.getRecentPeers(180_000)).toEqual([]);
  });

  it("keeps configuredPeers from collapsing to 0 during brief peer restart and expires after TTL", async () => {
    let clock = 2_000_000;
    let reachablePeers: string[] = [];
    let resolverRecentPeers: string[] = ["http://mac-peer:34105"];
    const peerCalls: Array<{ peer: string; target: string; timeoutMs?: number }> = [];

    const svc = createClusterUpdateService({
      root: REPO_ROOT,
      nodeName: "Undie",
      clusterId: "cluster-test",
      clusterKey: "secret-key",
      getPeerUrls: () => reachablePeers,
      getRecentPeerUrls: () => resolverRecentPeers,
      getReadyTunnelPeers: () => 0,
      knownPeerTtlMs: 180_000,
      now: () => clock,
      peerJsonRequest: async (peer, _method, target, _body, timeoutMs) => {
        peerCalls.push({ peer, target, timeoutMs });
        return null;
      }
    });

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void svc.serveControlHttp(req, res, url).then(handled => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const readStatus = async () => {
        const resp = await fetch(`http://127.0.0.1:${port}/cluster/update-lease`);
        return (await resp.json()) as { configuredPeers: number; reachablePeers: number };
      };

      expect(await readStatus()).toMatchObject({ configuredPeers: 1, reachablePeers: 0 });

      const acq = await svc.acquireAcrossCluster("0.4.152");
      expect(acq.granted).toBe(false);
      expect(acq.reason).toBe("peer_unreachable");
      expect(acq.configuredPeers).toBe(1);
      expect(acq.unreachablePeers).toBe(1);
      expect(peerCalls).toEqual([
        { peer: "http://mac-peer:34105", target: "/internal/update-lease/acquire", timeoutMs: 1_500 }
      ]);

      peerCalls.length = 0;
      const rel = await svc.releaseAcrossCluster();
      expect(rel.configuredPeers).toBe(1);
      expect(rel.peersNotified).toBe(0);
      expect(peerCalls).toEqual([
        { peer: "http://mac-peer:34105", target: "/internal/update-lease/release", timeoutMs: 1_500 }
      ]);

      // External getRecentPeerUrls snapshots must not be re-stamped into an immortal local entry.
      resolverRecentPeers = [];
      expect(await readStatus()).toMatchObject({ configuredPeers: 0, reachablePeers: 0 });
      const grantedAfterExpiry = await svc.acquireAcrossCluster("0.4.152");
      expect(grantedAfterExpiry.granted).toBe(true);
      expect(grantedAfterExpiry.configuredPeers).toBe(0);

      // Peers observed directly via getPeerUrls remain retained until knownPeerTtlMs passes.
      reachablePeers = ["http://mac-peer:34105"];
      expect(await readStatus()).toMatchObject({ configuredPeers: 1, reachablePeers: 1 });
      reachablePeers = [];
      clock += 60_000;
      expect(await readStatus()).toMatchObject({ configuredPeers: 1, reachablePeers: 0 });
      clock += 120_001;
      expect(await readStatus()).toMatchObject({ configuredPeers: 0, reachablePeers: 0 });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("relaxes ErrorActionPreference around native git calls in Sync-NomsodDevRepo", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "scripts/windows/update.ps1"), "utf8");
    const fnStart = src.indexOf("function Sync-NomsodDevRepo");
    const slice = src.slice(fnStart, fnStart + 2800);
    expect(slice).toContain('$prevGitEap = $ErrorActionPreference');
    expect(slice).toContain('$ErrorActionPreference = "Continue"');
    expect(slice).toContain("$ErrorActionPreference = $prevGitEap");
  });

  it.skipIf(process.platform !== "win32")(
    "passes Windows PowerShell 5.1 AST syntax validation for edited release and updater scripts",
    () => {
      const psFiles = [
        "scripts/release/publish.ps1",
        "scripts/release/sync-cluster-repos.ps1",
        "scripts/windows/update.ps1",
        "scripts/windows/install.ps1"
      ].map(rel => path.join(REPO_ROOT, rel));

      const literalPaths = psFiles.map(f => `'${f.replace(/'/g, "''")}'`).join(", ");
      const checkScript = [
        "$errs = @()",
        `foreach ($f in @(${literalPaths})) {`,
        "  $tokens = $null; $parseErrors = $null",
        "  [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$parseErrors)",
        "  foreach ($e in $parseErrors) { $errs += ($f + ':' + $e.Extent.StartLineNumber + ': ' + $e.Message) }",
        "}",
        "if ($errs.Count -gt 0) { Write-Error ($errs -join [Environment]::NewLine); exit 1 }"
      ].join("\n");
      const encoded = Buffer.from(checkScript, "utf16le").toString("base64");

      execFileSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { encoding: "utf8", windowsHide: true }
      );
    }
  );

  it("supports Synology KKSM2 sudo -n docker, legacy scp -O, SHA-256 verification, and full Dockerfile archive parity in publish.ps1 -DeployMini", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "scripts/release/publish.ps1"), "utf8");
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "deploy/nomsod-mini/Dockerfile"), "utf8");

    // Host resolution & path traversal guard without hardcoding Tailscale CGNAT IPs
    expect(src).toContain("NOMSOD_MINI_SSH_HOST");
    expect(src).toContain("function Resolve-MiniSshTargetFromCluster");
    expect(src).toContain('"--path", "/ssh-targets"');
    expect(src).toContain("(($MiniRemoteDir -split '/') -contains '..')");
    expect(src).not.toMatch(/(?<![0-9.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![0-9.])/);

    // Non-interactive Docker detection with strict switch mapping (direct -> sudo -n fallback)
    expect(src).toContain("DOCKER_MODE=synology-direct");
    expect(src).toContain("elif sudo -n /usr/local/bin/docker info >/dev/null 2>&1; then echo 'DOCKER_MODE=synology-sudo'");
    expect(src).toContain("DOCKER_MODE=path-direct");
    expect(src).toContain("DOCKER_MODE=path-sudo");
    expect(src).toContain('"synology-sudo"   { "sudo -n /usr/local/bin/docker" }');

    // Legacy SCP (-O) compatible with Synology DSM, plus safe fallback only when -O flag is unsupported
    expect(src).toContain('$scpLegacyArgs = @("-O") + $scpBaseOpts + @("--", $miniLocalTar');
    expect(src).toContain("unknown option -- O|invalid option -- O");

    // Archive verification, rollback tag, legacy-builder compatibility (no --progress=plain), single-service recreate & cleanup
    expect(src).toContain("sha256sum");
    expect(src).toContain("shasum -a 256");
    expect(src).toContain("nomsod-mini:rollback-");
    expect(src).toContain("compose -f docker-compose.yml up -d --no-build --force-recreate --wait nomsod-mini");
    expect(src).toContain('ServerAliveInterval=15');
    expect(src).toContain('EXIT INT TERM');
    expect(src).not.toContain("--progress=plain");

    // Every builder-stage COPY source path in deploy/nomsod-mini/Dockerfile must be included in $miniArchivePaths
    const listMatch = src.match(/\$miniArchivePaths\s*=\s*@\(([\s\S]*?)\)/);
    expect(listMatch).not.toBeNull();
    const archiveEntries = new Set(
      Array.from(listMatch![1].matchAll(/"([^"]+)"/g), m => m[1])
    );
    expect(archiveEntries.has("deploy/nomsod-mini/Dockerfile")).toBe(true);
    for (const rawLine of dockerfile.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("COPY ") || line.startsWith("COPY --from=")) continue;
      const tokens = line.replace(/^COPY\s+/, "").split(/\s+/);
      const sources = tokens.slice(0, -1);
      for (const source of sources) {
        expect(archiveEntries.has(source)).toBe(true);
      }
    }
  });
});

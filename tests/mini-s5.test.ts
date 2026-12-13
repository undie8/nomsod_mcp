import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AGENT_CLOSE_CODES,
  AGENT_PROTOCOL_VERSION,
  ReconnectScheduler,
  classifyGatewayCloseCode,
  fullJitterBackoffMs
} from "../src/agent/connection-recovery.js";
import {
  createMiniInstallHandler,
  renderMiniUnixInstallerSh,
  renderMiniWindowsInstallerPs1
} from "../src/mini/install-handler.js";
import type { JwksKeySource } from "../src/mini/jwt-jwks.js";
import { runKksm2Cli } from "../src/mini/kksm2-cli.js";
import { MiniAuditHub } from "../src/mini/audit-log.js";
import { MiniServer } from "../src/mini/server.js";
import { TenantRegistry } from "../src/mini/tenant-registry.js";
import { ReleaseManager } from "../src/shared/release-manager.js";

interface BundleAuditReport {
  ok: boolean;
  findings: string[];
  manifest: { filename: string; nodeMinVersion: string; sha256: string; sizeBytes: number } | null;
  entries: Array<{ name: string; size: number }>;
}

interface BuildAgentBundleModule {
  buildAgentBundle: (opts: {
    repoRoot: string;
    outDir: string;
    minAgentVersion?: string;
    builtAt?: string;
  }) => Promise<BundleAuditReport>;
  auditAgentBundleDir: (opts: {
    outDir: string;
    repoRoot: string;
    runSyntaxCheck?: boolean;
  }) => BundleAuditReport;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const bundleScriptUrl = pathToFileURL(path.join(REPO_ROOT, "scripts", "mini", "build-agent-bundle.mjs")).href;
const { auditAgentBundleDir, buildAgentBundle } = (await import(bundleScriptUrl)) as BuildAgentBundleModule;

function makeDummyJwks(): JwksKeySource {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    getKey: async () => [publicKey]
  };
}

function findPosixShell(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
          "C:\\Program Files (x86)\\Git\\bin\\bash.exe"
        ]
      : ["/bin/sh", "/usr/bin/env"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function rawRequest(params: {
  port: number;
  hostHeader: string;
  method?: string;
  urlPath: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: params.port,
        method: params.method ?? "GET",
        path: params.urlPath,
        headers: { host: params.hostHeader }
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        );
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Slice S5 — Agent backoff & close-code classification", () => {
  it("computes bounded full-jitter backoff delays across attempts", () => {
    expect(AGENT_PROTOCOL_VERSION).toBe(1);
    expect(fullJitterBackoffMs(0, 1_000, 60_000, () => 0)).toBe(1_000);
    expect(fullJitterBackoffMs(0, 1_000, 60_000, () => 0.9999)).toBe(1_000);
    expect(fullJitterBackoffMs(3, 1_000, 60_000, () => 0)).toBe(1_000);
    expect(fullJitterBackoffMs(3, 1_000, 60_000, () => 0.999999999)).toBe(8_000);
    expect(fullJitterBackoffMs(10, 1_000, 60_000, () => 0.999999999)).toBe(60_000);
    expect(fullJitterBackoffMs(10, 30_000, 300_000, () => 0)).toBe(30_000);
    expect(fullJitterBackoffMs(10, 30_000, 300_000, () => 0.999999999)).toBe(300_000);
  });

  it("halts permanently on 4004/4005/4009, slows on 4003, and retries transient codes", () => {
    expect(classifyGatewayCloseCode(AGENT_CLOSE_CODES.CLUSTER_REVOKED, 0)).toEqual({
      action: "halt",
      code: 4004,
      reason: "cluster_revoked"
    });
    expect(classifyGatewayCloseCode(AGENT_CLOSE_CODES.DEVICE_REVOKED, 2)).toEqual({
      action: "halt",
      code: 4005,
      reason: "device_revoked"
    });
    expect(classifyGatewayCloseCode(AGENT_CLOSE_CODES.AGENT_VERSION_UNSUPPORTED, 0)).toEqual({
      action: "halt",
      code: 4009,
      reason: "agent_version_unsupported"
    });

    const suspended = classifyGatewayCloseCode(AGENT_CLOSE_CODES.CLUSTER_SUSPENDED, 2, () => 0.5);
    expect(suspended.action).toBe("reconnect");
    if (suspended.action === "reconnect") {
      expect(suspended.tier).toBe("suspended");
      expect(suspended.delayMs).toBeGreaterThanOrEqual(30_000);
      expect(suspended.delayMs).toBeLessThanOrEqual(300_000);
    }

    const transient = classifyGatewayCloseCode(1006, 4, () => 0.5);
    expect(transient.action).toBe("reconnect");
    if (transient.action === "reconnect") {
      expect(transient.tier).toBe("transient");
      expect(transient.delayMs).toBeGreaterThanOrEqual(1_000);
      expect(transient.delayMs).toBeLessThanOrEqual(60_000);
    }

    const scheduler = new ReconnectScheduler(() => {});
    expect(scheduler.getAttempt("wss://mini.nomsod.net/agent")).toBe(0);
    scheduler.schedule("wss://mini.nomsod.net/agent", 60_000);
    expect(scheduler.getAttempt("wss://mini.nomsod.net/agent")).toBe(1);
    scheduler.clear();
  });
});

describe("Slice S5 — Agent bundle builder, CI audit & install handler", () => {
  let tmpRoot = "";
  let bundleDir = "";
  let server: MiniServer | undefined;
  let port = 0;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mini-s5-"));
    bundleDir = path.join(tmpRoot, "bundle");
    await buildAgentBundle({
      repoRoot: REPO_ROOT,
      outDir: bundleDir,
      minAgentVersion: "0.4.147",
      builtAt: "2026-12-13T00:00:00.000Z"
    });

    const dataDir = path.join(tmpRoot, "data");
    server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: "https://mini.nomsod.net",
      adminMiniPublicUrl: "https://admin-mini.nomsod.net",
      googleClientId: "test-google-client-id",
      googleClientSecret: "test-google-client-secret",
      googleJwks: makeDummyJwks(),
      cfTeamDomain: "example.cloudflareaccess.com",
      cfAccessAud: "test-cf-access-aud",
      cfAccessJwks: makeDummyJwks(),
      adminEmails: ["admin@example.com"],
      adminSessionSecret: "s".repeat(48),
      agentBundleDir: bundleDir,
      onInstallRequest: createMiniInstallHandler(),
      env: {}
    });
    const bound = await server.start();
    port = bound.port;
  }, 60_000);

  afterAll(async () => {
    if (server) await server.close();
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("passes audit cleanly and rejects tampered agent-bundle.tgz", async () => {
    const clean = auditAgentBundleDir({ outDir: bundleDir, repoRoot: REPO_ROOT, runSyntaxCheck: true });
    expect(clean.ok).toBe(true);
    expect(clean.findings).toEqual([]);
    expect(clean.manifest?.filename).toBe("agent-bundle.tgz");
    expect(clean.manifest?.nodeMinVersion).toBe("22");
    expect(clean.entries.map((e: { name: string }) => e.name)).toEqual([
      "VERSION",
      "agent-bundle.mjs",
      "package.json",
      "worker-bundle.mjs"
    ]);

    const tamperedDir = path.join(tmpRoot, "tampered");
    await fs.mkdir(tamperedDir, { recursive: true });
    await fs.copyFile(path.join(bundleDir, "manifest.json"), path.join(tamperedDir, "manifest.json"));
    const bytes = Buffer.from(await fs.readFile(path.join(bundleDir, "agent-bundle.tgz")));
    expect(bytes[0]).toBe(0x1f);
    expect(bytes[1]).toBe(0x8b);
    expect(bytes[9]).toBe(0xff);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1]! ^ 0xff) & 0xff;
    await fs.writeFile(path.join(tamperedDir, "agent-bundle.tgz"), bytes);

    const tampered = auditAgentBundleDir({ outDir: tamperedDir, repoRoot: REPO_ROOT, runSyntaxCheck: false });
    expect(tampered.ok).toBe(false);
    expect(tampered.findings.some((f: string) => f.includes("SHA-256 mismatch"))).toBe(true);
  });

  it("serves manifest, tarball, windows.ps1, and unix.sh with no-store/nosniff headers", async () => {
    expect(server?.context.agentDownloadReady).toBe(true);

    const manifestRes = await rawRequest({
      port,
      hostHeader: "mini.nomsod.net",
      urlPath: "/install/manifest.json"
    });
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers["cache-control"]).toContain("no-store");
    expect(manifestRes.headers["x-content-type-options"]).toBe("nosniff");
    const manifest = JSON.parse(manifestRes.body.toString("utf8")) as {
      sha256: string;
      sizeBytes: number;
      filename: string;
    };

    const tgzRes = await rawRequest({
      port,
      hostHeader: "mini.nomsod.net",
      urlPath: "/install/agent-bundle.tgz"
    });
    expect(tgzRes.status).toBe(200);
    expect(tgzRes.headers["content-type"]).toBe("application/gzip");
    expect(tgzRes.body.byteLength).toBe(manifest.sizeBytes);
    expect(createHash("sha256").update(tgzRes.body).digest("hex")).toBe(manifest.sha256);

    const psRes = await rawRequest({
      port,
      hostHeader: "mini.nomsod.net",
      urlPath: "/install/windows.ps1"
    });
    expect(psRes.status).toBe(200);
    const psText = psRes.body.toString("utf8");
    expect(psText).toContain("https://mini.nomsod.net");
    expect(psText).toContain("managed");
    expect(psText).toContain("Read-Host");
    expect(psText).toContain("-AsSecureString");
    expect(psText).toContain("NOMSOD_MINI_ENROLL_TOKEN");
    expect(psText).toContain("Get-FileHash");
    expect(psText).toContain("NOMSOD_MINI_MODE=1");
    expect(psText).toContain("NOMSOD_SSH_MESH_ENABLED=0");
    expect(psText).not.toMatch(/\[string\]\$EnrollToken/i);

    const shRes = await rawRequest({
      port,
      hostHeader: "mini.nomsod.net",
      urlPath: "/install/unix.sh"
    });
    expect(shRes.status).toBe(200);
    const shText = shRes.body.toString("utf8");
    expect(shText.startsWith("#!/bin/sh\nset -eu\n")).toBe(true);
    expect(shText).toContain("https://mini.nomsod.net");
    expect(shText).toContain("sha256sum");
    expect(shText).toContain("shasum -a 256");
    expect(shText).toContain("umask 077");
    expect(shText).toContain("NOMSOD_MINI_MODE=1");

    const postRes = await rawRequest({
      port,
      hostHeader: "mini.nomsod.net",
      method: "POST",
      urlPath: "/install/manifest.json"
    });
    expect(postRes.status).toBe(405);
  });

  it("parses windows.ps1 cleanly under Windows PowerShell 5.1 AST and shell scripts with -n", async () => {
    const psScript = renderMiniWindowsInstallerPs1("https://mini.nomsod.net");
    const shScript = renderMiniUnixInstallerSh("https://mini.nomsod.net");
    const psFile = path.join(tmpRoot, "install.ps1");
    const shFile = path.join(tmpRoot, "install.sh");
    await fs.writeFile(psFile, psScript, "utf8");
    await fs.writeFile(shFile, shScript, "utf8");

    if (process.platform === "win32") {
      const checkCmd = [
        "$tokens = $null; $errors = $null;",
        `[System.Management.Automation.Language.Parser]::ParseFile('${psFile.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors) | Out-Null;`,
        "if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }"
      ].join(" ");
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", checkCmd], {
        stdio: "pipe"
      });
    }

    const shellBin = findPosixShell();
    expect(shellBin).not.toBeNull();
    if (shellBin) {
      const firewallPath = path.join(REPO_ROOT, "deploy", "nomsod-mini", "egress-firewall.sh");
      execFileSync(shellBin, ["-n", shFile], { stdio: "pipe" });
      execFileSync(shellBin, ["-n", firewallPath], { stdio: "pipe" });
    }
  });
});

describe("Slice S5 — kksm2-cli emergency override & audit verification", () => {
  let dataDir = "";

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mini-cli-"));
  });

  afterAll(async () => {
    if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
  });

  function makeIo(nowMs = 1_797_150_000_000) {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        stdout: (line: string) => out.push(line),
        stderr: (line: string) => err.push(line),
        env: {},
        now: () => nowMs
      }
    };
  }

  it("generates Ed25519 keypairs via keygen", async () => {
    const cap = makeIo();
    const code = await runKksm2Cli(["keygen", "--key-id", "main-test", "--json"], cap.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.out.join("\n")) as {
      keyId: string;
      publicKeyRawBase64Url: string;
      privateKeyRawBase64Url: string;
    };
    expect(parsed.keyId).toBe("main-test");
    expect(Buffer.from(parsed.publicKeyRawBase64Url, "base64url").byteLength).toBe(32);
    expect(Buffer.from(parsed.privateKeyRawBase64Url, "base64url").byteLength).toBe(32);
  });

  it("runs status read-only, upgrades disabled -> managed with owner-visible audit, and detects tamper", async () => {
    const nowMs = 1_797_150_000_000;
    const registry = await TenantRegistry.open({ dataDir, now: () => nowMs });
    const invited = await registry.inviteUser({
      email: "owner@example.com",
      displayName: "Owner One",
      initialSlug: "home",
      actorId: "admin:ops@example.com",
      nowMs
    });
    await registry.setClusterAccessMode({
      userId: invited.user.userId,
      clusterId: invited.cluster.clusterId,
      callerKind: "owner",
      accessMode: "disabled",
      nowMs
    });

    // While registry is open and holds registry.lock, read-only `status` succeeds without removing lock.
    const statusCap = makeIo(nowMs);
    expect(await runKksm2Cli(["status", "--data-dir", dataDir, "--json"], statusCap.io)).toBe(0);
    const statusJson = JSON.parse(statusCap.out.join("\n")) as {
      users: number;
      clusters: number;
      lockPresent: boolean;
    };
    expect(statusJson.users).toBe(1);
    expect(statusJson.clusters).toBe(1);
    expect(statusJson.lockPresent).toBe(true);

    // Mutating command fails closed while live PID holds registry.lock.
    const lockedCap = makeIo(nowMs);
    const lockedCode = await runKksm2Cli(
      [
        "override-access-mode",
        "--data-dir",
        dataDir,
        "--user",
        invited.user.userId,
        "--cluster",
        invited.cluster.clusterId,
        "--mode",
        "managed",
        "--reason",
        "Emergency recovery check"
      ],
      lockedCap.io
    );
    expect(lockedCode).toBe(1);
    await registry.close();

    // After closing server registry, emergency override disabled -> managed succeeds and mirrors audit.
    const overrideCap = makeIo(nowMs + 1_000);
    const overrideCode = await runKksm2Cli(
      [
        "override-access-mode",
        "--data-dir",
        dataDir,
        "--user",
        invited.user.userId,
        "--cluster",
        invited.cluster.clusterId,
        "--mode",
        "managed",
        "--operator",
        "localops",
        "--reason",
        "Owner verified recovery request",
        "--json"
      ],
      overrideCap.io
    );
    expect(overrideCode).toBe(0);
    const overrideJson = JSON.parse(overrideCap.out.join("\n")) as {
      ok: boolean;
      previousMode: string;
      accessMode: string;
      authChannel: string;
    };
    expect(overrideJson.ok).toBe(true);
    expect(overrideJson.previousMode).toBe("disabled");
    expect(overrideJson.accessMode).toBe("managed");
    expect(overrideJson.authChannel).toBe("kksm2-cli");

    const auditHub = new MiniAuditHub(dataDir);
    const ownerEvents = await auditHub.readTenantOwnerVisibleEvents(invited.cluster.clusterId, 10);
    expect(ownerEvents.length).toBe(1);
    expect(ownerEvents[0]?.authChannel).toBe("kksm2-cli");
    expect(ownerEvents[0]?.event).toBe("override_access_mode");

    // verify-audit passes on intact hash chains.
    const verifyOkCap = makeIo(nowMs + 2_000);
    expect(await runKksm2Cli(["verify-audit", "--data-dir", dataDir, "--json"], verifyOkCap.io)).toBe(0);
    const verifyOkJson = JSON.parse(verifyOkCap.out.join("\n")) as { ok: boolean };
    expect(verifyOkJson.ok).toBe(true);

    // Tamper with owner-visible log and confirm verify-audit returns exit code 1.
    const ownerLogPath = path.join(
      dataDir,
      "tenants",
      invited.cluster.clusterId,
      "audit",
      "owner-visible.jsonl"
    );
    const rawLog = await fs.readFile(ownerLogPath, "utf8");
    await fs.writeFile(ownerLogPath, rawLog.replace("Owner verified recovery request", "Tampered reason"), "utf8");

    const verifyFailCap = makeIo(nowMs + 3_000);
    expect(await runKksm2Cli(["verify-audit", "--data-dir", dataDir, "--json"], verifyFailCap.io)).toBe(1);
    const verifyFailJson = JSON.parse(verifyFailCap.out.join("\n")) as { ok: boolean };
    expect(verifyFailJson.ok).toBe(false);
  });

  it("ReleaseManager supports prebuilt worker-bundle.mjs snapshots and invalidates on bundle update", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-mini-rm-"));
    try {
      const workerBundlePath = path.join(tmpRoot, "worker-bundle.mjs");
      await fs.writeFile(workerBundlePath, "console.log('v1');\n", "utf8");
      await fs.writeFile(path.join(tmpRoot, "package.json"), JSON.stringify({ type: "module" }), "utf8");
      await fs.writeFile(path.join(tmpRoot, "VERSION"), "0.4.148\n", "utf8");

      const rm = new ReleaseManager(tmpRoot, {
        releasesDirName: "agent-releases",
        stateFileName: "agent-runtime-state.json",
        entryRelativePath: "worker-bundle.mjs"
      });
      expect(rm.isPrebuiltBundle).toBe(true);
      await rm.initialize();

      const checked = await rm.runTypecheck();
      expect(checked.ok).toBe(true);

      const snap1 = await rm.createSnapshot();
      expect(snap1.main).toBe(path.join(snap1.dir, "worker-bundle.mjs"));
      expect(existsSync(snap1.main)).toBe(true);

      await rm.markLastGood(snap1);
      const lastGood1 = await rm.getLastGood();
      expect(lastGood1?.id).toBe(snap1.id);

      // Updating worker-bundle.mjs invalidates stale snapshot so next boot snapshots the new bundle.
      await fs.writeFile(workerBundlePath, "console.log('v2');\n", "utf8");
      const lastGoodAfterUpgrade = await rm.getLastGood();
      expect(lastGoodAfterUpgrade).toBeUndefined();

      const snap2 = await rm.createSnapshot();
      expect(snap2.id).not.toBe(snap1.id);
      expect(await fs.readFile(snap2.main, "utf8")).toContain("v2");
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});

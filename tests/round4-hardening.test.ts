import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { EnrollmentService } from "../src/supervisor/enrollment.js";
import { TempMediaStore } from "../src/supervisor/temp-media.js";
import { ClusterMemoryStore } from "../src/supervisor/memory-store.js";
import { ClusterSecretsStore } from "../src/supervisor/cluster-secrets-store.js";
import { resolveUpstreamFileBase64Fields } from "../src/supervisor/upstream-mcp-store.js";
import { writeUtf8TextFile } from "../src/shared/text-codec.js";
import { compareSemverDesc, escapeAppleScriptString } from "../src/agent/desktop-helper.js";
import { OAuthService } from "../src/gateway/oauth.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 4 Hardening Regressions", () => {
  it("Slice 1: EnrollmentService enforces single-use invite tokens", async () => {
    const origCluster = process.env.NOMSOD_CLUSTER_KEY;
    const origPairing = process.env.NOMSOD_PAIRING_TOKEN;
    process.env.NOMSOD_CLUSTER_KEY = "super-secret-cluster-key-1234567890";
    process.env.NOMSOD_PAIRING_TOKEN = "test-pairing-token";
    try {
      const root = await makeTempDir("nomsod-r4-enroll-");
      const svc = new EnrollmentService(
        root,
        "https://node-a.example.test",
        "test-pairing-token",
        "test-owner-key",
        "test-cluster",
        3219,
        3222
      );
      const created = svc.createInvite("windows", 300);
      const first = await svc.bootstrap(created.token, "windows");
      expect(first?.clusterId).toBe("test-cluster");

      const second = await svc.bootstrap(created.token, "windows");
      expect(second).toBeUndefined();
    } finally {
      if (origCluster === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
      else process.env.NOMSOD_CLUSTER_KEY = origCluster;
      if (origPairing === undefined) delete process.env.NOMSOD_PAIRING_TOKEN;
      else process.env.NOMSOD_PAIRING_TOKEN = origPairing;
    }
  });

  it("Slice 1: resolveUpstreamFileBase64Fields blocks local sensitive paths when sourceDeviceId is omitted", async () => {
    const root = await makeTempDir("nomsod-r4-upstream-");
    const envFile = path.join(root, ".env");
    await fs.writeFile(envFile, "SECRET=top-secret\n", "utf8");

    await expect(
      resolveUpstreamFileBase64Fields({
        baseArgs: {},
        fields: [{ field: "file", path: envFile }]
      })
    ).rejects.toThrow(/sensitive Nomsod runtime file/i);
  });

  it("Slice 1: OAuthService rejects arbitrary googleusercontent.com subdomains and null/array /oauth/register bodies", async () => {
    const root = await makeTempDir("nomsod-r4-oauth-");
    const origOAuthPath = process.env.NOMSOD_OAUTH_STATE_PATH;
    process.env.NOMSOD_OAUTH_STATE_PATH = path.join(root, "oauth.json");
    const svc = new OAuthService("https://mcp.example.test", "owner-secret-key-1234567890");
    await svc.initialize();

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (await svc.handle(req, res, url)) return;
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;

      // Null JSON body -> 400 invalid_client_metadata (not 500 TypeError)
      const nullRes = await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null"
      });
      expect(nullRes.status).toBe(400);

      // Array JSON body -> 400
      const arrRes = await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[]"
      });
      expect(arrRes.status).toBe(400);

      // Arbitrary *.googleusercontent.com redirect URI must be rejected
      const evilRedirect = encodeURIComponent("https://evil.googleusercontent.com/steal");
      const authEvil = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=nomsod-mcp&redirect_uri=${evilRedirect}&state=s1`
      );
      expect(authEvil.status).toBe(400);

      // Exact oauth-redirect.googleusercontent.com remains allowed for confidential client
      const goodRedirect = encodeURIComponent("https://oauth-redirect.googleusercontent.com/r/my-app");
      const authGood = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=nomsod-mcp&redirect_uri=${goodRedirect}&state=s2`
      );
      expect(authGood.status).toBe(200);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (origOAuthPath === undefined) delete process.env.NOMSOD_OAUTH_STATE_PATH;
      else process.env.NOMSOD_OAUTH_STATE_PATH = origOAuthPath;
    }
  });

  it("Slice 2: TempMediaStore rejects oversized base64 pre-decode", () => {
    const store = new TempMediaStore({
      publicBase: "https://mcp.local.test",
      sweepIntervalMs: 0,
      maxItemBytes: 1024
    });
    try {
      const oversizedBase64 = "A".repeat(4096);
      expect(() =>
        store.create({ base64: oversizedBase64, mimeType: "image/png" })
      ).toThrow(/exceeds max/i);
    } finally {
      store.stop();
    }
  });

  it("Slice 3: writeUtf8TextFile throws when expectedSha256 is provided for a missing file", async () => {
    const root = await makeTempDir("nomsod-r4-codec-");
    const missing = path.join(root, "does-not-exist.txt");
    await expect(
      writeUtf8TextFile(missing, "hello", { expectedSha256: "a".repeat(64) })
    ).rejects.toThrow(/does not exist/i);
  });

  it("Slice 4: compareSemverDesc sorts numerically and escapeAppleScriptString escapes CR/LF", () => {
    const sorted = ["0.4.2", "0.4.10", "0.4.9", "0.10.0", "1.0.0"].sort(compareSemverDesc);
    expect(sorted).toEqual(["1.0.0", "0.10.0", "0.4.10", "0.4.9", "0.4.2"]);

    expect(escapeAppleScriptString('line1\r\nline2 "quoted" \\end')).toBe(
      'line1\\r\\nline2 \\"quoted\\" \\\\end'
    );
  });

  it("Slice 5: ClusterMemoryStore and ClusterSecretsStore enforce monotonic per-item timestamps on fixed clock", async () => {
    const root = await makeTempDir("nomsod-r4-sync-");
    const fixedClock = () => 1_700_000_000_000;

    const memStore = new ClusterMemoryStore({
      rootDir: root,
      nodeName: "node-a",
      clusterId: "test-cluster",
      clusterKey: "cluster-key-1234567890",
      now: fixedClock
    });
    await memStore.initialize();
    const s1 = await memStore.saveMemory({
      memoryId: "same-tick-mem",
      title: "First",
      content: "v1"
    });
    const s2 = await memStore.saveMemory({
      memoryId: "same-tick-mem",
      title: "Second",
      content: "v2"
    });
    expect(s2.updatedAtMs).toBeGreaterThan(s1.updatedAtMs);

    await memStore.deleteMemory({ memoryId: "same-tick-mem" });
    const memManifest = JSON.parse(
      await fs.readFile(path.join(root, "data", "memories", ".memories-manifest.json"), "utf8")
    );
    expect(memManifest.entries["same-tick-mem"]?.deleted).toBe(true);
    expect(memManifest.entries["same-tick-mem"]?.updatedAtMs).toBeGreaterThan(s2.updatedAtMs);

    const secStore = new ClusterSecretsStore({
      rootDir: root,
      nodeName: "node-a",
      clusterId: "test-cluster",
      clusterKey: "cluster-key-1234567890",
      now: fixedClock
    });
    await secStore.initialize();
    const k1 = await secStore.set("OPENAI_API_KEY", "sk-first");
    const k2 = await secStore.set("OPENAI_API_KEY", "sk-second");
    expect(k2.updatedAtMs).toBeGreaterThan(k1.updatedAtMs);
    await secStore.delete("OPENAI_API_KEY");
    const secManifest = JSON.parse(
      await fs.readFile(path.join(root, "data", "cluster-secrets", ".cluster-secrets-manifest.json"), "utf8")
    );
    expect(secManifest.entries["OPENAI_API_KEY"]?.deleted).toBe(true);
    expect(secManifest.entries["OPENAI_API_KEY"]?.updatedAtMs).toBeGreaterThan(k2.updatedAtMs);
  });

  it("Slice 6: Windows and macOS native scripts contain Round-4 fixes", async () => {
    const repoRoot = process.cwd();
    const bootRunner = await fs.readFile(path.join(repoRoot, "scripts", "windows", "boot-runner.ps1"), "utf8");
    expect(bootRunner).toContain('"reconnect_console"');
    expect(bootRunner).toContain("$userLoggedInSinceMs");
    expect(bootRunner).toContain('else { "3219" }');
    expect(bootRunner).toContain("NOMSOD_CLOUDFLARED_EXE");
    expect(bootRunner).toContain("AddMinutes(-5)");

    const desktopCs = await fs.readFile(path.join(repoRoot, "scripts", "windows", "NomsodDesktopWin.cs"), "utf8");
    expect(desktopCs).toContain("TerminateProcess(pi.hProcess, 1)");

    const winUpdate = await fs.readFile(path.join(repoRoot, "scripts", "windows", "update.ps1"), "utf8");
    expect(winUpdate).toContain("Get-ScheduledTask -TaskName $TaskName");

    const macUninstall = await fs.readFile(path.join(repoRoot, "scripts", "macos", "uninstall.sh"), "utf8");
    expect(macUninstall.includes("\r")).toBe(false);

    const macCf = await fs.readFile(path.join(repoRoot, "scripts", "macos", "install-cloudflared-background.sh"), "utf8");
    expect(macCf).toContain('sub(/\\r$/, "")');

    const macInstall = await fs.readFile(path.join(repoRoot, "scripts", "macos", "install.sh"), "utf8");
    expect(macInstall).toMatch(/if \[ "\$DRY_RUN" -ne 1 \]; then\s+set_env_value NOMSOD_GATEWAY_EXECUTABLE/);
  });
});

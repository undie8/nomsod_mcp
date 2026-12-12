import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error ESM .mjs script without .d.ts
import { runDoctor, parseDotEnvKeys } from "../scripts/doctor.mjs";
// @ts-expect-error ESM .mjs script without .d.ts
import { buildSshArgs, parseRemoteStatusOutput, selectPeerTargets, syncClusterRepos } from "../scripts/release/sync-cluster-repos.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on Windows
    }
  }
});

describe("Phase 4: scripts/doctor.mjs", () => {
  it("detects matching vs mismatched VERSION, package.json, and package-lock.json", async () => {
    const repo = makeTempDir("nomsod-doctor-");
    mkdirSync(path.join(repo, "dist", "bootstrap"), { recursive: true });
    mkdirSync(path.join(repo, "dist", "gateway"), { recursive: true });
    writeFileSync(path.join(repo, "dist", "bootstrap", "supervisor.js"), "// ok\n");
    writeFileSync(path.join(repo, "dist", "gateway", "main.js"), "// ok\n");
    writeFileSync(path.join(repo, "VERSION"), "1.2.3\n");
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "nomsod-mcp", version: "1.2.3" }));
    writeFileSync(
      path.join(repo, "package-lock.json"),
      JSON.stringify({ name: "nomsod-mcp", version: "1.2.3", packages: { "": { version: "1.2.3" } } })
    );
    writeFileSync(path.join(repo, ".env.example"), "NOMSOD_CLUSTER_ID=demo\nNOMSOD_OWNER_KEY=secret\n");
    writeFileSync(path.join(repo, ".env"), "NOMSOD_CLUSTER_ID=demo\nNOMSOD_OWNER_KEY=abc\n");

    const okReport = await runDoctor({
      repoRoot: repo,
      runtimeRoot: path.join(repo, "nonexistent-runtime"),
      offline: true
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.failCount).toBe(0);
    expect(okReport.checks.find((c: { id: string }) => c.id === "version-parity")?.status).toBe("pass");
    expect(okReport.checks.find((c: { id: string }) => c.id === "env-file")?.status).toBe("pass");

    // Introduce version drift & missing .env key
    writeFileSync(path.join(repo, "VERSION"), "1.2.4\n");
    writeFileSync(path.join(repo, ".env"), "NOMSOD_CLUSTER_ID=demo\n");
    const badReport = await runDoctor({
      repoRoot: repo,
      runtimeRoot: path.join(repo, "nonexistent-runtime"),
      devRepoDir: path.join(repo, "not-a-git-repo"),
      offline: true
    });
    expect(badReport.ok).toBe(false);
    expect(badReport.failCount).toBe(1);
    expect(badReport.checks.find((c: { id: string }) => c.id === "version-parity")?.status).toBe("fail");
    expect(badReport.checks.find((c: { id: string }) => c.id === "env-file")?.status).toBe("warn");
    expect(badReport.checks.find((c: { id: string }) => c.id === "dev-repo-sync")?.status).toBe("warn");
  });

  it("parses .env keys while ignoring comments and stripping quotes", () => {
    const parsed = parseDotEnvKeys('# comment\nFOO="bar baz"\nSINGLE=\'qux\'\nEMPTY=\n');
    expect(parsed.get("FOO")).toBe("bar baz");
    expect(parsed.get("SINGLE")).toBe("qux");
    expect(parsed.get("EMPTY")).toBe("");
    expect(parsed.size).toBe(3);
  });
});

describe("Phase 4: scripts/release/sync-cluster-repos.mjs", () => {
  it("deduplicates aliases by updatedAtMs, filters local host, and parses remote status output", () => {
    const mesh = {
      nodes: {
        d1: { alias: "nomsod-mac", displayName: "mac-old", hostname: "mac", platform: "darwin", updatedAtMs: 100 },
        d2: { alias: "nomsod-mac", displayName: "mac", hostname: "mac", platform: "darwin", updatedAtMs: 200 },
        d3: { alias: "nomsod-undie", displayName: "Undie", hostname: "UNDIE", platform: "win32", updatedAtMs: 300 },
        d4: { alias: "nomsod-gun", displayName: "gun", hostname: "gun", platform: "win32", updatedAtMs: 150 }
      }
    };

    const peers = selectPeerTargets(mesh, { localHostname: "undie.local" });
    expect(peers.map((p: { alias: string; displayName: string }) => `${p.alias}:${p.displayName}`)).toEqual([
      "nomsod-gun:gun",
      "nomsod-mac:mac"
    ]);

    const filtered = selectPeerTargets(mesh, { localHostname: "undie", aliases: ["nomsod-mac"] });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].alias).toBe("nomsod-mac");

    const winArgs = buildSshArgs({ alias: "nomsod-gun", platform: "win32" }, 7);
    expect(winArgs).toContain("ConnectTimeout=7");
    expect(winArgs[winArgs.length - 1]).toContain("-EncodedCommand");

    const posixArgs = buildSshArgs({ alias: "nomsod-mac", platform: "darwin" }, 5);
    expect(posixArgs[posixArgs.length - 1]).toContain("base64 -d 2>/dev/null || base64 -D");

    expect(parseRemoteStatusOutput("STATUS=synced FROM=aaa TO=bbb REPO=/tmp/r\n", "", 0)).toEqual({
      status: "synced",
      detail: "synced FROM=aaa TO=bbb REPO=/tmp/r"
    });
    expect(parseRemoteStatusOutput("STATUS=skipped:dirty REPO=/tmp/r\n", "", 0)).toEqual({
      status: "skipped",
      detail: "skipped:dirty REPO=/tmp/r"
    });
    expect(parseRemoteStatusOutput("", "ssh: connect timed out", 255)).toEqual({
      status: "unreachable",
      detail: "unreachable (exit=255)"
    });
  });

  it("runs peer syncs in parallel and isolates failures cleanly", async () => {
    const mesh = {
      nodes: {
        a: { alias: "nomsod-mac", displayName: "mac", hostname: "mac", platform: "darwin", updatedAtMs: 200 },
        b: { alias: "nomsod-gun", displayName: "gun", hostname: "gun", platform: "win32", updatedAtMs: 200 }
      }
    };
    let inFlight = 0;
    let maxInFlight = 0;

    const out = await syncClusterRepos({
      mesh,
      localHostname: "undie",
      sshRunner: async (_args: string[], _timeout: number, target: { alias: string }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 30));
        inFlight -= 1;
        if (target.alias === "nomsod-mac") {
          return { exitCode: 0, stdout: "STATUS=synced FROM=111 TO=222 REPO=/repo\n", stderr: "" };
        }
        return { exitCode: 255, stdout: "", stderr: "Connection refused" };
      }
    });

    expect(maxInFlight).toBe(2);
    expect(out.ok).toBe(true);
    expect(out.results).toEqual([
      { node: "gun", alias: "nomsod-gun", platform: "win32", status: "unreachable", detail: "unreachable (exit=255)" },
      { node: "mac", alias: "nomsod-mac", platform: "darwin", status: "synced", detail: "synced FROM=111 TO=222 REPO=/repo" }
    ]);
  });
});

describe("Phase 4: scripts/mcp/codex-mcp-bridge.mjs", () => {
  it("handles MCP JSON-RPC initialize, ping, tools/list, and tool calls against a mock CODEX_BIN", async () => {
    const tmp = makeTempDir("nomsod-codex-bridge-");
    const mockJs = path.join(tmp, "mock-codex.mjs");
    writeFileSync(
      mockJs,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.999.0-test");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  console.log("Logged in via test");
  process.exit(0);
}
if (args[0] === "exec" && args[1] === "review") {
  console.log("REVIEW_OK:" + args.join(" "));
  process.exit(0);
}
if (args[0] === "exec" && args[1] === "resume") {
  const stdin = fs.readFileSync(0, "utf8").trim();
  console.log("RESUME_OK:" + stdin);
  process.exit(0);
}
if (args[0] === "exec") {
  const outIdx = args.indexOf("-o");
  const stdin = fs.readFileSync(0, "utf8").trim();
  if (outIdx >= 0 && args[outIdx + 1]) {
    fs.writeFileSync(args[outIdx + 1], "EXEC_OUT:" + stdin, "utf8");
  }
  process.exit(0);
}
console.error("unexpected args: " + args.join(" "));
process.exit(2);
`.trimStart()
    );

    const mockBin =
      process.platform === "win32"
        ? path.join(tmp, "mock-codex.cmd")
        : path.join(tmp, "mock-codex.sh");
    if (process.platform === "win32") {
      writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`);
    } else {
      writeFileSync(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`);
      chmodSync(mockBin, 0o755);
    }

    const bridgePath = path.resolve("scripts/mcp/codex-mcp-bridge.mjs");
    const child = spawn(process.execPath, [bridgePath], {
      env: { ...process.env, CODEX_BIN: mockBin },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    rl.on("line", line => {
      const parsed = JSON.parse(line) as { id?: number };
      if (typeof parsed.id === "number" && pending.has(parsed.id)) {
        const resolve = pending.get(parsed.id)!;
        pending.delete(parsed.id);
        resolve(parsed);
      }
    });

    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 10_000);
        pending.set(id, msg => {
          clearTimeout(t);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const init = await rpc(1, "initialize", {});
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("nomsod-codex-mcp");

      const ping = await rpc(2, "ping");
      expect(ping.result).toEqual({});

      const list = await rpc(3, "tools/list");
      const tools = (list.result as { tools: Array<{ name: string }> }).tools.map(t => t.name);
      expect(tools).toEqual(["codex_status", "codex_exec", "codex_review", "codex_resume"]);

      const statusRes = await rpc(4, "tools/call", { name: "codex_status", arguments: {} });
      const statusPayload = JSON.parse(
        ((statusRes.result as { content: Array<{ text: string }> }).content[0]?.text) || "{}"
      ) as { ok: boolean; version: string };
      expect(statusPayload.ok).toBe(true);
      expect(statusPayload.version).toContain("0.999.0-test");

      const execRes = await rpc(5, "tools/call", { name: "codex_exec", arguments: { prompt: "hello world" } });
      expect((execRes.result as { isError?: boolean }).isError).toBe(false);
      expect((execRes.result as { content: Array<{ text: string }> }).content[0].text).toBe("EXEC_OUT:hello world");

      const reviewRes = await rpc(6, "tools/call", {
        name: "codex_review",
        arguments: { uncommitted: true, prompt: "check A & B spacing" }
      });
      expect((reviewRes.result as { isError?: boolean }).isError).toBe(false);
      const reviewText = (reviewRes.result as { content: Array<{ text: string }> }).content[0].text;
      expect(reviewText).toContain("--uncommitted");
      expect(reviewText).toContain("check A & B spacing");

      const resumeRes = await rpc(7, "tools/call", { name: "codex_resume", arguments: { prompt: "continue" } });
      expect((resumeRes.result as { isError?: boolean }).isError).toBe(false);
      expect((resumeRes.result as { content: Array<{ text: string }> }).content[0].text).toBe("RESUME_OK:continue");

      const badPrompt = await rpc(8, "tools/call", { name: "codex_exec", arguments: { prompt: "" } });
      expect((badPrompt.result as { isError?: boolean }).isError).toBe(true);

      const unknownMethod = await rpc(9, "nonexistent/method");
      expect((unknownMethod.error as { code: number }).code).toBe(-32601);
    } finally {
      rl.close();
      child.kill();
    }
  });
});

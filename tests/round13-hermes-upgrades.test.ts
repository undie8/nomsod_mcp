import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildScrubbedShellEnv,
  headTailSplitLines,
  isSensitiveNomsodEnvKey
} from "../src/agent/shell-helper.js";
import { JobManager } from "../src/agent/job-manager.js";
import {
  applyFuzzyReplacement,
  assertSafeTextWriteTarget,
  runFastSyntaxLint
} from "../src/agent/file-safety-and-lint.js";
import { executeAction } from "../src/agent/actions.js";
import {
  isUpstreamToolAllowed,
  sanitizeToolFilterList
} from "../src/shared/upstream-mcp-types.js";
import { ClusterUpstreamMcpStore } from "../src/supervisor/upstream-mcp-store.js";
import { UpstreamMcpManager } from "../src/agent/upstream-mcp-client.js";
import {
  createToolAuditLogger,
  readRecentAuditEntries
} from "../src/gateway/audit-log.js";
import {
  createNomsodMcpHandler,
  runWithMcpRequestContext
} from "../src/gateway/mcp.js";

describe("Round 13 Hermes-inspired upgrades", () => {
  it("1. scrubs internal Nomsod secrets from child shell env while preserving user vars", async () => {
    expect(isSensitiveNomsodEnvKey("NOMSOD_CLUSTER_KEY")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_PAIRING_TOKEN")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_OWNER_KEY")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_CONTROL_KEY")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_GOOGLE_AUTH_CLIENT_SECRET")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_TUNNEL_CREDENTIALS")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_SIGNING_KEY_PEM")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_JWT_SECRET_B64")).toBe(true);
    expect(isSensitiveNomsodEnvKey("NOMSOD_GATEWAY_PORT")).toBe(false);
    expect(isSensitiveNomsodEnvKey("GITHUB_TOKEN")).toBe(false);

    const scrubbed = buildScrubbedShellEnv(
      {
        PATH: "/usr/bin",
        NOMSOD_CLUSTER_KEY: "super-secret",
        NOMSOD_PAIRING_TOKEN: "pair-secret",
        NOMSOD_GATEWAY_PORT: "34100",
        GITHUB_TOKEN: "user-gh-token"
      },
      { NO_COLOR: "1" }
    );
    expect(scrubbed.NOMSOD_CLUSTER_KEY).toBeUndefined();
    expect(scrubbed.NOMSOD_PAIRING_TOKEN).toBeUndefined();
    expect(scrubbed.NOMSOD_GATEWAY_PORT).toBe("34100");
    expect(scrubbed.GITHUB_TOKEN).toBe("user-gh-token");
    expect(scrubbed.NO_COLOR).toBe("1");

    const prevKey = process.env.NOMSOD_CLUSTER_KEY;
    process.env.NOMSOD_CLUSTER_KEY = "do-not-leak-me";
    try {
      const manager = new JobManager();
      const res = await manager.executeSync({
        command: `node -e "console.log('VAL=' + (process.env.NOMSOD_CLUSTER_KEY || 'SCRUBBED'))"`
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("VAL=SCRUBBED");
    } finally {
      if (prevKey === undefined) delete process.env.NOMSOD_CLUSTER_KEY;
      else process.env.NOMSOD_CLUSTER_KEY = prevKey;
    }
  });

  it("2. enforces upstream MCP per-tool allow/deny filters and stdio crash backoff", async () => {
    expect(sanitizeToolFilterList([" foo ", "bar", "foo", ""])).toEqual(["foo", "bar"]);
    expect(isUpstreamToolAllowed({}, "any_tool")).toBe(true);
    expect(isUpstreamToolAllowed({ allowedTools: ["read_a", "read_b"] }, "read_a")).toBe(true);
    expect(isUpstreamToolAllowed({ allowedTools: ["read_a", "read_b"] }, "delete_x")).toBe(false);
    expect(isUpstreamToolAllowed({ disabledTools: ["delete_x"] }, "delete_x")).toBe(false);
    expect(
      isUpstreamToolAllowed({ allowedTools: ["a", "b"], disabledTools: ["b"] }, "b")
    ).toBe(false);

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r13-mcp-"));
    try {
      const store = new ClusterUpstreamMcpStore({ rootDir: tmpRoot, nodeName: "test-node" });
      await store.initialize();
      const saved = await store.save({
        id: "filtered-mcp",
        transport: "stdio",
        command: "node",
        args: ["-v"],
        allowedTools: ["safe_read", "safe_list"],
        disabledTools: ["safe_list"]
      });
      expect(saved.record.allowedTools).toEqual(["safe_read", "safe_list"]);
      expect(saved.record.disabledTools).toEqual(["safe_list"]);
      const toggled = await store.setEnabled("filtered-mcp", false);
      expect(toggled.record.allowedTools).toEqual(["safe_read", "safe_list"]);
      expect(toggled.record.disabledTools).toEqual(["safe_list"]);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }

    let nowMs = 1_000_000;
    const manager = new UpstreamMcpManager({
      backoffBaseMs: 2_000,
      backoffMaxMs: 30_000,
      now: () => nowMs
    });
    try {
      const brokenSpec = {
        id: "broken-stdio",
        command: "/nonexistent/nomsod-binary-does-not-exist",
        args: []
      };
      await expect(manager.listTools(brokenSpec, 2_000)).rejects.toThrow();
      const state1 = manager.getBackoffState("broken-stdio");
      // Single spawn error must not double-count across child.on("error") + readyPromise.catch
      expect(state1?.failures).toBe(1);
      expect(state1?.nextRetryAtMs).toBe(nowMs + 2_000);

      // Immediate retry while in backoff window should fail fast with backoff error
      await expect(manager.listTools(brokenSpec, 2_000)).rejects.toThrow(/crash backoff/i);

      // Manual close clears backoff
      manager.closeSession("broken-stdio", "closed");
      expect(manager.getBackoffState("broken-stdio")).toBeUndefined();
    } finally {
      manager.closeAll();
    }
  });

  it("3. supports head_tail output mode in JobManager while keeping tail default", async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `L${i + 1}`);
    const split = headTailSplitLines(lines, 10);
    expect(split[0]).toBe("L1");
    expect(split[split.length - 1]).toBe("L100");
    expect(split.some(l => l.includes("omitted"))).toBe(true);

    const manager = new JobManager();
    const started = await manager.start({
      command: `node -e "for (let i = 1; i <= 60; i++) console.log('ROW_' + i);"`
    });
    const tailStatus = await manager.waitForStatus(started.jobId, 10, 10_000, "tail");
    expect(tailStatus?.status).toBe("completed");
    expect(tailStatus?.stdoutTail).not.toContain("ROW_1\n");
    expect(tailStatus?.stdoutTail).toContain("ROW_60");

    const headTailStatus = manager.getStatus(started.jobId, 10, "head_tail");
    expect(headTailStatus?.stdoutTail).toContain("ROW_1");
    expect(headTailStatus?.stdoutTail).toContain("ROW_60");
    expect(headTailStatus?.stdoutTail).toContain("omitted");
  });

  it("4. blocks text writes to sensitive system paths and binary/SQLite sidecar files", async () => {
    expect(() => assertSafeTextWriteTarget("/etc/hosts")).toThrow(/sensitive system/i);
    expect(() => assertSafeTextWriteTarget("/private/etc/passwd")).toThrow(/sensitive system/i);
    expect(() => assertSafeTextWriteTarget("/var/run/docker.sock")).toThrow(/sensitive system/i);
    expect(() => assertSafeTextWriteTarget("/tmp/app.sqlite-wal")).toThrow(/SQLite sidecar/i);
    expect(() => assertSafeTextWriteTarget("/tmp/data.db-shm")).toThrow(/SQLite sidecar/i);
    expect(() => assertSafeTextWriteTarget("/tmp/logo.png")).toThrow(/binary\/opaque/i);
    expect(() => assertSafeTextWriteTarget("/tmp/doc.pdf")).toThrow(/binary\/opaque/i);
    expect(() => assertSafeTextWriteTarget("/tmp/safe-file.ts")).not.toThrow();
    expect(() => assertSafeTextWriteTarget("/tmp/schema.sql")).not.toThrow();

    await expect(
      executeAction("fs.write", { path: "/tmp/blocked-image.png", content: "not-a-png" })
    ).rejects.toThrow(/binary\/opaque/i);

    // Symlink to blocked extension must also be rejected
    const symDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r13-sym-"));
    try {
      const realDb = path.join(symDir, "real.sqlite");
      await fs.writeFile(realDb, "binary-placeholder", "utf8");
      const linkPath = path.join(symDir, "innocent.txt");
      let symlinkCreated = false;
      try {
        await fs.symlink(realDb, linkPath);
        symlinkCreated = true;
      } catch (err: any) {
        if (!(process.platform === "win32" && err?.code === "EPERM")) throw err;
      }
      if (symlinkCreated) {
        expect(() => assertSafeTextWriteTarget(linkPath)).toThrow(/binary\/opaque/i);
      }
    } finally {
      await fs.rm(symDir, { recursive: true, force: true });
    }
  });

  it("5. supports optional fuzzyMatch (indentation + Unicode quotes) and post-edit syntax lint", async () => {
    const src = "function hi() {\n    const msg = “hello — world”;\n    return msg;\n}\n";
    const indentRes = applyFuzzyReplacement(
      src,
      "  const msg = “hello — world”;\n  return msg;",
      "    const msg = 'hi';\n    return msg;",
      1
    );
    expect(indentRes?.strategy).toBe("line_trimmed");
    expect(indentRes?.content).toContain("const msg = 'hi';");

    const unicodeRes = applyFuzzyReplacement(
      src,
      'const msg = "hello - world";',
      'const msg = "hello!";',
      1
    );
    expect(unicodeRes?.strategy).toBe("unicode_normalized");
    expect(unicodeRes?.content).toContain('const msg = "hello!";');

    // Ambiguous exact match (2 occurrences when 1 expected) must NOT fall through to fuzzy
    expect(applyFuzzyReplacement("foo\n  foo bar\n", "foo", "baz", 1)).toBeNull();

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r13-edit-"));
    try {
      const jsonFile = path.join(tmpDir, "config.json");
      const writeOk = (await executeAction("fs.write", {
        path: jsonFile,
        content: '{"name": "nomsod", "ok": true}\n',
        lint: true
      })) as any;
      expect(writeOk.lint).toEqual({ ok: true, linter: "json", errors: [] });

      // Fuzzy patch with drifted indentation + broken JSON lint check
      const patchBad = (await executeAction("fs.patch", {
        path: jsonFile,
        expectedSha256: writeOk.sha256,
        fuzzyMatch: true,
        lint: true,
        replacements: [
          {
            oldText: '   {"name": "nomsod", "ok": true}',
            newText: '{"name": "nomsod", "ok": }'
          }
        ]
      })) as any;
      expect(patchBad.matchStrategies).toEqual(["line_trimmed"]);
      expect(patchBad.lint.ok).toBe(false);
      expect(patchBad.lint.linter).toBe("json");
      expect(patchBad.lint.errors.length).toBeGreaterThan(0);

      // Node --check syntax lint on .mjs
      const jsFile = path.join(tmpDir, "valid.mjs");
      await fs.writeFile(jsFile, "export const x = 42;\n", "utf8");
      const jsOk = await runFastSyntaxLint(jsFile, "export const x = 42;\n");
      expect(jsOk).toEqual({ ok: true, linter: "node-check", errors: [] });

      const badJsFile = path.join(tmpDir, "broken.mjs");
      await fs.writeFile(badJsFile, "export const x = (\n", "utf8");
      const jsBad = await runFastSyntaxLint(badJsFile, "export const x = (\n");
      expect(jsBad?.ok).toBe(false);
      expect(jsBad?.linter).toBe("node-check");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("6. includes polite active-job OTA drain logic in Windows and macOS updaters", async () => {
    const winScript = await fs.readFile(path.resolve("scripts/windows/update.ps1"), "utf8");
    expect(winScript).toContain("Wait-NomsodActiveJobsDrain");
    expect(winScript).toContain("activeJobs");
    expect(winScript).toContain("NOMSOD_AGENT_GUARDIAN_HEALTH_PORT");

    const macScript = await fs.readFile(path.resolve("scripts/macos/update.sh"), "utf8");
    expect(macScript).toContain("wait_for_active_jobs_drain");
    expect(macScript).toContain("activeJobs");
    expect(macScript).toContain("--force");
  });

  it("7. records approvalMode, approvalProvenance, and accountEmail in tool audit log", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r13-audit-"));
    const auditFile = path.join(tmpDir, "tool-audit.jsonl");
    try {
      const auditLogger = createToolAuditLogger({ filePath: auditFile });
      const handler = createNomsodMcpHandler(
        {
          listDevices: async () => [{ deviceId: "dev1", name: "Mac", online: true }],
          request: async () => ({ ok: true })
        },
        { approvalMode: "balanced", auditLogger }
      );
      try {
        const callTool = async (name: string, args: Record<string, unknown>) =>
          runWithMcpRequestContext({ accountEmail: "gunnctm@gmail.com" }, () =>
            handler.fetch(
              new Request("http://localhost/mcp", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  "mcp-protocol-version": "2025-06-18"
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name, arguments: args }
                })
              })
            )
          );

        const r1 = await callTool("list_computers", {});
        expect(r1.status).toBe(200);
        const r2 = await callTool("create_directory", { deviceId: "dev1", path: "/tmp/x" });
        expect(r2.status).toBe(200);
        const r3 = await callTool("execute_command", { deviceId: "dev1", command: "echo hi" });
        expect(r3.status).toBe(200);

        await auditLogger.flush();
        const entries = await readRecentAuditEntries(auditFile, { limit: 10 });
        const byTool = new Map(entries.map(e => [e.tool, e]));

        expect(byTool.get("list_computers")?.approvalMode).toBe("balanced");
        expect(byTool.get("list_computers")?.approvalProvenance).toBe("read_only");
        expect(byTool.get("list_computers")?.accountEmail).toBe("gunnctm@gmail.com");

        expect(byTool.get("create_directory")?.approvalProvenance).toBe("balanced_write_auto");
        expect(byTool.get("execute_command")?.approvalProvenance).toBe("balanced_destructive_prompt");
      } finally {
        await handler.close();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

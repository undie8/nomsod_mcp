import { describe, expect, it } from "vitest";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { OAuthService } from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { createCoalescedSyncController } from "../src/supervisor/cluster-store-sync-core.js";
import {
  extractMappedIpv4,
  isIpv6Loopback,
  isIpv6Unspecified
} from "../src/shared/ssrf-ip.js";
import { summarizeDirectoryTree } from "../src/agent/native-helper.js";
import {
  buildCuaKeyPressCall,
  buildCuaMoveCursorArgs,
  buildCuaRunScriptCall,
  buildCuaRunStepsCall
} from "../src/agent/cua-process-utils.js";
import { isUpstreamMcpAction } from "../src/agent/actions-shell-and-mcp.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Phase 32 upgrades (v0.4.142)", () => {
  it("detects expanded IPv6 loopback, unspecified, and IPv4-mapped forms", () => {
    expect(isIpv6Loopback("::1")).toBe(true);
    expect(isIpv6Loopback("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isIpv6Loopback("0000:0000:0000:0000:0000:0000:0000:0001")).toBe(true);
    expect(isIpv6Loopback("::2")).toBe(false);

    expect(isIpv6Unspecified("::")).toBe(true);
    expect(isIpv6Unspecified("0:0:0:0:0:0:0:0")).toBe(true);
    expect(isIpv6Unspecified("::1")).toBe(false);

    expect(extractMappedIpv4("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(extractMappedIpv4("::ffff:7f00:1")).toBe("127.0.0.1");
  });

  it("wires IPv6 SSRF helpers, /workers cookie stripping, relay allowlist, and dashboard reqId tracing", () => {
    const relayHttp = fs.readFileSync(path.resolve("src/supervisor/relay-http.ts"), "utf8");
    expect(relayHttp).toContain("isIpv6Loopback");
    expect(relayHttp).toContain("isIpv6Unspecified");

    const actionsBinary = fs.readFileSync(path.resolve("src/agent/actions-binary.ts"), "utf8");
    expect(actionsBinary).toContain("extractMappedIpv4");
    expect(actionsBinary).toContain("isIpv6Loopback");
    expect(actionsBinary).toContain("isIpv6Unspecified");

    const dashboard = fs.readFileSync(path.resolve("src/supervisor/dashboard.ts"), "utf8");
    expect(dashboard).toContain("delete headers.cookie;");

    const controlRoutes = fs.readFileSync(
      path.resolve("src/supervisor/control-store-routes.ts"),
      "utf8"
    );
    expect(controlRoutes).toContain("ALLOWED_RELAY_EVENTS");

    const activityUi = fs.readFileSync(
      path.resolve("src/supervisor/dashboard-client-activity-and-install.ts"),
      "utf8"
    );
    expect(activityUi).toContain("activityReqId");
    expect(activityUi).toContain("&reqId=");
  });

  it("propagates dashboard session revocations across OAuthService instances", async () => {
    const dirA = makeTempDir("nomsod-oauth-a-");
    const dirB = makeTempDir("nomsod-oauth-b-");
    try {
      const revokedEvents: Array<{ tokenKey: string; expiresAt: number }> = [];
      const storeA = new OAuthStore(path.join(dirA, "oauth.json"));
      const storeB = new OAuthStore(path.join(dirB, "oauth.json"));
      const nodeA = new OAuthService("https://node-a.example.test", "owner-key-secret", storeA, {
        onTokenRevoked: (tokenKey, expiresAt) => {
          revokedEvents.push({ tokenKey, expiresAt });
        }
      });
      const nodeB = new OAuthService("https://node-b.example.test", "owner-key-secret", storeB);

      const fakeReq = {
        headers: { cookie: "nomsod_dash=sample-session-token-123" }
      } as IncomingMessage;

      await nodeA.revokeDashboardSession(fakeReq);
      expect(revokedEvents.length).toBe(1);
      expect(revokedEvents[0]!.tokenKey.startsWith("dash:")).toBe(true);

      const exported = nodeA.exportRevokedTokens();
      expect(Object.keys(exported).length).toBe(1);
      const tokenKey = Object.keys(exported)[0]!;
      expect(storeB.isRevokedTokenSync(tokenKey)).toBe(false);

      const added = await nodeB.mergeRevokedTokens(exported);
      expect(added).toBe(1);
      expect(storeB.isRevokedTokenSync(tokenKey)).toBe(true);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent cluster store sync triggers and drains cleanly on stop", async () => {
    let runs = 0;
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const controller = createCoalescedSyncController<number>({
      intervalMs: 60_000,
      emptyResult: () => 0,
      runOnce: async () => {
        runs += 1;
        if (runs === 1) {
          await firstGate;
        }
        return runs;
      }
    });

    const p1 = controller.runNow();
    const p2 = controller.runNow();
    const p3 = controller.runNow();
    expect(controller.isRunning()).toBe(true);

    releaseFirst?.();
    const results = await Promise.all([p1, p2, p3]);
    expect(runs).toBe(2);
    expect(results[0]).toBe(2);
    expect(controller.isRunning()).toBe(false);

    await controller.stop();
    expect(controller.isStopped()).toBe(true);
    expect(await controller.runNow()).toBe(0);
    expect(runs).toBe(2);
  });

  it("summarizes directory trees via TS fallback and native helper consistently", async () => {
    const dir = makeTempDir("nomsod-tree-");
    const prevBin = process.env.NOMSOD_NATIVE_BIN;
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".hidden"), { recursive: true });
      fs.writeFileSync(path.join(dir, "README.md"), "hello");
      fs.writeFileSync(path.join(dir, "src", "big.ts"), "a".repeat(200));
      fs.writeFileSync(path.join(dir, "src", "small.ts"), "b".repeat(50));
      fs.writeFileSync(path.join(dir, "node_modules", "pkg", "ignored.js"), "x".repeat(500));
      fs.writeFileSync(path.join(dir, ".hidden", "secret.txt"), "secret");

      process.env.NOMSOD_NATIVE_BIN = "none";
      const tsSummary = await summarizeDirectoryTree({ path: dir, topLargest: 2 });
      expect(tsSummary.engine).toBe("ts");
      expect(tsSummary.fileCount).toBe(3);
      expect(tsSummary.dirCount).toBe(1);
      expect(tsSummary.totalBytes).toBe(255);
      expect(tsSummary.skippedIgnoredDirs).toBe(1);
      expect(tsSummary.extensionCounts[".ts"]).toBe(2);
      expect(tsSummary.extensionCounts[".md"]).toBe(1);
      expect(tsSummary.topLargestFiles[0]).toEqual({ path: "src/big.ts", bytes: 200 });

      if (prevBin === undefined) {
        delete process.env.NOMSOD_NATIVE_BIN;
      } else {
        process.env.NOMSOD_NATIVE_BIN = prevBin;
      }
      const autoSummary = await summarizeDirectoryTree({ path: dir, topLargest: 2 });
      expect(autoSummary.fileCount).toBe(tsSummary.fileCount);
      expect(autoSummary.dirCount).toBe(tsSummary.dirCount);
      expect(autoSummary.totalBytes).toBe(tsSummary.totalBytes);
      expect(autoSummary.skippedIgnoredDirs).toBe(tsSummary.skippedIgnoredDirs);
      expect(autoSummary.topLargestFiles[0]).toEqual(tsSummary.topLargestFiles[0]);
    } finally {
      if (prevBin === undefined) {
        delete process.env.NOMSOD_NATIVE_BIN;
      } else {
        process.env.NOMSOD_NATIVE_BIN = prevBin;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds CUA action arguments and classifies upstream MCP actions cleanly", () => {
    const keyCall = buildCuaKeyPressCall({ pid: 123, key: "Enter", modifiers: ["meta", "alt"] });
    expect(keyCall.tool).toBe("hotkey");
    expect(keyCall.args.keys).toEqual(["cmd", "option", "return"]);

    const cursorArgs = buildCuaMoveCursorArgs({ x: 10, y: 20, pid: 55, windowId: 7 });
    expect(cursorArgs.target).toEqual({ kind: "window", pid: 55, window_id: 7 });

    const stepsCall = buildCuaRunStepsCall({ steps: [{ action: "click", x: 1, y: 2 }] });
    expect(stepsCall.timeoutMs).toBe(150_000);

    const scriptCall = buildCuaRunScriptCall({ script: "return 1;", timeoutMs: 5_000 });
    expect(scriptCall.args.timeout_ms).toBe(5_000);

    expect(isUpstreamMcpAction("upstream_mcp.call_tool")).toBe(true);
    expect(isUpstreamMcpAction("shell.exec")).toBe(false);
  });
});

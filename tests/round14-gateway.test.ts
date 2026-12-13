import { describe, expect, it, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { redactAuditValue, type ToolAuditEntry, type ToolAuditLogger } from "../src/gateway/audit-log.js";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { AgentHub } from "../src/gateway/agent-hub.js";
import { registerFilesystemTools } from "../src/gateway/tools/filesystem.js";
import { makeSecuredToolConfig, getToolAnnotations } from "../src/gateway/tool-security.js";

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  terminated = false;

  send(data: string) {
    if (this.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.closed.push({ code, reason });
    this.readyState = WebSocket.CLOSING;
  }

  terminate() {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }

  ping() {}
}

describe("Round 14 Slice A — Gateway & OAuth fixes", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("Fix #1: scrubs snake_case / SCREAMING_SNAKE_CASE assignments and Nomsod token prefixes", () => {
    const input = [
      "NOMSOD_PAIRING_TOKEN=super_secret_pairing",
      "access_token=abc123def456",
      'refresh_token: "ref_secret_99"',
      "client_secret=my_client_secret",
      "db_password=hunter2",
      "user_pin=4321",
      "spin=keepme"
    ].join(" ");

    const scrubbed = String(redactAuditValue(input));
    expect(scrubbed).toContain("NOMSOD_PAIRING_TOKEN=[REDACTED]");
    expect(scrubbed).toContain("access_token=[REDACTED]");
    expect(scrubbed).toContain("refresh_token:[REDACTED]");
    expect(scrubbed).toContain("client_secret=[REDACTED]");
    expect(scrubbed).toContain("db_password=[REDACTED]");
    expect(scrubbed).toContain("user_pin=[REDACTED]");
    expect(scrubbed).toContain("spin=keepme");
    expect(scrubbed).not.toContain("super_secret_pairing");
    expect(scrubbed).not.toContain("abc123def456");
    expect(scrubbed).not.toContain("ref_secret_99");
    expect(scrubbed).not.toContain("my_client_secret");
    expect(scrubbed).not.toContain("hunter2");
    expect(scrubbed).not.toContain("4321");

    const tokens = [
      "nma_0123456789abcdef",
      "nma2.eyJzdWIiOiJ0ZXN0In0.sig1234567890",
      "nmr_0123456789abcdef",
      "nmr2.eyJzdWIiOiJ0ZXN0In0.sig1234567890",
      "ndt_0123456789abcdef",
      "ndt2.eyJzdWIiOiJ0ZXN0In0.sig1234567890",
      "ngs_0123456789abcdef",
      "nac2.eyJzdWIiOiJ0ZXN0In0.sig1234567890",
      "ndsh1.eyJzdWIiOiJ0ZXN0In0.sig1234567890"
    ];

    for (const tok of tokens) {
      const out = String(redactAuditValue(`leaked ${tok} here`));
      expect(out, tok).toBe("leaked [REDACTED] here");
    }
  });

  it("Fix #2: redacts nested interactive inputs for desktop_action, desktop_run_steps, and desktop_run_script", () => {
    const actionRedacted = redactAuditValue(
      {
        deviceId: "dev-1",
        action: "type_text",
        arguments: { text: "my-secret-pass", value: "also-secret", x: 10 }
      },
      0,
      "desktop_action"
    ) as any;
    expect(actionRedacted.arguments.text).toBe("[REDACTED_INPUT]");
    expect(actionRedacted.arguments.value).toBe("[REDACTED_INPUT]");
    expect(actionRedacted.arguments.x).toBe(10);

    const stepsRedacted = redactAuditValue(
      {
        deviceId: "dev-1",
        steps: [
          { action: "type_text", text: "typed-secret" },
          { action: "set_value", value: "field-secret" }
        ]
      },
      0,
      "desktop_run_steps"
    ) as any;
    expect(stepsRedacted.steps[0].text).toBe("[REDACTED_INPUT]");
    expect(stepsRedacted.steps[1].value).toBe("[REDACTED_INPUT]");

    const scriptRedacted = redactAuditValue(
      {
        deviceId: "dev-1",
        script: "await cua.type('super-secret');"
      },
      0,
      "desktop_run_script"
    ) as any;
    expect(scriptRedacted.script).toBe("[REDACTED_INPUT]");
  });

  it("Fix #3: zero-arg MCP tools do not log SDK ctx as toolArgs and receive extra cleanly", async () => {
    const recorded: Array<Omit<ToolAuditEntry, "ts">> = [];
    const auditLogger: ToolAuditLogger = {
      filePath: "/tmp/audit.jsonl",
      record: entry => recorded.push(entry),
      flush: async () => {}
    };

    const handler = createNomsodMcpHandler(
      {
        listDevices: async () => [{ deviceId: "dev-1", online: true }],
        request: async () => ({}),
        runtimeStatus: async () => ({ generation: 1 })
      },
      { auditLogger }
    );

    try {
      const response = await handler.fetch(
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
            params: {
              name: "runtime_status",
              arguments: {}
            }
          })
        })
      );
      expect(response.status).toBe(200);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.tool).toBe("runtime_status");
      expect(recorded[0]!.ok).toBe(true);
      expect(recorded[0]!.args).toBeUndefined();
      expect(recorded[0]!.payloadBytes).toBe(0);
    } finally {
      await handler.close();
    }
  });

  it("Fix #4: call_upstream_mcp forwards fileBase64Fields directly without eager gateway fs.read_chunk", async () => {
    const hubRequests: Array<{ deviceId: string; method: string; params: unknown }> = [];
    const upstreamCalls: Array<Record<string, unknown>> = [];

    const handler = createNomsodMcpHandler({
      listDevices: async () => [],
      request: async (deviceId, method, params) => {
        hubRequests.push({ deviceId, method, params });
        return {};
      },
      listUpstreamMcps: async () => ({ mcps: [] }),
      upstreamMcpListTools: async () => ({ tools: [] }),
      upstreamMcpDescribeTool: async () => ({}),
      upstreamMcpCallTool: async params => {
        upstreamCalls.push(params as Record<string, unknown>);
        return { ok: true };
      }
    });

    try {
      const fileBase64Fields = [
        { field: "image", path: "C:\\tmp\\pic.png", deviceId: "dev-1" }
      ];
      const response = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "call_upstream_mcp",
              arguments: {
                mcpId: "test-mcp",
                toolName: "upload",
                arguments: { label: "demo" },
                fileBase64Fields,
                deviceId: "dev-1"
              }
            }
          })
        })
      );
      expect(response.status).toBe(200);
      expect(hubRequests).toHaveLength(0);
      expect(upstreamCalls).toHaveLength(1);
      expect(upstreamCalls[0]!.fileBase64Fields).toEqual(fileBase64Fields);
      expect(upstreamCalls[0]!.arguments).toEqual({ label: "demo" });
    } finally {
      await handler.close();
    }
  });

  it("Fix #5: OAuthStore.prune preserves all unexpired revokedClusterTokens beyond 4096 and prunes expired ones", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-r14-oauth-"));
    tempDirs.push(dir);
    const storeFile = path.join(dir, "oauth.json");

    const now = Date.now();
    const longLivedExp = now + 30 * 24 * 3600 * 1000; // 30 days (inserted FIRST)
    const shortLivedExp = now + 5 * 60 * 1000; // 5 minutes (inserted AFTER)
    const expiredExp = now - 1_000; // already expired

    const revokedClusterTokens: Record<string, number> = {};
    // Insert 10 long-lived refresh tokens first
    for (let i = 0; i < 10; i++) {
      revokedClusterTokens[`refresh_${i}`] = longLivedExp + i;
    }
    // Insert 4100 short-lived unexpired auth codes after
    for (let i = 0; i < 4100; i++) {
      revokedClusterTokens[`authcode_${i}`] = shortLivedExp + i;
    }
    // Insert 5 already-expired entries
    for (let i = 0; i < 5; i++) {
      revokedClusterTokens[`expired_${i}`] = expiredExp - i;
    }

    writeFileSync(
      storeFile,
      JSON.stringify({
        clients: {},
        accessTokens: {},
        refreshTokens: {},
        revokedClusterTokens
      }),
      "utf8"
    );

    const store = new OAuthStore(storeFile, "test-cluster-key", dir);
    await store.load();

    const remaining = (store as any).data.revokedClusterTokens as Record<string, number>;
    expect(Object.keys(remaining)).toHaveLength(4110);
    // All 10 long-lived refresh tokens must survive
    for (let i = 0; i < 10; i++) {
      expect(remaining[`refresh_${i}`]).toBe(longLivedExp + i);
    }
    // All unexpired short-lived auth codes must also survive until expiry
    expect(remaining["authcode_0"]).toBe(shortLivedExp);
    expect(remaining["authcode_4099"]).toBe(shortLivedExp + 4099);
    // Expired tokens must be pruned
    for (let i = 0; i < 5; i++) {
      expect(remaining[`expired_${i}`]).toBeUndefined();
    }
  });

  it("Fix #6 & #7: AgentHub helloDeadline frees unauthenticatedSockets + terminates, and reconnect supersede rejects old pending RPCs", async () => {
    vi.useFakeTimers();

    const registry = {
      verify: vi.fn(async () => true),
      pair: vi.fn(async () => "ndt_paired_token"),
      seen: vi.fn(async () => {})
    } as any;

    const hub = new AgentHub(registry, "pairing-secret", "cluster-1", 60_000);
    try {
      // Fix #7: helloDeadline timeout removes from unauthenticatedSockets immediately and schedules terminate
      const stalledWs = new FakeWebSocket();
      (hub as any).onConnection(stalledWs as unknown as WebSocket);
      expect((hub as any).unauthenticatedSockets.has(stalledWs)).toBe(true);

      vi.advanceTimersByTime(10_000);
      expect((hub as any).unauthenticatedSockets.has(stalledWs)).toBe(false);
      expect(stalledWs.closed).toEqual([{ code: 4001, reason: "hello timeout" }]);
      expect(stalledWs.terminated).toBe(false);

      vi.advanceTimersByTime(1_000);
      expect(stalledWs.terminated).toBe(true);

      // Fix #6: reconnect supersede rejects pending RPCs on old.ws immediately and schedules terminate fallback
      const ws1 = new FakeWebSocket();
      (hub as any).onConnection(ws1 as unknown as WebSocket);
      ws1.emit(
        "message",
        JSON.stringify({
          type: "hello",
          deviceToken: "valid-token",
          device: { deviceId: "dev-1", displayName: "Dev 1", platform: "win32", clusterId: "cluster-1" }
        })
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(ws1.sent.some(m => m.includes('"type":"ready"'))).toBe(true);

      const pendingPromise = hub.request("dev-1", "fs.stat", { path: "C:\\test" }, 60_000);

      const ws2 = new FakeWebSocket();
      (hub as any).onConnection(ws2 as unknown as WebSocket);
      ws2.emit(
        "message",
        JSON.stringify({
          type: "hello",
          deviceToken: "valid-token",
          device: { deviceId: "dev-1", displayName: "Dev 1", platform: "win32", clusterId: "cluster-1" }
        })
      );

      await expect(pendingPromise).rejects.toThrow("Device disconnected (superseded by reconnect): dev-1");
      expect(ws1.closed).toEqual([{ code: 4000, reason: "superseded by reconnect" }]);
      expect(ws1.terminated).toBe(false);

      vi.advanceTimersByTime(1_000);
      expect(ws1.terminated).toBe(true);
    } finally {
      hub.close();
    }
  });

  it("Fix #8: transfer_file aborts cleanly when extra.signal is aborted and sends abort: true to target", async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    const fakeServer = {
      registerTool: (name: string, _config: any, cb: (...args: any[]) => Promise<any>) => {
        handlers.set(name, cb);
      }
    } as any;

    const controller = new AbortController();
    const rpcCalls: Array<{ deviceId: string; method: string; params: any }> = [];
    const fakeHub = {
      listDevices: async () => [],
      request: async (deviceId: string, method: string, params: any) => {
        rpcCalls.push({ deviceId, method, params });
        if (method === "fs.read_chunk") {
          return {
            bytesRead: 4,
            nextOffset: 4,
            totalBytes: 8,
            eof: false,
            dataBase64: Buffer.from("abcd").toString("base64"),
            fileSha256: "a".repeat(64)
          };
        }
        if (method === "fs.write_chunk" && !params.abort) {
          // Simulate client cancelling after first chunk write
          controller.abort();
          return { ok: true };
        }
        return { aborted: true };
      }
    };

    const { readOnlyAnnotations, writeAnnotations, destructiveAnnotations } = getToolAnnotations("auto");
    registerFilesystemTools({
      server: fakeServer,
      hub: fakeHub,
      securedToolConfig: (cfg, ann) => makeSecuredToolConfig(cfg, ann),
      readOnlyAnnotations,
      writeAnnotations,
      destructiveAnnotations,
      tryCreatePreviewLink: async () => ({})
    });

    const transferHandler = handlers.get("transfer_file");
    expect(transferHandler).toBeDefined();

    await expect(
      transferHandler!(
        {
          sourceDeviceId: "src-1",
          sourcePath: "/tmp/a.bin",
          targetDeviceId: "dst-1",
          targetPath: "/tmp/b.bin",
          overwrite: true
        },
        { signal: controller.signal }
      )
    ).rejects.toThrow("transfer_file cancelled by client");

    expect(rpcCalls.map(c => c.method)).toEqual([
      "fs.read_chunk",
      "fs.write_chunk",
      "fs.write_chunk"
    ]);
    expect(rpcCalls[2]!.deviceId).toBe("dst-1");
    expect(rpcCalls[2]!.params.abort).toBe(true);
    expect(rpcCalls[2]!.params.tempId).toBe(rpcCalls[1]!.params.tempId);
  });
});

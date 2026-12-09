import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createToolAuditLogger,
  isToolAuditEnabled,
  readRecentAuditEntries,
  redactAuditValue
} from "../src/gateway/audit-log.js";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";
import {
  PEER_SYNC_MAX_FUTURE_SECONDS,
  PEER_SYNC_TOKEN_TTL_SECONDS,
  createPeerRequestAuth,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";

describe("tool audit logger", () => {
  it("defaults enabled and honors falsey NOMSOD_AUDIT_LOG overrides", () => {
    expect(isToolAuditEnabled({})).toBe(true);
    expect(isToolAuditEnabled({ NOMSOD_AUDIT_LOG: "0" })).toBe(false);
    expect(isToolAuditEnabled({ NOMSOD_AUDIT_LOG: "false" })).toBe(false);
    expect(isToolAuditEnabled({ NOMSOD_AUDIT_LOG: "off" })).toBe(false);
  });

  it("redacts sensitive keys, inline string secrets, and clips long strings", () => {
    const out = redactAuditValue({
      command: "curl -H 'Authorization: Bearer super_secret_token_123' https://admin:s3cr3t@example.com?api_key=xyz999",
      token: "super-secret",
      sessionId: "sess-secret-123",
      nested: { owner_key: "abc", password: "xyz" },
      longText: "a".repeat(600)
    }) as Record<string, any>;
    expect(out.command).not.toContain("super_secret_token_123");
    expect(out.command).not.toContain("s3cr3t");
    expect(out.command).not.toContain("xyz999");
    expect(out.command).toContain("Bearer [REDACTED]");
    expect(out.command).toContain("https://admin:[REDACTED]@example.com");
    expect(out.command).toContain("api_key=[REDACTED]");
    expect(out.token).toBe("[REDACTED]");
    expect(out.sessionId).toBe("[REDACTED]");
    expect(out.nested.owner_key).toBe("[REDACTED]");
    expect(out.nested.password).toBe("[REDACTED]");
    expect(out.longText).toContain("...(600 chars)");
  });

  it("writes JSONL records and rotates when exceeding maxBytes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-audit-"));
    try {
      const filePath = path.join(dir, "tool-audit.jsonl");
      const logger = createToolAuditLogger({ filePath, maxBytes: 4096 });
      for (let i = 0; i < 40; i++) {
        logger.record({
          tool: "list_directory",
          ok: true,
          durationMs: 12.345,
          deviceId: "dev-1",
          args: { path: `D:\\Projects\\item-${i}-${"x".repeat(120)}`, api_key: "secret" }
        });
      }
      await logger.flush();

      const active = await fs.readFile(filePath, "utf8");
      const rotated = await fs.readFile(`${filePath}.1`, "utf8");
      expect(rotated.length).toBeGreaterThan(0);
      const lastLine = JSON.parse(active.trim().split("\n").pop()!);
      expect(lastLine.tool).toBe("list_directory");
      expect(lastLine.ok).toBe(true);
      expect(lastLine.payloadBytes).toBeGreaterThan(0);
      expect(lastLine.args.api_key).toBe("[REDACTED]");

      // Reading more entries than remain in active file falls back seamlessly to .1
      const activeCount = active.trim().split("\n").length;
      const combined = await readRecentAuditEntries(filePath, { limit: activeCount + 5 });
      expect(combined.length).toBe(activeCount + 5);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("filters recent audit entries by tool, deviceId, and errorsOnly and serves get_recent_activity & ping_device over MCP", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-audit-mcp-"));
    try {
      const filePath = path.join(dir, "tool-audit.jsonl");
      const logger = createToolAuditLogger({ filePath });
      logger.record({ tool: "list_directory", ok: true, durationMs: 5, deviceId: "dev-a", args: { path: "/tmp", token: "secret" } });
      logger.record({ tool: "execute_command", ok: false, durationMs: 42, deviceId: "dev-b", error: "boom" });
      logger.record({ tool: "read_text_file", ok: true, durationMs: 8, deviceId: "dev-a", args: { path: "/etc/hosts" } });
      await logger.flush();

      const devAOnly = await readRecentAuditEntries(filePath, { deviceId: "dev-a" });
      expect(devAOnly.map(e => e.tool)).toEqual(["read_text_file", "list_directory"]);

      const errors = await readRecentAuditEntries(filePath, { errorsOnly: true });
      expect(errors).toHaveLength(1);
      expect(errors[0].tool).toBe("execute_command");

      const handler = createNomsodMcpHandler(
        {
          listDevices: async () => [
            { deviceId: "dev-a", displayName: "Undie", online: true },
            { deviceId: "dev-off", displayName: "Mac", online: false }
          ],
          request: async (deviceId, method) => {
            if (method === "agent.ping") {
              return { pong: true, agentTime: "2026-12-08T12:00:00.000Z", uptimeSeconds: 120 };
            }
            throw new Error(`unexpected ${deviceId}:${method}`);
          }
        },
        { auditLogger: logger }
      );

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await handler.fetch(new Request("http://localhost/mcp", {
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
        }));
        const raw = await res.text();
        const dataLine = raw.split(/\r?\n/).find(l => l.startsWith("data: "));
        const parsed = JSON.parse(dataLine!.slice(6));
        return JSON.parse(parsed.result.content[0].text);
      };

      try {
        // get_recent_activity omits args by default
        const compact = await callTool("get_recent_activity", { tool: "list_directory" });
        expect(compact.count).toBe(1);
        expect(compact.entries[0].tool).toBe("list_directory");
        expect(compact.entries[0]).not.toHaveProperty("args");

        // get_recent_activity with includeArgs=true returns redacted args
        const withArgs = await callTool("get_recent_activity", { tool: "list_directory", includeArgs: true });
        expect(withArgs.entries[0].args.token).toBe("[REDACTED]");

        // ping_device single target
        const singlePing = await callTool("ping_device", { deviceId: "dev-a" });
        expect(singlePing.ok).toBe(true);
        expect(singlePing.deviceId).toBe("dev-a");
        expect(typeof singlePing.latencyMs).toBe("number");
        expect(singlePing.uptimeSeconds).toBe(120);

        // ping_device all online targets (skips offline dev-off)
        const allPing = await callTool("ping_device", {});
        expect(allPing.count).toBe(1);
        expect(allPing.results[0].deviceId).toBe("dev-a");
        expect(allPing.results[0].ok).toBe(true);
      } finally {
        await handler.close();
      }
      await logger.flush();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("peer sync token clock-skew tolerance", () => {
  it("accepts +/- 60s clock skew between peers while rejecting replay", () => {
    expect(PEER_SYNC_TOKEN_TTL_SECONDS).toBe(120);
    expect(PEER_SYNC_MAX_FUTURE_SECONDS).toBe(300);

    const clusterId = "nomsod-main-v1";
    const clusterKey = "test-cluster-key-skew";
    const baseUrl = "http://100.97.208.25:34104";
    const target = "/internal/profile/manifest";
    const baseNow = 1_796_540_000_000;

    // Sender clock 60s behind receiver (reproduces Windows w32time drift -> mac)
    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(baseNow - 60_000);
      const auth = createPeerRequestAuth(clusterId, clusterKey, "GET", baseUrl, target);

      nowSpy.mockReturnValue(baseNow);
      const fakeReq = {
        method: "GET",
        headers: auth.headers,
        socket: { localAddress: "100.97.208.25", localPort: 34104 }
      } as any;

      const first = verifyPeerAuthRequest(fakeReq, target, clusterId, clusterKey);
      expect(first.ok).toBe(true);

      // Replaying the same nonce is rejected
      const replay = verifyPeerAuthRequest(fakeReq, target, clusterId, clusterKey);
      expect(replay.ok).toBe(false);

      // Sender clock 60s ahead of receiver (mac -> Windows)
      nowSpy.mockReturnValue(baseNow + 60_000);
      const aheadAuth = createPeerRequestAuth(clusterId, clusterKey, "GET", baseUrl, target);
      nowSpy.mockReturnValue(baseNow);
      const aheadReq = {
        method: "GET",
        headers: aheadAuth.headers,
        socket: { localAddress: "100.97.208.25", localPort: 34104 }
      } as any;
      expect(verifyPeerAuthRequest(aheadReq, target, clusterId, clusterKey).ok).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

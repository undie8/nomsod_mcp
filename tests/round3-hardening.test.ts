import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { ClusterSecretsStore } from "../src/supervisor/cluster-secrets-store.js";
import { readTextRangeStreaming, writeUtf8TextFile } from "../src/shared/text-codec.js";
import { searchFiles } from "../src/agent/search-helper.js";
import { executeAction } from "../src/agent/actions.js";
import { extractAnnotatableBoxes } from "../src/agent/visual-helper.js";
import { createToolAuditLogger, readRecentAuditEntries } from "../src/gateway/audit-log.js";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";

describe("Round 3 hardening regressions (Slices 1-6)", () => {
  it("Slice 1: OAuthStore keeps clientSecret out of nmc2 cluster client IDs and supports peekRefreshTokenClientId", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r3-oauth-"));
    try {
      const store = new OAuthStore(
        path.join(dir, "oauth.json"),
        "secret-cluster-key-r3",
        dir
      );
      await store.load();

      const pubClient = await store.registerClient({
        clientName: "Public Client",
        redirectUris: ["https://example.com/cb"]
      });
      expect(pubClient.clientId.startsWith("nmc2.")).toBe(true);

      const confClient = await store.registerClient({
        clientName: "Confidential Client",
        redirectUris: ["https://example.com/cb"],
        clientSecret: "super-secret-value-123"
      });
      expect(confClient.clientId.startsWith("nmc2.")).toBe(false);
      expect(confClient.clientId).not.toContain("super-secret");

      const issued = await store.issueTokens(
        confClient.clientId,
        "mcp:tools",
        "https://mcp.example.com/mcp"
      );
      expect(await store.peekRefreshTokenClientId(issued.refreshToken)).toBe(confClient.clientId);
      // Peeking must not consume the refresh token
      const rotated = await store.rotateRefreshToken(issued.refreshToken, confClient.clientId);
      expect(rotated?.accessToken).toBeTruthy();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Slice 1: ClusterSecretsStore loads allowlisted secrets (including shared NOMSOD_*) and triggers onChange on importFromDotEnv", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r3-secrets-"));
    try {
      const envPath = path.join(dir, ".env");
      await fs.writeFile(
        envPath,
        "OPENAI_API_KEY=sk-test-round3-123\nNOMSOD_GOOGLE_AUTH_CLIENT_ID=gid-test-123\n",
        "utf8"
      );

      const onChange = vi.fn(async () => undefined);
      const store = new ClusterSecretsStore({
        rootDir: dir,
        nodeName: "Undie",
        clusterId: "cluster-r3",
        clusterKey: "secret-cluster-key-r3",
        onChange
      });
      await store.initialize();
      const imported = await store.importFromDotEnv(undefined, envPath);
      expect(imported.importedKeys).toContain("OPENAI_API_KEY");
      expect(imported.importedKeys).toContain("NOMSOD_GOOGLE_AUTH_CLIENT_ID");
      expect(onChange).toHaveBeenCalledTimes(1);

      // Re-initialize from disk: both non-NOMSOD_ and allowlisted NOMSOD_* keys must reload cleanly
      const store2 = new ClusterSecretsStore({
        rootDir: dir,
        nodeName: "Undie",
        clusterId: "cluster-r3",
        clusterKey: "secret-cluster-key-r3"
      });
      await store2.initialize();
      const listed = (await store2.list()).map(item => item.key);
      expect(listed).toContain("OPENAI_API_KEY");
      expect(listed).toContain("NOMSOD_GOOGLE_AUTH_CLIENT_ID");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Slice 3: readTextRangeStreaming handles past-EOF, UTF-8 BOM, and maxFileBytes overflow", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r3-range-"));
    try {
      const filePath = path.join(dir, "bom.txt");
      await fs.writeFile(
        filePath,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\nbeta\ngamma", "utf8")])
      );

      const range = await readTextRangeStreaming(filePath, { startLine: 1, maxLines: 2 });
      expect(range.hadBom).toBe(true);
      expect(range.totalLines).toBe(3);
      expect(range.lines.map(l => l.text)).toEqual(["alpha", "beta"]);
      expect(range.complete).toBe(false);

      const pastEof = await readTextRangeStreaming(filePath, { startLine: 99, maxLines: 10 });
      expect(pastEof.totalLines).toBe(3);
      expect(pastEof.startLine).toBe(3);
      expect(pastEof.lines).toEqual([{ line: 3, text: "gamma" }]);
      expect(pastEof.linesReturned).toBe(1);

      await expect(
        readTextRangeStreaming(filePath, { startLine: 1, maxLines: 10, maxFileBytes: 5 })
      ).rejects.toThrow(/exceeds/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Slice 3: searchFiles matches extensionless filenames (Dockerfile) and prefix globs (README*)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r3-search-"));
    try {
      await fs.writeFile(path.join(dir, "Dockerfile"), "FROM node:22-alpine\n# needle-r3\n", "utf8");
      await fs.writeFile(path.join(dir, "README.md"), "# needle-r3 readme\n", "utf8");
      await fs.writeFile(path.join(dir, "other.txt"), "needle-r3 other\n", "utf8");

      const dockerRes = await searchFiles({ path: dir, query: "needle-r3", pattern: "Dockerfile" });
      expect(dockerRes.matches.map(m => m.file)).toEqual(["Dockerfile"]);

      const readmeRes = await searchFiles({ path: dir, query: "needle-r3", pattern: "README*" });
      expect(readmeRes.matches.map(m => m.file)).toEqual(["README.md"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Slice 3: fs.patch normalizes multi-line LF newText to CRLF when target file uses CRLF", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r3-patch-"));
    try {
      const filePath = path.join(dir, "crlf.txt");
      const written = await writeUtf8TextFile(filePath, "line1\r\noldA\r\nline3\r\n");
      await executeAction("fs.patch", {
        path: filePath,
        expectedSha256: written.sha256,
        replacements: [{ oldText: "oldA", newText: "newA\nnewB" }]
      });
      const raw = await fs.readFile(filePath, "utf8");
      expect(raw).toBe("line1\r\nnewA\r\nnewB\r\nline3\r\n");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Slice 5: extractAnnotatableBoxes clamps negative-origin width/height accurately", () => {
    const boxes = extractAnnotatableBoxes(
      {
        window: { bounds: { x: 100, y: 100, width: 200, height: 200 } },
        elements: [
          {
            element_token: "e1",
            role: "button",
            label: "Partially Offscreen",
            bounds: { x: 80, y: 90, width: 50, height: 40 }
          }
        ]
      },
      200,
      200
    );
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toMatchObject({
      x: 0,
      y: 0,
      width: 30,
      height: 30
    });
  });

  it("Slice 5 & 6: desktop_click validates foreground x/y and audit log records work sessionId + payloadBytes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-r3-mcp-"));
    try {
      const auditPath = path.join(dir, "tool-audit.jsonl");
      const auditLogger = createToolAuditLogger({ filePath: auditPath });
      const handler = createNomsodMcpHandler(
        {
          listDevices: async () => [{ deviceId: "dev-1", displayName: "Undie", online: true }],
          request: async () => ({ ok: true }),
          getSession: async (sessionId: string) => ({ sessionId, title: "Round 3", status: "active" })
        } as any,
        { auditLogger }
      );

      const callTool = async (name: string, args: Record<string, unknown>, id: number) => {
        const res = await handler.fetch(new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args }
          })
        }));
        const raw = await res.text();
        const dataLine = raw.split(/\r?\n/).find(l => l.startsWith("data: "));
        return JSON.parse(dataLine!.slice(6));
      };

      try {
        // Foreground click missing y should fail validation
        const badFg = await callTool("desktop_click", { deviceId: "dev-1", x: 10 }, 1);
        expect(badFg.result?.isError || badFg.error).toBeTruthy();

        // Nomsod work session tool should record top-level sessionId and payloadBytes while keeping args.sessionId redacted
        const sessRes = await callTool("get_session", { sessionId: "20261209-round3-test" }, 2);
        expect(sessRes.result?.isError).not.toBe(true);
      } finally {
        await handler.close();
      }
      await auditLogger.flush();

      const entries = await readRecentAuditEntries(auditPath, { limit: 10 });
      const sessEntry = entries.find(e => e.tool === "get_session");
      expect(sessEntry).toBeDefined();
      expect(sessEntry?.sessionId).toBe("20261209-round3-test");
      expect(sessEntry?.payloadBytes).toBeGreaterThan(0);
      expect((sessEntry?.args as any)?.sessionId).toBe("[REDACTED]");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

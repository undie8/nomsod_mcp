import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { executeDesktopAction } from "../src/agent/actions-desktop.js";
import { createToolAuditLogger } from "../src/gateway/audit-log.js";
import { extractSoftToolErrorSummary } from "../src/gateway/mcp.js";
import { isIpv6Loopback, isIpv6Unspecified } from "../src/shared/ssrf-ip.js";
import { handleControlStoreRoutes } from "../src/supervisor/control-store-routes.js";
import { assertSafeHttpUpstreamUrl, getBlockedLoopbackPorts } from "../src/supervisor/upstream-mcp-http.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("Phase 31 — Final Polish Verification (v0.4.141)", () => {
  describe("Pillar 1: Strict input validation in control-store-routes & actions-desktop", () => {
    it("returns HTTP 400 on /relays/save when provider is invalid instead of casting", async () => {
      let statusCode = 0;
      let bodyText = "";
      const fakeReq = Object.assign(
        Readable.from([Buffer.from(JSON.stringify({ id: "r1", provider: "slack" }), "utf8")]),
        { method: "POST", url: "/relays/save" }
      ) as unknown as IncomingMessage;
      const fakeRes = {
        writeHead: (code: number) => {
          statusCode = code;
        },
        end: (chunk?: string) => {
          bodyText = String(chunk || "");
        }
      } as unknown as ServerResponse;

      const saveSpy = vi.fn();
      const handled = await handleControlStoreRoutes(
        fakeReq,
        fakeRes,
        new URL("http://127.0.0.1/relays/save"),
        {
          profileStore: {} as never,
          sessionStore: {} as never,
          memoryStore: {} as never,
          sshMeshStore: {} as never,
          clusterSecretsStore: {} as never,
          relayStore: { save: saveSpy } as never
        }
      );

      expect(handled).toBe(true);
      expect(statusCode).toBe(400);
      expect(JSON.parse(bodyText).error).toContain("telegram");
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it("filters out invalid desktop key modifiers in desktop.key_press", async () => {
      const desktopKeyPress = vi.fn(async (args: { key: string; modifiers?: string[] }) => ({
        ok: true,
        key: args.key,
        modifiers: args.modifiers
      }));
      await executeDesktopAction(
        "desktop.key_press",
        { key: "c", modifiers: ["ctrl", "invalid-mod", "shift", 42, "cmd"], engine: "legacy" },
        {
          desktopKeyPress: desktopKeyPress as never,
          cua: {} as never,
          captureScreenshot: vi.fn() as never,
          desktopClick: vi.fn() as never,
          desktopMouseMove: vi.fn() as never,
          desktopGetCursorPosition: vi.fn() as never,
          desktopType: vi.fn() as never,
          desktopListWindows: vi.fn() as never,
          desktopFocusWindow: vi.fn() as never,
          mapImageToDesktopCoords: vi.fn() as never,
          getImageDimensionsFromBase64: vi.fn() as never,
          extractAnnotatableBoxes: vi.fn() as never,
          annotateImageWithBoxes: vi.fn() as never
        }
      );

      expect(desktopKeyPress).toHaveBeenCalledWith({
        key: "c",
        modifiers: ["ctrl", "shift", "cmd"]
      });
    });
  });

  describe("Pillar 2: Non-canonical IPv6 loopback/unspecified SSRF & awaited logout", () => {
    it("recognizes canonical and expanded IPv6 loopback and unspecified literals", () => {
      expect(isIpv6Loopback("::1")).toBe(true);
      expect(isIpv6Loopback("[0:0:0:0:0:0:0:1]")).toBe(true);
      expect(isIpv6Loopback("0000:0000:0000:0000:0000:0000:0000:0001")).toBe(true);
      expect(isIpv6Loopback("::")).toBe(false);
      expect(isIpv6Loopback("2606:4700:4700::1111")).toBe(false);

      expect(isIpv6Unspecified("::")).toBe(true);
      expect(isIpv6Unspecified("[0:0:0:0:0:0:0:0]")).toBe(true);
      expect(isIpv6Unspecified("0000::0000")).toBe(true);
      expect(isIpv6Unspecified("::1")).toBe(false);
    });

    it("blocks expanded IPv6 loopback on internal Nomsod ports while preserving non-internal ports", () => {
      const blockedPort = [...getBlockedLoopbackPorts()][0] ?? 8787;
      expect(() =>
        assertSafeHttpUpstreamUrl(`http://[0:0:0:0:0:0:0:1]:${blockedPort}/mcp`)
      ).toThrow(/internal Nomsod loopback port/i);
      expect(() =>
        assertSafeHttpUpstreamUrl(`http://[0000:0000:0000:0000:0000:0000:0000:0000]:9999/mcp`)
      ).toThrow(/blocked internal\/metadata host/i);
      // Non-internal loopback & LAN RFC1918 ports stay allowed per standing guardrail
      expect(() => assertSafeHttpUpstreamUrl("http://[0:0:0:0:0:0:0:1]:19999/mcp")).not.toThrow();
      expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.50:19999/mcp")).not.toThrow();
    });

    it("awaits revokeDashboardSession before sending 302 on /dashboard/logout", () => {
      const dashboardSrc = fs.readFileSync(path.join(REPO_ROOT, "src/supervisor/dashboard.ts"), "utf8");
      expect(dashboardSrc).toContain("await this.deps.oauth.revokeDashboardSession(req);");
    });
  });

  describe("Pillar 3: Soft isError extraction & reqId activity filter exposure", () => {
    it("extractSoftToolErrorSummary extracts bounded text from isError results and ignores ok results", () => {
      expect(extractSoftToolErrorSummary({ isError: false, content: [{ type: "text", text: "ok" }] })).toBeUndefined();
      expect(extractSoftToolErrorSummary({ isError: true, content: [] })).toBeUndefined();
      expect(
        extractSoftToolErrorSummary({
          isError: true,
          content: [
            { type: "image", data: "abc" },
            { type: "text", text: "   Command failed with exit code 127   " }
          ]
        })
      ).toBe("Command failed with exit code 127");
      const longMsg = "E".repeat(450);
      const summary = extractSoftToolErrorSummary({
        isError: true,
        content: [{ type: "text", text: longMsg }]
      });
      expect(summary?.length).toBe(300);
    });

    it("exposes reqId filtering in get_recent_activity tool and /dashboard/api/activity", async () => {
      const deviceInfoSrc = fs.readFileSync(path.join(REPO_ROOT, "src/gateway/tools/device-info.ts"), "utf8");
      expect(deviceInfoSrc).toContain("reqId: z.string().min(1).max(128).optional()");
      const dashboardSrc = fs.readFileSync(path.join(REPO_ROOT, "src/supervisor/dashboard.ts"), "utf8");
      expect(dashboardSrc).toContain('url.searchParams.get("reqId")');

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomsod-p31-reqid-"));
      try {
        const auditPath = path.join(tmpDir, "tool-audit.jsonl");
        const logger = createToolAuditLogger({ filePath: auditPath });
        logger.record({ reqId: "req-p31-1", tool: "list_computers", ok: true, durationMs: 5 });
        logger.record({ reqId: "req-p31-2", tool: "execute_command", ok: false, durationMs: 9, error: "boom" });
        await logger.flush();

        const rawLines = fs.readFileSync(auditPath, "utf8").trim().split(/\r?\n/);
        expect(rawLines).toHaveLength(2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

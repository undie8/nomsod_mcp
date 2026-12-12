import { describe, expect, it } from "vitest";
import { extractSafeActionDetail as extractAgentActionDetail, safeEqualControlKey } from "../src/agent/agent-guardian-helpers.js";
import {
  clampTimeout,
  compactArgs,
  getCuaInstallHint,
  isCuaEnabled,
  normalizeMcpToolResult,
  summarizeActionDescription,
  tryParseJson
} from "../src/agent/cua-utils.js";
import {
  extractSafeActionDetail as extractSupportActionDetail,
  isAllowedSupportMethod
} from "../src/agent/support-helpers.js";
import { compareSemver, deriveUpdateOrigin, psSingleQuote } from "../src/agent/support-updater.js";

describe("Phase 25 extracted agent & supervisor modules", () => {
  it("redacts text params and compares control keys safely in agent-guardian-helpers", () => {
    expect(extractAgentActionDetail({ text: "secret-password" })).toBe("[redacted]");
    expect(extractAgentActionDetail({ path: "/tmp/file.txt" })).toBe("/tmp/file.txt");
    expect(safeEqualControlKey("abc123", "abc123")).toBe(true);
    expect(safeEqualControlKey("abc123", "abc124")).toBe(false);
    expect(safeEqualControlKey("", "abc")).toBe(false);
  });

  it("handles CUA utility helpers cleanly", () => {
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "0" })).toBe(false);
    expect(isCuaEnabled({ NOMSOD_CUA_ENABLED: "true" })).toBe(true);
    expect(getCuaInstallHint("win32")).toContain("install.ps1");
    expect(getCuaInstallHint("darwin")).toContain("install.sh");
    expect(compactArgs({ a: 1, b: undefined, c: "x" })).toEqual({ a: 1, c: "x" });
    expect(clampTimeout(100, 30_000)).toBe(1_000);
    expect(clampTimeout(999_999, 30_000)).toBe(240_000);
    expect(summarizeActionDescription("Click an element. More details here.")).toBe("Click an element.");
    expect(tryParseJson("{\"ok\":true}")).toEqual({ ok: true });
    expect(tryParseJson("plain text")).toBeUndefined();
    const res = normalizeMcpToolResult("list_windows", {
      isError: false,
      content: [{ type: "text", text: "{\"windows\":[]}" }]
    }, 42);
    expect(res.ok).toBe(true);
    expect(res.parsedText).toEqual({ windows: [] });
  });

  it("enforces support-helpers allowlist and redaction", () => {
    expect(isAllowedSupportMethod("fs.read")).toBe(true);
    expect(isAllowedSupportMethod("desktop.click")).toBe(true);
    expect(isAllowedSupportMethod("ssh.probe")).toBe(false);
    expect(extractSupportActionDetail({ text: "secret" })).toBe("[redacted]");
  });

  it("handles support-updater semver and origin helpers", () => {
    expect(compareSemver("0.4.133", "0.4.132")).toBeGreaterThan(0);
    expect(compareSemver("0.4.132", "0.4.132")).toBe(0);
    expect(compareSemver("0.4.131", "0.4.132")).toBeLessThan(0);
    expect(deriveUpdateOrigin("wss://mcp.gbase.me/agent")).toBe("https://mcp.gbase.me");
    expect(deriveUpdateOrigin("ws://127.0.0.1:3219/agent")).toBe("http://127.0.0.1:3219");
    expect(psSingleQuote("it's")).toBe("it''s");
  });
});

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { DeviceRegistry } from "../src/gateway/registry.js";
import { redactAuditValue } from "../src/gateway/audit-log.js";
import { resolveUpstreamFileBase64Fields } from "../src/supervisor/upstream-mcp-store.js";
import { searchFiles } from "../src/agent/search-helper.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Round 9 hardening", () => {
  it("OAuthStore ignores prototype keys and caps redirectUris in adoptLegacyClient", async () => {
    const dir = await makeTempDir("nomsod-r9-oauth-");
    const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster-key-test-1234567890", dir);
    await store.load();

    expect(await store.getClient("toString")).toBeUndefined();
    expect(await store.getClient("constructor")).toBeUndefined();
    expect(await store.getClient("__proto__")).toBeUndefined();

    // Adopt a legacy client and add 20 distinct redirectUris; list must remain capped at 16
    for (let i = 0; i < 20; i += 1) {
      await store.adoptLegacyClient("legacy-client-1", `https://example.com/cb/${i}`, "Legacy");
    }
    const client = await store.getClient("legacy-client-1");
    expect(client).toBeDefined();
    expect(client!.redirectUris.length).toBeLessThanOrEqual(16);
  });

  it("DeviceRegistry uses null-prototype map and timingSafeEqual verify", async () => {
    const dir = await makeTempDir("nomsod-r9-registry-");
    const regFile = path.join(dir, "devices.json");
    const registry = new DeviceRegistry(regFile, "cluster-key-test-1234567890");
    await registry.load();

    expect(await registry.verify("toString", "anything")).toBe(false);
    expect(await registry.verify("constructor", "anything")).toBe(false);
    expect(await registry.verify("__proto__", "anything")).toBe(false);

    const token = await registry.pair({
      deviceId: "dev-1",
      displayName: "TestNode",
      hostname: "test-host",
      platform: "win32",
      arch: "x64",
      version: "0.4.77",
      capabilities: []
    });
    expect(await registry.verify("dev-1", token)).toBe(true);
    expect(await registry.verify("dev-1", token + "x")).toBe(false);
    expect(await registry.verify("dev-1", "wrong-token")).toBe(false);

    // Also test legacy (non-cluster) token verification path (timingSafeEqual)
    const legacyRegistry = new DeviceRegistry(path.join(dir, "legacy-devices.json"), "");
    await legacyRegistry.load();
    const legacyToken = await legacyRegistry.pair({
      deviceId: "dev-legacy",
      displayName: "LegacyNode",
      hostname: "legacy-host",
      platform: "win32",
      arch: "x64",
      version: "0.4.77",
      capabilities: []
    });
    expect(legacyToken.startsWith("ndt_")).toBe(true);
    expect(await legacyRegistry.verify("dev-legacy", legacyToken)).toBe(true);
    const badLastChar = legacyToken.endsWith("0") ? "1" : "0";
    expect(await legacyRegistry.verify("dev-legacy", legacyToken.slice(0, -1) + badLastChar)).toBe(false);
    expect(await legacyRegistry.verify("dev-legacy", "short")).toBe(false);
  });

  it("resolveUpstreamFileBase64Fields enforces max entry count and cumulative byte cap", async () => {
    const dir = await makeTempDir("nomsod-r9-upstream-");
    const fileA = path.join(dir, "a.bin");
    const fileB = path.join(dir, "b.bin");
    await fs.writeFile(fileA, Buffer.alloc(600, 0x41));
    await fs.writeFile(fileB, Buffer.alloc(600, 0x42));

    // >10 fields rejected immediately
    const tooMany = Array.from({ length: 11 }, (_, i) => ({
      field: `f${i}`,
      path: fileA
    }));
    await expect(
      resolveUpstreamFileBase64Fields({
        baseArgs: {},
        fields: tooMany,
        maxBytes: 100_000
      })
    ).rejects.toThrow(/maximum entry count/i);

    // Cumulative bytes exceeding maxBytes rejected even when each file is <= maxBytes
    await expect(
      resolveUpstreamFileBase64Fields({
        baseArgs: {},
        fields: [
          { field: "first", path: fileA },
          { field: "second", path: fileB }
        ],
        maxBytes: 1000
      })
    ).rejects.toThrow(/cumulative/i);
  });

  it("audit-log redacts PEM keys, expanded sensitive keys, interactive inputs, base64, and caps object keys", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestsecret\n-----END RSA PRIVATE KEY-----";
    expect(redactAuditValue(pem)).toBe("[REDACTED_PRIVATE_KEY]");

    const sensitiveObj = redactAuditValue({
      otp: "123456",
      user_pin: "9999",
      passphrase: "my secret phrase",
      access_key: "AKIA123456",
      contentBase64: "QUJDREVGR0hJSktMTU5PUA==",
      snapshotPath: "/tmp/snap.png",
      mapping: "a->b",
      ping: 12,
      typing: true,
      safe: "hello"
    }) as Record<string, unknown>;
    expect(sensitiveObj.otp).toBe("[REDACTED]");
    expect(sensitiveObj.user_pin).toBe("[REDACTED]");
    expect(sensitiveObj.passphrase).toBe("[REDACTED]");
    expect(sensitiveObj.access_key).toBe("[REDACTED]");
    expect(sensitiveObj.contentBase64).toBe("[BASE64 24 chars]");
    expect(sensitiveObj.snapshotPath).toBe("/tmp/snap.png");
    expect(sensitiveObj.mapping).toBe("a->b");
    expect(sensitiveObj.ping).toBe(12);
    expect(sensitiveObj.typing).toBe(true);
    expect(sensitiveObj.safe).toBe("hello");

    const typed = redactAuditValue(
      { selector: "#pw", text: "SuperSecretPassword!", deviceId: "d1" },
      0,
      "browser_type"
    ) as Record<string, unknown>;
    expect(typed.selector).toBe("#pw");
    expect(typed.text).toBe("[REDACTED_INPUT]");

    const bigObj: Record<string, number> = {};
    for (let i = 0; i < 65; i += 1) bigObj[`k${i}`] = i;
    const redactedBig = redactAuditValue(bigObj) as Record<string, unknown>;
    expect(redactedBig.__truncatedKeys).toBe(15);
  });

  it("searchFiles literal search escapes * and ? cleanly", async () => {
    const dir = await makeTempDir("nomsod-r9-search-");
    await fs.writeFile(
      path.join(dir, "sample.ts"),
      [
        "const glob = '*.ts';",
        "function check(foo?: string) { return foo; }",
        "const other = 'abc.ts';"
      ].join("\n"),
      "utf8"
    );

    const starRes = await searchFiles({
      path: dir,
      query: "*.ts",
      isRegex: false
    });
    expect(starRes.matches.length).toBe(1);
    expect(starRes.matches[0]!.line).toBe(1);

    const qRes = await searchFiles({
      path: dir,
      query: "foo?: string",
      isRegex: false
    });
    expect(qRes.matches.length).toBe(1);
    expect(qRes.matches[0]!.line).toBe(2);
  });
});

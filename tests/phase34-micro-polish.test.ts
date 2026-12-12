import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { summarizeDirectoryTree } from "../src/agent/native-helper.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import { assertSafeHttpUpstreamUrl } from "../src/supervisor/upstream-mcp-http.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("phase34 micro-polish", () => {
  it("blocks IPv6 link-local, unique-local, and multicast in upstream-mcp-http while keeping LAN RFC1918 allowed on non-internal ports", () => {
    expect(() => assertSafeHttpUpstreamUrl("http://[fe80::1]:8080/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://[fc00::1]:8080/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://[fd12:3456::1]:8080/mcp")).toThrow(/blocked/i);
    expect(() => assertSafeHttpUpstreamUrl("http://[ff02::1]:8080/mcp")).toThrow(/blocked/i);
    // Short-hextet 0fe8::1 is not link-local (fe80::/10)
    expect(() => assertSafeHttpUpstreamUrl("http://[fe8::1]:8080/mcp")).not.toThrow();
    // Standing guardrail: LAN RFC1918 on non-internal port stays allowed
    expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.50:8080/mcp")).not.toThrow();
    // Internal Nomsod port on RFC1918 remains blocked
    expect(() => assertSafeHttpUpstreamUrl("http://192.168.1.50:3219/mcp")).toThrow(/internal Nomsod port/i);
  });

  it("clamps far-future OAuth revocation expirations to MAX_REVOKED_TTL_MS", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-oauth-ttl-"));
    tempDirs.push(dir);
    const store = new OAuthStore(path.join(dir, "oauth.json"), "cluster-key-1234567890", dir);
    await store.load();

    const now = 1_800_000_000_000;
    const tenYears = now + 10 * 365 * 24 * 60 * 60 * 1000;
    const oneYear = 365 * 24 * 60 * 60 * 1000;
    const applied = await store.mergeRevokedTokens({ ["b".repeat(64)]: tenYears }, now);
    expect(applied).toBe(1);

    const exported = store.exportRevokedTokens(now);
    expect(exported["b".repeat(64)]).toBe(now + oneYear);
  });

  it("produces order-independent equal-size topLargest ranking in both TS and native engines", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-tree-tie-"));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, "a_dir"), { recursive: true });
    await fs.mkdir(path.join(dir, "z_dir"), { recursive: true });
    // Put equal-size files in subdirectories so directory traversal visits them in distinct steps
    await fs.writeFile(path.join(dir, "z_dir", "file.txt"), "12345678", "utf8");
    await fs.writeFile(path.join(dir, "a_dir", "file.txt"), "12345678", "utf8");
    await fs.writeFile(path.join(dir, "m_file.txt"), "12345678", "utf8");

    const prevBin = process.env.NOMSOD_NATIVE_BIN;
    try {
      process.env.NOMSOD_NATIVE_BIN = "0";
      const tsRes = await summarizeDirectoryTree({ path: dir, topLargest: 1 });
      expect(tsRes.engine).toBe("ts");
      expect(tsRes.topLargestFiles).toEqual([{ path: "a_dir/file.txt", bytes: 8 }]);
    } finally {
      if (prevBin === undefined) delete process.env.NOMSOD_NATIVE_BIN;
      else process.env.NOMSOD_NATIVE_BIN = prevBin;
    }

    const nativeOrTs = await summarizeDirectoryTree({ path: dir, topLargest: 1 });
    expect(nativeOrTs.topLargestFiles).toEqual([{ path: "a_dir/file.txt", bytes: 8 }]);
  });
});

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeNativeHelper, resolveNativeHelperBinary } from "../src/agent/native-helper.js";
import { searchFiles } from "../src/agent/search-helper.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = path.join(os.tmpdir(), `nomsod-phase6-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.NOMSOD_NATIVE_BIN;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("Phase 6: Optional Rust native helper (nomsod-native) + transparent TS fallback", () => {
  it("disables native binary resolution when NOMSOD_NATIVE_BIN=off or points to missing file", () => {
    process.env.NOMSOD_NATIVE_BIN = "off";
    expect(resolveNativeHelperBinary()).toBeNull();

    process.env.NOMSOD_NATIVE_BIN = path.join(os.tmpdir(), "nonexistent-nomsod-native-bin");
    expect(resolveNativeHelperBinary()).toBeNull();
  });

  it("falls back cleanly to TypeScript search when native helper is disabled or broken", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "hello.ts"), "export const greeting = 'สวัสดี Nomsod';\n", "utf8");

    process.env.NOMSOD_NATIVE_BIN = "off";
    const tsResult = await searchFiles({ path: dir, query: "สวัสดี" });
    expect(tsResult.totalMatches).toBe(1);
    expect(tsResult.matches[0].file).toBe("hello.ts");
    expect(tsResult.matches[0].line).toBe(1);

    // Broken binary path (not executable) must fall back transparently to TS without throwing.
    const fakeBin = path.join(dir, "broken-bin");
    writeFileSync(fakeBin, "not a binary", "utf8");
    process.env.NOMSOD_NATIVE_BIN = fakeBin;
    const fallbackResult = await searchFiles({ path: dir, query: "Nomsod" });
    expect(fallbackResult.totalMatches).toBe(1);
    expect(fallbackResult.matches[0].file).toBe("hello.ts");
  });

  it("matches TypeScript search semantics when prebuilt nomsod-native binary is present", async () => {
    const binName = process.platform === "win32" ? "nomsod-native.exe" : "nomsod-native";
    const releaseBin = path.resolve("native", "nomsod-native", "target", "release", binName);
    if (!existsSync(releaseBin)) {
      // Optional binary not built in this environment; verify probe returns cleanly.
      const probe = await probeNativeHelper();
      expect(typeof probe.available).toBe("boolean");
      return;
    }

    process.env.NOMSOD_NATIVE_BIN = releaseBin;
    const probe = await probeNativeHelper();
    expect(probe.available).toBe(true);
    expect(probe.capabilities).toContain("search");

    const dir = makeTempDir();
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    mkdirSync(path.join(dir, ".hidden"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules"), { recursive: true });

    writeFileSync(path.join(dir, "a.ts"), "const x = 'สวัสดี Nomsod';\nconst y = 'NOMSOD_TWO';\n", "utf8");
    writeFileSync(path.join(dir, "sub", "b.md"), "Hello nomsod from markdown\n", "utf8");
    writeFileSync(path.join(dir, ".hidden", "secret.ts"), "nomsod hidden\n", "utf8");
    writeFileSync(path.join(dir, "node_modules", "pkg.ts"), "nomsod ignored\n", "utf8");
    writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0x6e, 0x6f, 0x6d, 0x00, 0x73, 0x6f, 0x64]));

    const nativeRes = await searchFiles({ path: dir, query: "nomsod", pattern: "*.ts" });
    process.env.NOMSOD_NATIVE_BIN = "off";
    const tsRes = await searchFiles({ path: dir, query: "nomsod", pattern: "*.ts" });

    expect(nativeRes.totalMatches).toBe(tsRes.totalMatches);
    expect(nativeRes.totalMatches).toBe(2);
    expect(nativeRes.matches).toEqual(tsRes.matches);

    // Case-sensitive + Thai UTF-8 column parity
    process.env.NOMSOD_NATIVE_BIN = releaseBin;
    const thaiNative = await searchFiles({ path: dir, query: "Nomsod", caseSensitive: true });
    process.env.NOMSOD_NATIVE_BIN = "off";
    const thaiTs = await searchFiles({ path: dir, query: "Nomsod", caseSensitive: true });
    expect(thaiNative.matches).toEqual(thaiTs.matches);
    expect(thaiNative.matches[0].column).toBe(thaiTs.matches[0].column);

    // includeHidden parity
    process.env.NOMSOD_NATIVE_BIN = releaseBin;
    const hiddenNative = await searchFiles({ path: dir, query: "hidden", includeHidden: true });
    expect(hiddenNative.totalMatches).toBe(1);
    expect(hiddenNative.matches[0].file).toBe(".hidden/secret.ts");

    // Regex stays on TS engine seamlessly even when native binary is configured
    const regexRes = await searchFiles({ path: dir, query: "NOMSOD_[A-Z]+", isRegex: true, caseSensitive: true });
    expect(regexRes.totalMatches).toBe(1);
    expect(regexRes.matches[0].line).toBe(2);

    // Complex path/glob pattern falls back to TS cleanly without returning false empties
    const complexPatternRes = await searchFiles({ path: dir, query: "markdown", pattern: "*.md" });
    expect(complexPatternRes.totalMatches).toBe(1);
    expect(complexPatternRes.matches[0].file).toBe("sub/b.md");
  });
});

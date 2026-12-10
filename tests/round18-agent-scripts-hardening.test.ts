import { describe, it, expect, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { executeAction } from "../src/agent/actions.js";
import { loadOrCreateBootBridgeKey } from "../src/agent/windows-autologon.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Round 18 Slice C: loadOrCreateBootBridgeKey atomic publish & self-healing", () => {
  it("creates a valid 64-hex key and leaves no temp files behind", async () => {
    const root = await makeTempDir("nomsod-r18-bootkey-");
    const key = await loadOrCreateBootBridgeKey(root);
    expect(key).toMatch(/^[0-9a-f]{64}$/);

    const dataDir = path.join(root, "data");
    const onDisk = (await fs.readFile(path.join(dataDir, "boot-bridge.key"), "utf8")).trim();
    expect(onDisk).toBe(key);

    const entries = await fs.readdir(dataDir);
    expect(entries.filter(name => name.includes(".tmp."))).toEqual([]);
  });

  it("self-heals a 0-byte truncated boot-bridge.key atomically", async () => {
    const root = await makeTempDir("nomsod-r18-bootkey-zero-");
    const dataDir = path.join(root, "data");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, "boot-bridge.key"), "", "utf8");

    const key = await loadOrCreateBootBridgeKey(root);
    expect(key).toMatch(/^[0-9a-f]{64}$/);

    const onDisk = (await fs.readFile(path.join(dataDir, "boot-bridge.key"), "utf8")).trim();
    expect(onDisk).toBe(key);

    const entries = await fs.readdir(dataDir);
    expect(entries.filter(name => name.includes(".tmp."))).toEqual([]);
  });

  it("self-heals a corrupt/invalid boot-bridge.key atomically", async () => {
    const root = await makeTempDir("nomsod-r18-bootkey-corrupt-");
    const dataDir = path.join(root, "data");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, "boot-bridge.key"), "not-a-valid-hex-key\n", "utf8");

    const key = await loadOrCreateBootBridgeKey(root);
    expect(key).toMatch(/^[0-9a-f]{64}$/);

    const onDisk = (await fs.readFile(path.join(dataDir, "boot-bridge.key"), "utf8")).trim();
    expect(onDisk).toBe(key);

    const entries = await fs.readdir(dataDir);
    expect(entries.filter(name => name.includes(".tmp."))).toEqual([]);
  });

  it("converges on a single key under concurrent calls and cleans up all temp files", async () => {
    const root = await makeTempDir("nomsod-r18-bootkey-race-");
    const results = await Promise.all(
      Array.from({ length: 8 }, () => loadOrCreateBootBridgeKey(root))
    );

    const unique = new Set(results);
    expect(unique.size).toBe(1);
    const [winner] = [...unique];
    expect(winner).toMatch(/^[0-9a-f]{64}$/);

    const dataDir = path.join(root, "data");
    const onDisk = (await fs.readFile(path.join(dataDir, "boot-bridge.key"), "utf8")).trim();
    expect(onDisk).toBe(winner);

    const entries = await fs.readdir(dataDir);
    expect(entries.filter(name => name.includes(".tmp."))).toEqual([]);
  });
});

describe("Round 18 Slice C: fs.write_binary sourceUrl TOCTOU defense", () => {
  async function withHookedServer(
    body: Buffer,
    onRequest: () => Promise<void> | void
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const server = http.createServer(async (_req, res) => {
      try {
        await onRequest();
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", String(body.length));
        res.end(body);
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind local test server");
    }
    return {
      url: `http://127.0.0.1:${addr.port}/payload.bin`,
      close: () => new Promise<void>(resolve => server.close(() => resolve()))
    };
  }

  it("rejects concurrent file creation during download when overwrite=false and cleans up temp file", async () => {
    const dir = await makeTempDir("nomsod-r18-bin-nooverwrite-");
    const target = path.join(dir, "output.bin");
    const srv = await withHookedServer(Buffer.from("downloaded-payload"), async () => {
      await fs.writeFile(target, "concurrent-original", "utf8");
    });

    try {
      await expect(
        executeAction("fs.write_binary", {
          path: target,
          sourceUrl: srv.url,
          overwrite: false
        })
      ).rejects.toThrow(/Target file already exists/i);

      const content = await fs.readFile(target, "utf8");
      expect(content).toBe("concurrent-original");

      const entries = await fs.readdir(dir);
      expect(entries.filter(name => name.includes(".nomsod-bin-"))).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it("captures a backup when target is created concurrently during download with overwrite=true", async () => {
    const dir = await makeTempDir("nomsod-r18-bin-overwrite-");
    const target = path.join(dir, "output.bin");
    const srv = await withHookedServer(Buffer.from("downloaded-new-payload"), async () => {
      await fs.writeFile(target, "concurrent-prior-content", "utf8");
    });

    try {
      const result = (await executeAction("fs.write_binary", {
        path: target,
        sourceUrl: srv.url,
        overwrite: true
      })) as { ok: boolean; backupId?: string };

      expect(result.ok).toBe(true);
      expect(typeof result.backupId).toBe("string");
      expect(result.backupId!.length).toBeGreaterThan(0);

      const content = await fs.readFile(target, "utf8");
      expect(content).toBe("downloaded-new-payload");

      const entries = await fs.readdir(dir);
      expect(entries.filter(name => name.includes(".nomsod-bin-"))).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it("rejects concurrent symlink swap during download and cleans up temp file", async () => {
    const dir = await makeTempDir("nomsod-r18-bin-symlink-");
    const target = path.join(dir, "output.bin");
    const victimDir = path.join(dir, "victim-dir");
    const victimFile = path.join(dir, "victim.txt");
    await fs.mkdir(victimDir);
    await fs.writeFile(victimFile, "do-not-clobber", "utf8");

    const srv = await withHookedServer(Buffer.from("downloaded-payload"), async () => {
      try {
        await fs.symlink(victimFile, target, "file");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EPERM" && process.platform === "win32") {
          // On unprivileged Windows, NTFS directory junctions work without SeCreateSymbolicLinkPrivilege
          // and fs.lstat().isSymbolicLink() returns true for them.
          await fs.symlink(victimDir, target, "junction");
        } else {
          throw err;
        }
      }
    });

    try {
      await expect(
        executeAction("fs.write_binary", {
          path: target,
          sourceUrl: srv.url,
          overwrite: true
        })
      ).rejects.toThrow(/Refusing to write to directory or symlink/i);

      expect(await fs.readFile(victimFile, "utf8")).toBe("do-not-clobber");
      const st = await fs.lstat(target);
      expect(st.isSymbolicLink()).toBe(true);

      const entries = await fs.readdir(dir);
      expect(entries.filter(name => name.includes(".nomsod-bin-"))).toEqual([]);
    } finally {
      await srv.close();
    }
  });
});

describe("Round 18 Slice C: scripts/recovery/export.sh hardening", () => {
  const scriptPath = path.resolve("scripts", "recovery", "export.sh");

  it("uses UTF-8 without BOM and LF line endings", async () => {
    const raw = await fs.readFile(scriptPath);
    expect(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    expect(raw.includes(Buffer.from("\r\n"))).toBe(false);
  });

  it("canonicalizes $DEST before cd \"$WORK\" and protects the ZIP with umask 077 + chmod 600", async () => {
    const content = await fs.readFile(scriptPath, "utf8");

    const destCanonIndex = content.indexOf('DEST="$(cd "$DEST_DIR" && pwd)/$(basename "$DEST")"');
    const cdWorkIndex = content.indexOf('cd "$WORK"');
    const umaskIndex = content.indexOf("umask 077");
    const zipIndex = content.indexOf('/usr/bin/zip -qry "$DEST" "Nomsod-Recovery-Kit"');
    const chmodDestIndex = content.indexOf('chmod 600 "$DEST"');

    expect(destCanonIndex).toBeGreaterThan(-1);
    expect(cdWorkIndex).toBeGreaterThan(destCanonIndex);
    expect(umaskIndex).toBeGreaterThan(-1);
    expect(umaskIndex).toBeLessThan(zipIndex);
    expect(chmodDestIndex).toBeGreaterThan(zipIndex);
  });

  it("passes shell syntax check (bash -n) when bash is available", async () => {
    const candidates =
      process.platform === "win32"
        ? ["C:\\Program Files\\Git\\bin\\bash.exe", "bash"]
        : ["bash", "/bin/sh"];

    let checked = false;
    for (const bin of candidates) {
      try {
        await execFileAsync(bin, ["-n", scriptPath], { windowsHide: true, timeout: 10_000 });
        checked = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") continue;
        throw err;
      }
    }
    expect(checked).toBe(true);
  });
});

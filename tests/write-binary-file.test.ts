import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { executeAction } from "../src/agent/actions.js";

describe("fs.write_binary (write_binary_file)", () => {
  it("writes binary data atomically from base64 (including data URI prefix) and verifies SHA-256", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-bin-test-"));
    const target = path.join(tmpDir, "sample.jpg");
    const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");

    try {
      const res = (await executeAction("fs.write_binary", {
        path: target,
        contentBase64: `data:image/jpeg;base64,${payload.toString("base64")}`,
        expectedSha256
      })) as Record<string, unknown>;

      expect(res.ok).toBe(true);
      expect(res.path).toBe(target);
      expect(res.bytesWritten).toBe(payload.length);
      expect(res.totalBytes).toBe(payload.length);
      expect(res.sha256).toBe(expectedSha256);

      const disk = await fs.readFile(target);
      expect(disk.equals(payload)).toBe(true);

      await expect(
        executeAction("fs.write_binary", {
          path: target,
          contentBase64: payload.toString("base64"),
          overwrite: false
        })
      ).rejects.toThrow("already exists");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports chunked append mode and validates final SHA-256", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-bin-chunk-"));
    const target = path.join(tmpDir, "chunked.bin");
    const part1 = Buffer.from("hello-binary-");
    const part2 = Buffer.from("world-12345");
    const combined = Buffer.concat([part1, part2]);
    const expectedSha256 = createHash("sha256").update(combined).digest("hex");

    try {
      const r1 = (await executeAction("fs.write_binary", {
        path: target,
        contentBase64: part1.toString("base64")
      })) as Record<string, unknown>;
      expect(r1.totalBytes).toBe(part1.length);

      const r2 = (await executeAction("fs.write_binary", {
        path: target,
        contentBase64: part2.toString("base64"),
        append: true,
        expectedSha256
      })) as Record<string, unknown>;
      expect(r2.ok).toBe(true);
      expect(r2.appended).toBe(true);
      expect(r2.totalBytes).toBe(combined.length);
      expect(r2.sha256).toBe(expectedSha256);

      const disk = await fs.readFile(target);
      expect(disk.equals(combined)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes to managed temp dir when temp=true and cleans up stale files", async () => {
    const uploadDir = path.join(os.tmpdir(), "nomsod-uploads");
    await fs.mkdir(uploadDir, { recursive: true });
    const staleFile = path.join(uploadDir, "stale-test-expired.bin");
    await fs.writeFile(staleFile, Buffer.from("old"));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(staleFile, twoHoursAgo, twoHoursAgo);

    let createdPath = "";
    try {
      const res = (await executeAction("fs.write_binary", {
        temp: true,
        filename: "cert 2569.jpg",
        ttlMinutes: 60,
        contentBase64: Buffer.from("jpeg-bytes").toString("base64")
      })) as Record<string, unknown>;

      expect(res.ok).toBe(true);
      expect(res.temp).toBe(true);
      createdPath = String(res.path);
      expect(createdPath).toContain("nomsod-uploads");
      expect(createdPath).toMatch(/cert_2569\.jpg$/);

      // Stale file should have been cleaned up
      await expect(fs.stat(staleFile)).rejects.toThrow();
    } finally {
      if (createdPath) await fs.unlink(createdPath).catch(() => undefined);
      await fs.unlink(staleFile).catch(() => undefined);
    }
  });

  it("rejects invalid base64 length, temp+append without path, and rolls back append on SHA-256 mismatch", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-bin-neg-"));
    const target = path.join(tmpDir, "rollback.bin");
    const part1 = Buffer.from("original-bytes-");
    const part2 = Buffer.from("appended-bytes");

    try {
      await expect(
        executeAction("fs.write_binary", {
          path: target,
          contentBase64: "abc"
        })
      ).rejects.toThrow(/base64/i);

      await expect(
        executeAction("fs.write_binary", {
          temp: true,
          append: true,
          contentBase64: part1.toString("base64")
        })
      ).rejects.toThrow(/append/i);

      await executeAction("fs.write_binary", {
        path: target,
        contentBase64: part1.toString("base64")
      });

      await expect(
        executeAction("fs.write_binary", {
          path: target,
          contentBase64: part2.toString("base64"),
          append: true,
          expectedSha256: "0".repeat(64)
        })
      ).rejects.toThrow(/sha-?256/i);

      const diskAfterRollback = await fs.readFile(target);
      expect(diskAfterRollback.equals(part1)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("downloads binary files via streaming sourceUrl with SHA-256 verification and temp+TTL support", async () => {
    const payload = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(128 * 1024, 0xab)
    ]);
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");

    const server = http.createServer((req, res) => {
      if (req.url === "/files/certificate-2569.png") {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(payload.length)
        });
        res.end(payload);
        return;
      }
      if (req.url === "/files/chunked-large.bin") {
        // Chunked response without Content-Length header to test streaming size guard
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.write(Buffer.alloc(2048, 0x11));
        res.end(Buffer.alloc(2048, 0x22));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-bin-url-"));
    const target = path.join(tmpDir, "downloaded.png");
    let tempCreated = "";
    try {
      // 1) Download to explicit path with SHA-256 verification
      const res = (await executeAction("fs.write_binary", {
        path: target,
        sourceUrl: `${baseUrl}/files/certificate-2569.png`,
        expectedSha256
      })) as Record<string, unknown>;

      expect(res.ok).toBe(true);
      expect(res.path).toBe(target);
      expect(res.bytesWritten).toBe(payload.length);
      expect(res.totalBytes).toBe(payload.length);
      expect(res.sha256).toBe(expectedSha256);
      expect(res.contentType).toBe("image/png");
      expect(res.sourceUrl).toBe(`${baseUrl}/files/certificate-2569.png`);
      expect((await fs.readFile(target)).equals(payload)).toBe(true);

      // 2) Download with temp=true auto-derives filename from URL
      const tempRes = (await executeAction("fs.write_binary", {
        temp: true,
        sourceUrl: `${baseUrl}/files/certificate-2569.png`,
        ttlMinutes: 30
      })) as Record<string, unknown>;
      expect(tempRes.ok).toBe(true);
      expect(tempRes.temp).toBe(true);
      tempCreated = String(tempRes.path);
      expect(tempCreated).toContain("nomsod-uploads");
      expect(tempCreated).toMatch(/certificate-2569\.png$/);
      expect((await fs.readFile(tempCreated)).equals(payload)).toBe(true);

      // 3) Error cases: mutually exclusive, missing both, non-http protocol, append+sourceUrl, 404, maxBytes, SHA mismatch
      await expect(
        executeAction("fs.write_binary", {
          path: target,
          contentBase64: "AA==",
          sourceUrl: `${baseUrl}/files/certificate-2569.png`
        })
      ).rejects.toThrow(/not both/i);

      await expect(
        executeAction("fs.write_binary", { path: target })
      ).rejects.toThrow(/Either contentBase64 or sourceUrl/i);

      await expect(
        executeAction("fs.write_binary", {
          path: target,
          sourceUrl: "file:///etc/passwd"
        })
      ).rejects.toThrow(/http:\/\/ or https:\/\//i);

      await expect(
        executeAction("fs.write_binary", {
          path: target,
          sourceUrl: `${baseUrl}/files/certificate-2569.png`,
          append: true
        })
      ).rejects.toThrow(/append=true is not supported/i);

      await expect(
        executeAction("fs.write_binary", {
          path: target,
          sourceUrl: `${baseUrl}/files/certificate-2569.png`,
          overwrite: false
        })
      ).rejects.toThrow(/already exists/i);

      await expect(
        executeAction("fs.write_binary", {
          path: path.join(tmpDir, "missing.png"),
          sourceUrl: `${baseUrl}/files/does-not-exist.png`
        })
      ).rejects.toThrow(/HTTP 404/);

      // Exceeds maxBytes via Content-Length header
      await expect(
        executeAction("fs.write_binary", {
          path: path.join(tmpDir, "too-big-header.png"),
          sourceUrl: `${baseUrl}/files/certificate-2569.png`,
          maxBytes: 1024
        })
      ).rejects.toThrow(/exceeds maximum size/i);

      // Exceeds maxBytes mid-stream (chunked without Content-Length)
      const chunkedTarget = path.join(tmpDir, "too-big-stream.bin");
      await expect(
        executeAction("fs.write_binary", {
          path: chunkedTarget,
          sourceUrl: `${baseUrl}/files/chunked-large.bin`,
          maxBytes: 1024
        })
      ).rejects.toThrow(/exceeds maximum size/i);
      await expect(fs.stat(chunkedTarget)).rejects.toThrow();

      // SHA-256 mismatch does not leave target file behind
      const badShaTarget = path.join(tmpDir, "bad-sha.png");
      await expect(
        executeAction("fs.write_binary", {
          path: badShaTarget,
          sourceUrl: `${baseUrl}/files/certificate-2569.png`,
          expectedSha256: "f".repeat(64)
        })
      ).rejects.toThrow(/SHA-256 mismatch/i);
      await expect(fs.stat(badShaTarget)).rejects.toThrow();
    } finally {
      if (tempCreated) await fs.unlink(tempCreated).catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("writes .meta.json TTL sidecar for temp uploads and cleans up expired files + orphan sidecars", async () => {
    const uploadDir = path.join(os.tmpdir(), "nomsod-uploads");
    await fs.mkdir(uploadDir, { recursive: true });
    const expiredPayload = path.join(uploadDir, `test-expired-${Date.now()}.bin`);
    const expiredMeta = `${expiredPayload}.meta.json`;
    const orphanMeta = path.join(uploadDir, `test-orphan-${Date.now()}.bin.meta.json`);
    let freshCreated: string | undefined;

    try {
      await fs.writeFile(expiredPayload, Buffer.from("old"));
      await fs.writeFile(expiredMeta, JSON.stringify({ expiresAtMs: Date.now() - 10_000 }), "utf8");
      await fs.writeFile(orphanMeta, JSON.stringify({ expiresAtMs: Date.now() + 60_000 }), "utf8");

      const res = (await executeAction("fs.write_binary", {
        temp: true,
        filename: "fresh.bin",
        contentBase64: Buffer.from("hello").toString("base64"),
        ttlMinutes: 15
      })) as { ok: boolean; path: string };
      expect(res.ok).toBe(true);
      freshCreated = res.path;

      const freshMetaRaw = await fs.readFile(`${freshCreated}.meta.json`, "utf8");
      const freshMeta = JSON.parse(freshMetaRaw) as { expiresAtMs: number };
      expect(freshMeta.expiresAtMs).toBeGreaterThan(Date.now());

      await expect(fs.stat(expiredPayload)).rejects.toThrow();
      await expect(fs.stat(expiredMeta)).rejects.toThrow();
      await expect(fs.stat(orphanMeta)).rejects.toThrow();
    } finally {
      if (freshCreated) {
        await fs.unlink(freshCreated).catch(() => undefined);
        await fs.unlink(`${freshCreated}.meta.json`).catch(() => undefined);
      }
      await fs.unlink(expiredPayload).catch(() => undefined);
      await fs.unlink(expiredMeta).catch(() => undefined);
      await fs.unlink(orphanMeta).catch(() => undefined);
    }
  });
});

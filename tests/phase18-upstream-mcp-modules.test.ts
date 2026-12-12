import { describe, expect, it } from "vitest";
import {
  assertSafeHttpUpstreamUrl,
  getBlockedLoopbackPorts
} from "../src/supervisor/upstream-mcp-http.js";
import {
  inferMimeTypeFromFilename,
  isBlockedLocalUpstreamPath,
  resolveUpstreamFileBase64Fields
} from "../src/supervisor/upstream-mcp-file-args.js";

describe("phase18 upstream-mcp-store extracted modules", () => {
  it("validates HTTP upstream URLs against metadata, CGNAT, and Nomsod internal loopback ports", () => {
    expect(() => assertSafeHttpUpstreamUrl("https://api.example.com/mcp")).not.toThrow();
    expect(() => assertSafeHttpUpstreamUrl("http://169.254.169.254/latest/meta-data")).toThrow(/blocked internal\/metadata/);
    expect(() => assertSafeHttpUpstreamUrl("http://100.64.0.1:8080/mcp")).toThrow(/blocked internal\/metadata/);
    expect(() => assertSafeHttpUpstreamUrl("ftp://example.com/mcp")).toThrow(/Unsupported HTTP upstream MCP URL protocol/);

    const blockedPorts = getBlockedLoopbackPorts();
    expect(blockedPorts.size).toBeGreaterThan(0);
    const firstBlocked = Array.from(blockedPorts)[0]!;
    expect(() => assertSafeHttpUpstreamUrl(`http://127.0.0.1:${firstBlocked}/mcp`)).toThrow(/loopback port/);
  });

  it("infers MIME types and blocks sensitive local upstream paths + NTFS ADS syntax", () => {
    expect(inferMimeTypeFromFilename("report.pdf")).toBe("application/pdf");
    expect(inferMimeTypeFromFilename("photo.PNG")).toBe("image/png");
    expect(inferMimeTypeFromFilename("unknown.customext")).toBe("application/octet-stream");

    expect(isBlockedLocalUpstreamPath("D:\\project\\.env")).toBe(true);
    expect(isBlockedLocalUpstreamPath("D:\\project\\notes.txt:secretstream")).toBe(true);
    expect(isBlockedLocalUpstreamPath("D:\\project\\trailing-space ")).toBe(true);
    expect(isBlockedLocalUpstreamPath("D:\\project\\data\\cluster-secrets\\key.json")).toBe(true);
    expect(isBlockedLocalUpstreamPath("D:\\public\\sample.pdf")).toBe(false);
  });

  it("resolves nested fileBase64Fields from remote chunk reader and guards prototype pollution", async () => {
    const resolved = await resolveUpstreamFileBase64Fields({
      defaultDeviceId: "mac",
      baseArgs: { mode: "upload" },
      fields: [
        {
          field: "attachments[0].content",
          path: "/tmp/hello.txt",
          filenameField: "attachments[0].name",
          mimeTypeField: "attachments[0].mime",
          dataUri: true
        }
      ],
      readRemoteChunk: async (_deviceId, _filePath, offset) => {
        if (offset > 0) {
          return { bytesRead: 0, nextOffset: offset, totalBytes: 5, eof: true, dataBase64: "" };
        }
        return {
          bytesRead: 5,
          nextOffset: 5,
          totalBytes: 5,
          eof: true,
          dataBase64: Buffer.from("hello", "utf8").toString("base64")
        };
      }
    });

    expect(resolved).toEqual({
      mode: "upload",
      attachments: [
        {
          content: `data:text/plain;base64,${Buffer.from("hello", "utf8").toString("base64")}`,
          name: "hello.txt",
          mime: "text/plain"
        }
      ]
    });

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "__proto__.polluted", path: "/tmp/hello.txt" }]
      })
    ).rejects.toThrow(/not allowed/);
  });
});

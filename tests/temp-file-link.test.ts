import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";
import { runWithMcpRequestContext } from "../src/gateway/request-context.js";
import { inferMimeType, MAX_TEMP_FILE_LINK_BYTES } from "../src/gateway/tools/temp-file-link.js";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

async function postMcp(
  handler: ReturnType<typeof createNomsodMcpHandler>,
  body: Record<string, unknown>,
  signal?: AbortSignal
) {
  const response = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18"
      },
      body: JSON.stringify(body),
      signal
    })
  );
  expect(response.status).toBe(200);
  const raw = await response.text();
  if (response.headers.get("content-type")?.includes("application/json")) {
    return JSON.parse(raw);
  }
  const line = raw.split(/\r?\n/).find(value => value.startsWith("data: "));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice(6));
}

function makeTempMediaMock() {
  return vi.fn(
    async ({
      base64,
      mimeType,
      ttlSeconds
    }: {
      base64: string;
      mimeType: string;
      ttlSeconds?: number;
      maxViews?: number;
      filename?: string;
    }) => {
      const effectiveTtl = ttlSeconds ?? 600;
      return {
        token: "tok_file_link_1234567890abcd",
        url: "https://mcp.local.test/m/tok_file_link_1234567890abcd",
        mimeType,
        bytes: Buffer.from(base64, "base64").length,
        expiresAt: 1_700_000_000_000 + effectiveTtl * 1000,
        ttlSeconds: effectiveTtl
      };
    }
  );
}

describe("inferMimeType", () => {
  it("maps common document, archive, and media extensions and falls back safely", () => {
    expect(inferMimeType("C:\\docs\\สรุปผล.PDF")).toBe("application/pdf");
    expect(inferMimeType("sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(inferMimeType("bundle.zip")).toBe("application/zip");
    expect(inferMimeType("diagram.svg")).toBe("image/svg+xml");
    expect(inferMimeType("README")).toBe("application/octet-stream");
    expect(inferMimeType("archive.unknownext")).toBe("application/octet-stream");
  });
});

describe("create_file_download_link MCP tool", () => {
  it("assembles multi-chunk fs.read_chunk responses, verifies SHA-256, and forwards UTF-8 filenames", async () => {
    const part1 = Buffer.from("%PDF-1.7\nchunk-one-");
    const part2 = Buffer.from("chunk-two-end\n");
    const full = Buffer.concat([part1, part2]);
    const sha256 = createHash("sha256").update(full).digest("hex");

    const request = vi.fn(async (_deviceId: string, method: string, params?: unknown) => {
      expect(method).toBe("fs.read_chunk");
      const { offset } = params as { offset: number };
      if (offset === 0) {
        return {
          bytesRead: part1.length,
          nextOffset: part1.length,
          totalBytes: full.length,
          eof: false,
          dataBase64: part1.toString("base64"),
          fileSha256: sha256
        };
      }
      return {
        bytesRead: part2.length,
        nextOffset: full.length,
        totalBytes: full.length,
        eof: true,
        dataBase64: part2.toString("base64")
      };
    });

    const createTempMedia = makeTempMediaMock();
    const handler = createNomsodMcpHandler({ listDevices: async () => [], request, createTempMedia });
    cleanup.push(() => handler.close());

    const rpc = await postMcp(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_file_download_link",
        arguments: {
          deviceId: "undie",
          path: "C:\\Users\\gunnc\\OneDrive\\เอกสาร\\สรุปผลการแข่งขัน_ศิลปหัตถกรรม74_2569.pdf",
          ttlSeconds: 300,
          maxDownloads: 5
        }
      }
    });

    expect(rpc.result.isError).toBeUndefined();
    const payload = JSON.parse(rpc.result.content[0].text);
    expect(payload).toEqual({
      ok: true,
      deviceId: "undie",
      path: "C:\\Users\\gunnc\\OneDrive\\เอกสาร\\สรุปผลการแข่งขัน_ศิลปหัตถกรรม74_2569.pdf",
      filename: "สรุปผลการแข่งขัน_ศิลปหัตถกรรม74_2569.pdf",
      mimeType: "application/pdf",
      bytes: full.length,
      sha256,
      url: "https://mcp.local.test/m/tok_file_link_1234567890abcd",
      expiresAt: new Date(1_700_000_300_000).toISOString(),
      ttlSeconds: 300,
      maxDownloads: 5
    });
    expect(createTempMedia).toHaveBeenCalledWith({
      base64: full.toString("base64"),
      mimeType: "application/pdf",
      ttlSeconds: 300,
      maxViews: 5,
      filename: "สรุปผลการแข่งขัน_ศิลปหัตถกรรม74_2569.pdf"
    });
  });

  it("forces maxViews=1 when oneTimeDownload is true and supports filename/mimeType overrides", async () => {
    const data = Buffer.from("a,b\n1,2\n");
    const sha256 = createHash("sha256").update(data).digest("hex");
    const createTempMedia = makeTempMediaMock();
    const handler = createNomsodMcpHandler({
      listDevices: async () => [],
      request: async () => ({
        bytesRead: data.length,
        nextOffset: data.length,
        totalBytes: data.length,
        eof: true,
        dataBase64: data.toString("base64"),
        fileSha256: sha256
      }),
      createTempMedia
    });
    cleanup.push(() => handler.close());

    const rpc = await postMcp(handler, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_file_download_link",
        arguments: {
          deviceId: "undie",
          path: "D:\\raw.dat",
          filename: "export.csv",
          mimeType: "text/csv; charset=utf-8",
          oneTimeDownload: true,
          maxDownloads: 10
        }
      }
    });

    const payload = JSON.parse(rpc.result.content[0].text);
    expect(payload.maxDownloads).toBe(1);
    expect(payload.filename).toBe("export.csv");
    expect(payload.mimeType).toBe("text/csv");
    expect(createTempMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: "export.csv",
        mimeType: "text/csv",
        maxViews: 1
      })
    );
  });

  it("rejects SHA-256 mismatches, oversized files, empty files, invalid mimeType, and propagated store errors", async () => {
    const cases: Array<{
      label: string;
      args: Record<string, unknown>;
      chunk: Record<string, unknown>;
      storeError?: string;
      expected: string;
    }> = [
      {
        label: "sha mismatch",
        args: { deviceId: "undie", path: "D:\\a.pdf" },
        chunk: {
          bytesRead: 4,
          nextOffset: 4,
          totalBytes: 4,
          eof: true,
          dataBase64: Buffer.from("test").toString("base64"),
          fileSha256: "0".repeat(64)
        },
        expected: "SHA-256 mismatch"
      },
      {
        label: "oversized",
        args: { deviceId: "undie", path: "D:\\big.zip" },
        chunk: {
          bytesRead: 4,
          nextOffset: 4,
          totalBytes: MAX_TEMP_FILE_LINK_BYTES + 1,
          eof: false,
          dataBase64: Buffer.from("test").toString("base64")
        },
        expected: "exceeds maximum temporary download link size"
      },
      {
        label: "empty",
        args: { deviceId: "undie", path: "D:\\empty.txt" },
        chunk: {
          bytesRead: 0,
          nextOffset: 0,
          totalBytes: 0,
          eof: true,
          dataBase64: ""
        },
        expected: "empty file"
      },
      {
        label: "invalid mime",
        args: { deviceId: "undie", path: "D:\\a.pdf", mimeType: "not-a-mime" },
        chunk: {
          bytesRead: 4,
          nextOffset: 4,
          totalBytes: 4,
          eof: true,
          dataBase64: Buffer.from("test").toString("base64")
        },
        expected: "Invalid mimeType"
      },
      {
        label: "store error",
        args: { deviceId: "undie", path: "D:\\a.pdf" },
        chunk: {
          bytesRead: 4,
          nextOffset: 4,
          totalBytes: 4,
          eof: true,
          dataBase64: Buffer.from("test").toString("base64")
        },
        storeError: "store capacity reached",
        expected: "store capacity reached"
      }
    ];

    for (const [idx, tc] of cases.entries()) {
      const request = vi.fn(async () => tc.chunk);
      const createTempMedia = tc.storeError
        ? vi.fn(async () => {
            throw new Error(tc.storeError);
          })
        : makeTempMediaMock();
      const handler = createNomsodMcpHandler({ listDevices: async () => [], request, createTempMedia });
      cleanup.push(() => handler.close());

      const rpc = await postMcp(handler, {
        jsonrpc: "2.0",
        id: 10 + idx,
        method: "tools/call",
        params: { name: "create_file_download_link", arguments: tc.args }
      });

      const msg = rpc.error?.message || rpc.result?.content?.[0]?.text || "";
      expect(rpc.result?.isError || Boolean(rpc.error), tc.label).toBe(true);
      expect(msg, tc.label).toContain(tc.expected);
      if (tc.label === "oversized") {
        expect(request).toHaveBeenCalledTimes(1);
        expect(createTempMedia).not.toHaveBeenCalled();
      }
      if (tc.label === "invalid mime") {
        expect(request).not.toHaveBeenCalled();
      }
    }
  });

  it("omits create_file_download_link when hub lacks createTempMedia or excludes the filesystem toolset", async () => {
    const noMediaHandler = createNomsodMcpHandler({
      listDevices: async () => [],
      request: async () => ({})
    });
    cleanup.push(() => noMediaHandler.close());
    const noMediaTools = await postMcp(noMediaHandler, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/list",
      params: {}
    });
    expect(noMediaTools.result.tools.map((t: { name: string }) => t.name)).not.toContain(
      "create_file_download_link"
    );

    const mediaHandler = createNomsodMcpHandler({
      listDevices: async () => [],
      request: async () => ({}),
      createTempMedia: makeTempMediaMock()
    });
    cleanup.push(() => mediaHandler.close());

    const excluded = await runWithMcpRequestContext(
      { reqId: "t-excl", toolsets: new Set(["device-info"]) },
      () => postMcp(mediaHandler, { jsonrpc: "2.0", id: 21, method: "tools/list", params: {} })
    );
    expect(excluded.result.tools.map((t: { name: string }) => t.name)).not.toContain(
      "create_file_download_link"
    );

    const included = await runWithMcpRequestContext(
      { reqId: "t-incl", toolsets: new Set(["filesystem"]) },
      () => postMcp(mediaHandler, { jsonrpc: "2.0", id: 22, method: "tools/list", params: {} })
    );
    expect(included.result.tools.map((t: { name: string }) => t.name)).toContain(
      "create_file_download_link"
    );
  });
});

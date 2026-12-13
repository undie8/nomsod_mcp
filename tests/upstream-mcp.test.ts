import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { UpstreamMcpManager, computeStdioScriptFingerprint } from "../src/agent/upstream-mcp-client.js";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";
import {
  ClusterUpstreamMcpStore,
  callHttpUpstreamMcp,
  inferMimeTypeFromFilename,
  resolveUpstreamFileBase64Fields
} from "../src/supervisor/upstream-mcp-store.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const managers: UpstreamMcpManager[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()!.closeAll();
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Nomsod Upstream MCP Hub", () => {
  it("stores, validates secret guards, toggles, deletes, and syncs upstream MCPs across peers", async () => {
    const dirA = await makeTempDir("nomsod-umcp-a-");
    const dirB = await makeTempDir("nomsod-umcp-b-");
    const clusterId = "test-cluster";
    const clusterKey = "test-cluster-key-123456";

    const storeA = new ClusterUpstreamMcpStore({
      rootDir: dirA,
      nodeName: "Undie",
      clusterId,
      clusterKey
    });
    await storeA.initialize();

    // Secret guard blocks literal tokens / API keys
    await expect(
      storeA.save({
        id: "bad-http",
        transport: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer super-secret-literal-token" }
      })
    ).rejects.toThrow(/literal Bearer token/i);

    await expect(
      storeA.save({
        id: "bad-stdio",
        transport: "stdio",
        command: "node",
        env: { OPENAI_API_KEY: "sk-1234567890abcdef123456" }
      })
    ).rejects.toThrow(/literal secret/i);

    // Valid stdio with env placeholder succeeds
    const saved = await storeA.save({
      id: "chrome-devtools",
      name: "Chrome DevTools MCP",
      description: "Headless Chrome DevTools",
      transport: "stdio",
      command: "chrome-devtools-mcp",
      args: ["--headless", "--no-usage-statistics"],
      env: { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1" },
      tags: ["browser", "debug"]
    });
    expect(saved.ok).toBe(true);
    expect(saved.record.enabled).toBe(true);

    // Toggle disabled -> enabled
    const dis = await storeA.setEnabled("chrome-devtools", false);
    expect(dis.record.enabled).toBe(false);
    const en = await storeA.setEnabled("chrome-devtools", true);
    expect(en.record.enabled).toBe(true);

    // Sync to peer B over authenticated peer HTTP
    const serverA = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (await storeA.servePeerHttp(req, res, url)) return;
      res.writeHead(404);
      res.end();
    });
    servers.push(serverA);
    await new Promise<void>(resolve => serverA.listen(0, "127.0.0.1", resolve));
    const addr = serverA.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");

    const storeB = new ClusterUpstreamMcpStore({
      rootDir: dirB,
      nodeName: "mac",
      clusterId,
      clusterKey,
      resolvePeers: async () => [`http://127.0.0.1:${addr.port}`]
    });
    await storeB.initialize();
    const syncRes = await storeB.syncWithPeers();
    expect(syncRes.peersReached).toBe(1);
    expect(syncRes.applied).toBe(1);
    expect((await storeB.get("chrome-devtools"))?.command).toBe("chrome-devtools-mcp");

    // Delete propagates
    const del = await storeA.delete("chrome-devtools");
    expect(del.deleted).toBe(true);
    await storeB.syncWithPeers();
    expect(await storeB.get("chrome-devtools")).toBeNull();
  });

  it("spawns a lazy stdio MCP server, lists/describes/calls tools, and closes cleanly", async () => {
    const dir = await makeTempDir("nomsod-umcp-stdio-");
    const mockScript = path.join(dir, "mock-mcp.mjs");
    await fs.writeFile(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{ name: "echo_ping", description: "Echoes text", inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] } }]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ECHO:" + (msg.params?.arguments?.msg || "") }] }
    }) + "\\n");
  }
});
`,
      "utf8"
    );

    const manager = new UpstreamMcpManager();
    managers.push(manager);
    const spec = { id: "mock-stdio", command: process.execPath, args: [mockScript] };

    const tools = await manager.listTools(spec);
    expect(tools).toEqual([{ name: "echo_ping", description: "Echoes text" }]);

    const desc = await manager.describeTool(spec, "echo_ping");
    expect(desc?.inputSchema).toMatchObject({ type: "object" });

    const callRes = (await manager.callTool(spec, "echo_ping", { msg: "hello-nomsod" })) as any;
    expect(callRes.content[0].text).toBe("ECHO:hello-nomsod");

    expect(manager.closeSession("mock-stdio")).toBe(true);
  });

  it("calls a Streamable HTTP upstream MCP with ${ENV_VAR} header resolution", async () => {
    let seenAuth = "";
    const server = http.createServer(async (req, res) => {
      seenAuth = String(req.headers.authorization || "");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result: unknown = {};
      if (msg.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: {} };
      else if (msg.method === "tools/list") result = { tools: [{ name: "remote_add", description: "Adds a+b", inputSchema: { type: "object" } }] };
      else if (msg.method === "tools/call") result = { content: [{ type: "text", text: String((msg.params.arguments.a || 0) + (msg.params.arguments.b || 0)) }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");

    process.env.UPSTREAM_TEST_HTTP_MCP_TOKEN = "resolved-secret-xyz";
    try {
      const record = {
        version: 1 as const,
        id: "mock-http",
        name: "Mock HTTP MCP",
        description: "Test remote MCP",
        transport: "http" as const,
        enabled: true,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        headers: { Authorization: "Bearer ${UPSTREAM_TEST_HTTP_MCP_TOKEN}" },
        tags: [],
        originNode: "Undie",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now()
      };

      const tools = (await callHttpUpstreamMcp(record, "list_tools")) as any[];
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe("remote_add");
      expect(seenAuth).toBe("Bearer resolved-secret-xyz");

      const callRes = (await callHttpUpstreamMcp(record, "call_tool", {
        toolName: "remote_add",
        arguments: { a: 7, b: 5 }
      })) as any;
      expect(callRes.content[0].text).toBe("12");
    } finally {
      delete process.env.UPSTREAM_TEST_HTTP_MCP_TOKEN;
    }
  });

  it("falls back to reading .env for newly added ${ENV_VAR} in both HTTP and stdio upstream MCPs without mutating process.env", async () => {
    const dir = await makeTempDir("nomsod-umcp-dotenv-");
    const envFile = path.join(dir, ".env");
    await fs.writeFile(
      envFile,
      [
        "# newly added tokens after startup",
        "UPSTREAM_TEST_DOTENV_HTTP_TOKEN=from-dotenv-http-999",
        "UPSTREAM_TEST_DOTENV_STDIO_TOKEN=\"from-dotenv-stdio-888\""
      ].join("\n") + "\n",
      "utf8"
    );

    const prevEnvFile = process.env.NOMSOD_ENV_FILE;
    process.env.NOMSOD_ENV_FILE = envFile;
    delete process.env.UPSTREAM_TEST_DOTENV_HTTP_TOKEN;
    delete process.env.UPSTREAM_TEST_DOTENV_STDIO_TOKEN;
    delete process.env.UPSTREAM_TEST_TRULY_MISSING_VAR;

    try {
      // 1) HTTP upstream MCP fallback
      let seenAuth = "";
      const server = http.createServer(async (req, res) => {
        seenAuth = String(req.headers.authorization || "");
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const result =
          msg.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: {} }
            : { tools: [{ name: "ping", description: "ok" }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("bind failed");

      const httpRecord = {
        version: 1 as const,
        id: "dotenv-http",
        name: "DotEnv HTTP MCP",
        description: "Tests .env fallback",
        transport: "http" as const,
        enabled: true,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        headers: { Authorization: "Bearer ${UPSTREAM_TEST_DOTENV_HTTP_TOKEN}" },
        tags: [],
        originNode: "Undie",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now()
      };

      const httpTools = (await callHttpUpstreamMcp(httpRecord, "list_tools")) as any[];
      expect(httpTools).toHaveLength(1);
      expect(seenAuth).toBe("Bearer from-dotenv-http-999");
      expect(process.env.UPSTREAM_TEST_DOTENV_HTTP_TOKEN).toBeUndefined();

      // Still throws clearly when var is missing from both process.env and .env
      await expect(
        callHttpUpstreamMcp(
          { ...httpRecord, headers: { Authorization: "Bearer ${UPSTREAM_TEST_TRULY_MISSING_VAR}" } },
          "list_tools"
        )
      ).rejects.toThrow(/UPSTREAM_TEST_TRULY_MISSING_VAR/);

      // 2) stdio upstream MCP fallback
      const mockScript = path.join(dir, "mock-env-mcp.mjs");
      await fs.writeFile(
        mockScript,
        `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: process.env.UPSTREAM_TOKEN || "" }] }
    }) + "\\n");
  }
});
`,
        "utf8"
      );

      const manager = new UpstreamMcpManager();
      managers.push(manager);
      const stdioRes = (await manager.callTool(
        {
          id: "dotenv-stdio",
          command: process.execPath,
          args: [mockScript],
          env: { UPSTREAM_TOKEN: "${UPSTREAM_TEST_DOTENV_STDIO_TOKEN}" }
        },
        "read_env",
        {}
      )) as any;
      expect(stdioRes.content[0].text).toBe("from-dotenv-stdio-888");
      expect(process.env.UPSTREAM_TEST_DOTENV_STDIO_TOKEN).toBeUndefined();

      // 3) UTF-8 BOM on line 1, single-pass \\n escape, process.env precedence, and concurrent stdio spawn dedup
      await fs.writeFile(
        envFile,
        "\uFEFFUPSTREAM_TEST_BOM_KEY=\"literal\\\\nvalue\"\nUPSTREAM_TEST_PRECEDENCE=from-dotenv\n",
        "utf8"
      );
      process.env.UPSTREAM_TEST_PRECEDENCE = "from-process-env";
      try {
        const [r1, r2] = (await Promise.all([
          manager.callTool(
            {
              id: "dotenv-concurrent",
              command: process.execPath,
              args: [mockScript],
              env: { UPSTREAM_TOKEN: "${UPSTREAM_TEST_BOM_KEY}|${UPSTREAM_TEST_PRECEDENCE}" }
            },
            "read_env",
            {}
          ),
          manager.callTool(
            {
              id: "dotenv-concurrent",
              command: process.execPath,
              args: [mockScript],
              env: { UPSTREAM_TOKEN: "${UPSTREAM_TEST_BOM_KEY}|${UPSTREAM_TEST_PRECEDENCE}" }
            },
            "read_env",
            {}
          )
        ])) as any[];
        expect(r1.content[0].text).toBe("literal\\nvalue|from-process-env");
        expect(r2.content[0].text).toBe("literal\\nvalue|from-process-env");
      } finally {
        delete process.env.UPSTREAM_TEST_PRECEDENCE;
      }
    } finally {
      if (prevEnvFile === undefined) delete process.env.NOMSOD_ENV_FILE;
      else process.env.NOMSOD_ENV_FILE = prevEnvFile;
    }
  });

  it("injects base64, filename, and MIME type via fileBase64Fields (local supervisor + remote chunked device) and handles errors", async () => {
    const dir = await makeTempDir("nomsod-umcp-fileb64-");
    const jpgPath = path.join(dir, "cert-2569.jpg");
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    await fs.writeFile(jpgPath, jpgBytes);

    const pdfPath = path.join(dir, "report.pdf");
    const pdfBytes = Buffer.from("%PDF-1.7\nhello-pdf");
    await fs.writeFile(pdfPath, pdfBytes);

    expect(inferMimeTypeFromFilename("photo.JPG")).toBe("image/jpeg");
    expect(inferMimeTypeFromFilename("doc.pdf")).toBe("application/pdf");
    expect(inferMimeTypeFromFilename("mystery.xyz")).toBe("application/octet-stream");

    // 1) Local supervisor file injection + auto filename/mime + preserve existing filename
    const localResolved = await resolveUpstreamFileBase64Fields({
      baseArgs: { title: "เกียรติบัตร", existingName: "custom-override.pdf" },
      fields: [
        {
          field: "fileBase64",
          path: jpgPath,
          filenameField: "filename",
          mimeTypeField: "mimeType"
        },
        {
          field: "pdfDataUri",
          path: pdfPath,
          filenameField: "existingName",
          mimeTypeField: "pdfMime",
          dataUri: true
        }
      ]
    });

    expect(localResolved.title).toBe("เกียรติบัตร");
    expect(localResolved.fileBase64).toBe(jpgBytes.toString("base64"));
    expect(localResolved.filename).toBe("cert-2569.jpg");
    expect(localResolved.mimeType).toBe("image/jpeg");
    expect(localResolved.pdfDataUri).toBe(`data:application/pdf;base64,${pdfBytes.toString("base64")}`);
    // Existing non-empty filenameField must not be overwritten
    expect(localResolved.existingName).toBe("custom-override.pdf");
    expect(localResolved.pdfMime).toBe("application/pdf");

    // 2) Remote device chunked read (Windows path basename + multi-chunk assembly)
    const remotePayload = Buffer.from("CHUNK-ONE-|-CHUNK-TWO-|-CHUNK-THREE");
    const chunkCalls: Array<{ deviceId: string; filePath: string; offset: number }> = [];
    const remoteResolved = await resolveUpstreamFileBase64Fields({
      baseArgs: { studentId: 42 },
      defaultDeviceId: "device_undie",
      fields: [
        {
          field: "imageBase64",
          path: "D:\\Uploads\\cert 2569.png",
          filenameField: "fileName",
          mimeTypeField: "contentType"
        }
      ],
      readRemoteChunk: async (deviceId, filePath, offset) => {
        chunkCalls.push({ deviceId, filePath, offset });
        const slice = remotePayload.subarray(offset, offset + 12);
        const nextOffset = offset + slice.length;
        return {
          bytesRead: slice.length,
          nextOffset,
          totalBytes: remotePayload.length,
          eof: nextOffset >= remotePayload.length,
          dataBase64: slice.toString("base64")
        };
      }
    });

    expect(chunkCalls.length).toBe(3);
    expect(chunkCalls[0]).toEqual({
      deviceId: "device_undie",
      filePath: "D:\\Uploads\\cert 2569.png",
      offset: 0
    });
    expect(remoteResolved.imageBase64).toBe(remotePayload.toString("base64"));
    expect(remoteResolved.fileName).toBe("cert 2569.png");
    expect(remoteResolved.contentType).toBe("image/png");

    // 3) End-to-end with HTTP upstream MCP (simulating kksm-lab certificate_create_preview)
    let receivedUpstreamArgs: Record<string, unknown> | undefined;
    const upstreamServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result: unknown = {};
      if (msg.method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: {} };
      } else if (msg.method === "tools/call") {
        receivedUpstreamArgs = msg.params.arguments;
        result = { content: [{ type: "text", text: "preview-ok" }] };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
    servers.push(upstreamServer);
    await new Promise<void>(resolve => upstreamServer.listen(0, "127.0.0.1", resolve));
    const addr = upstreamServer.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");

    await callHttpUpstreamMcp(
      {
        version: 1,
        id: "kksm-lab",
        name: "KKSM Lab",
        description: "Mock KKSM Lab",
        transport: "http",
        enabled: true,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        tags: [],
        originNode: "Undie",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now()
      },
      "call_tool",
      {
        toolName: "certificate_create_preview",
        arguments: localResolved
      }
    );
    expect(receivedUpstreamArgs?.fileBase64).toBe(jpgBytes.toString("base64"));
    expect(receivedUpstreamArgs?.filename).toBe("cert-2569.jpg");
    expect(receivedUpstreamArgs?.mimeType).toBe("image/jpeg");

    // 4) Error cases
    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "fileBase64", path: path.join(dir, "nonexistent.jpg") }]
      })
    ).rejects.toThrow();

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "fileBase64", path: dir }]
      })
    ).rejects.toThrow(/regular file/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "fileBase64", path: jpgPath }],
        maxBytes: 4
      })
    ).rejects.toThrow(/exceeds maximum base64 injection size/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "__proto__", path: jpgPath }]
      })
    ).rejects.toThrow(/not allowed/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "attachment.__proto__.polluted", path: jpgPath }]
      })
    ).rejects.toThrow(/not allowed/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "files.0.constructor.prototype", path: jpgPath }]
      })
    ).rejects.toThrow(/not allowed/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "files[0].prototype.x", path: jpgPath }]
      })
    ).rejects.toThrow(/not allowed/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "a..b", path: jpgPath }]
      })
    ).rejects.toThrow(/malformed path/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "files[-1].base64", path: jpgPath }]
      })
    ).rejects.toThrow(/non-negative integer/i);

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "0.base64", path: jpgPath }]
      })
    ).rejects.toThrow(/top-level segment cannot be an array index/i);

    // 5) Nested object, dot array index, and bracket array index paths (without mutating baseArgs)
    const nestedBaseArgs: Record<string, unknown> = {
      title: "Nested test",
      files: [{ role: "primary" }]
    };
    const nestedResolved = await resolveUpstreamFileBase64Fields({
      baseArgs: nestedBaseArgs,
      fields: [
        {
          field: "attachment.contentBase64",
          path: jpgPath,
          filenameField: "attachment.filename",
          mimeTypeField: "attachment.mimeType"
        },
        {
          field: "files.0.base64",
          path: jpgPath,
          filenameField: "files.0.name",
          mimeTypeField: "files.0.mimeType"
        },
        {
          field: "files[1].base64",
          path: pdfPath,
          filenameField: "files[1].name",
          mimeTypeField: "files[1].mimeType",
          dataUri: true
        }
      ]
    });

    expect((nestedBaseArgs.files as Array<Record<string, unknown>>)[0]).toEqual({ role: "primary" });
    expect((nestedResolved.attachment as Record<string, unknown>)).toEqual({
      contentBase64: jpgBytes.toString("base64"),
      filename: "cert-2569.jpg",
      mimeType: "image/jpeg"
    });
    expect(nestedResolved.files).toEqual([
      {
        role: "primary",
        base64: jpgBytes.toString("base64"),
        name: "cert-2569.jpg",
        mimeType: "image/jpeg"
      },
      {
        base64: `data:application/pdf;base64,${pdfBytes.toString("base64")}`,
        name: "report.pdf",
        mimeType: "application/pdf"
      }
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    await expect(
      resolveUpstreamFileBase64Fields({
        fields: [{ field: "fileBase64", path: jpgPath, deviceId: "device_x" }]
      })
    ).rejects.toThrow(/remote chunk reader is unavailable/i);
  });

  it("forwards fileBase64Fields to hub.upstreamMcpCallTool instead of eagerly reading files in gateway", async () => {
    const filePayload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33]);
    const upstreamMcpCallTool = vi.fn(async (params: unknown) => ({ ok: true, forwarded: params }));
    const requestMock = vi.fn(async (_deviceId: string, method: string, _params?: unknown) => {
      if (method === "fs.read_chunk") {
        return {
          bytesRead: filePayload.length,
          nextOffset: filePayload.length,
          totalBytes: filePayload.length,
          eof: true,
          dataBase64: filePayload.toString("base64")
        };
      }
      return {};
    });
    const mcpHandler = createNomsodMcpHandler({
      listDevices: async () => [],
      request: requestMock,
      listUpstreamMcps: async () => ({ mcps: [] }),
      upstreamMcpListTools: async () => ({ tools: [] }),
      upstreamMcpDescribeTool: async () => ({ found: false }),
      upstreamMcpCallTool
    });
    const nodeHandler = toNodeHandler(mcpHandler);
    const server = http.createServer((req, res) => void nodeHandler(req, res));
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");

    try {
      const response = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "call_upstream_mcp",
            arguments: {
              mcpId: "kksm-lab",
              toolName: "certificate_create_preview",
              arguments: { title: "ทดสอบ" },
              fileBase64Fields: [
                {
                  field: "imageBase64",
                  path: "D:\\Temp\\cert.jpg",
                  deviceId: "device_undie",
                  filenameField: "imageFilename",
                  mimeTypeField: "imageMimeType"
                }
              ]
            }
          }
        })
      });
      expect(response.status).toBe(200);
      expect(requestMock).not.toHaveBeenCalled();
      expect(upstreamMcpCallTool).toHaveBeenCalledWith({
        mcpId: "kksm-lab",
        toolName: "certificate_create_preview",
        arguments: {
          title: "ทดสอบ"
        },
        fileBase64Fields: [
          {
            field: "imageBase64",
            path: "D:\\Temp\\cert.jpg",
            deviceId: "device_undie",
            filenameField: "imageFilename",
            mimeTypeField: "imageMimeType"
          }
        ],
        deviceId: undefined,
        timeoutMs: undefined
      });
    } finally {
      await mcpHandler.close();
    }
  });

  it("restarts stdio upstream MCP when entrypoint or sibling script changes, defers restart during in-flight calls, and clears backoff on edit", async () => {
    const dir = await makeTempDir("nomsod-umcp-mtime-");
    const helperFile = path.join(dir, "helper.mjs");
    const entryFile = path.join(dir, "server.mjs");
    const stateJsonFile = path.join(dir, "runtime-state.json");
    const nodeModulesDir = path.join(dir, "node_modules", "pkg");
    const nodeModulesFile = path.join(nodeModulesDir, "index.mjs");
    await fs.mkdir(nodeModulesDir, { recursive: true });
    await fs.writeFile(nodeModulesFile, "export const x = 1;\n", "utf8");
    await fs.writeFile(stateJsonFile, JSON.stringify({ count: 1 }), "utf8");

    const buildServerSource = (entryVersion: string) => `
import readline from "node:readline";
import { HELPER_VERSION } from "./helper.mjs";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (msg.method === "tools/call") {
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    const send = () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, entry: "${entryVersion}", helper: HELPER_VERSION }) }] }
      }) + "\\n");
    };
    if (delayMs > 0) setTimeout(send, delayMs);
    else send();
  }
});
`;

    await fs.writeFile(helperFile, "export const HELPER_VERSION = \"h1\";\n", "utf8");
    await fs.writeFile(entryFile, buildServerSource("e1"), "utf8");

    const bumpFile = async (filePath: string, content: string, offsetSec: number) => {
      await fs.writeFile(filePath, content, "utf8");
      const target = new Date(Date.now() + offsetSec * 1_000);
      await fs.utimes(filePath, target, target);
    };

    // Bare commands, flags, URLs, non-script data files, and node_modules are ignored
    expect(
      computeStdioScriptFingerprint({
        id: "bare",
        command: "chrome-devtools-mcp",
        args: ["--headless", "https://example.com/server.mjs", stateJsonFile, nodeModulesFile]
      })
    ).toBe("");

    const spec = {
      id: "mtime-test",
      command: process.execPath,
      args: [entryFile]
    };
    const fpBeforeStateWrite = computeStdioScriptFingerprint(spec);
    expect(fpBeforeStateWrite).not.toBe("");
    await bumpFile(stateJsonFile, JSON.stringify({ count: 2 }), 5);
    expect(computeStdioScriptFingerprint(spec)).toBe(fpBeforeStateWrite);

    let fakeNow = 1_000_000;
    const manager = new UpstreamMcpManager({
      backoffBaseMs: 30_000,
      backoffMaxMs: 60_000,
      now: () => fakeNow
    });
    managers.push(manager);

    const callInfo = async (delayMs = 0): Promise<{ pid: number; entry: string; helper: string }> => {
      const res = (await manager.callTool(spec, "info", { delayMs })) as {
        content: Array<{ text: string }>;
      };
      return JSON.parse(res.content[0].text) as { pid: number; entry: string; helper: string };
    };

    // 1) Reuses the same process when no watched script changed
    const first = await callInfo();
    const second = await callInfo();
    expect(first).toEqual({ pid: second.pid, entry: "e1", helper: "h1" });

    // 2) Restarts automatically when the entrypoint script changes
    await bumpFile(entryFile, buildServerSource("e2"), 10);
    const afterEntryEdit = await callInfo();
    expect(afterEntryEdit.pid).not.toBe(first.pid);
    expect(afterEntryEdit.entry).toBe("e2");
    expect(afterEntryEdit.helper).toBe("h1");

    // 3) Restarts automatically when a sibling ESM module changes
    await bumpFile(helperFile, "export const HELPER_VERSION = \"h2\";\n", 20);
    const afterSiblingEdit = await callInfo();
    expect(afterSiblingEdit.pid).not.toBe(afterEntryEdit.pid);
    expect(afterSiblingEdit.entry).toBe("e2");
    expect(afterSiblingEdit.helper).toBe("h2");

    // 4) Does not interrupt an in-flight RPC call; restarts once idle on the next call
    const slowPromise = callInfo(400);
    await new Promise(resolve => setTimeout(resolve, 80));
    await bumpFile(entryFile, buildServerSource("e3"), 30);
    const concurrentDuringSlow = await callInfo();
    const slowResult = await slowPromise;
    expect(slowResult.pid).toBe(afterSiblingEdit.pid);
    expect(slowResult.entry).toBe("e2");
    expect(concurrentDuringSlow.pid).toBe(afterSiblingEdit.pid);

    const afterIdle = await callInfo();
    expect(afterIdle.pid).not.toBe(afterSiblingEdit.pid);
    expect(afterIdle.entry).toBe("e3");
    expect(afterIdle.helper).toBe("h2");

    // 5) Clears crash backoff immediately when the failing script is edited
    const crashSpec = {
      id: "mtime-crash-test",
      command: process.execPath,
      args: [path.join(dir, "crash-server.mjs")]
    };
    await bumpFile(crashSpec.args[0], "process.stderr.write('boom'); process.exit(1);\n", 40);
    await expect(manager.callTool(crashSpec, "info", {})).rejects.toThrow();
    await expect(manager.callTool(crashSpec, "info", {})).rejects.toThrow();
    await expect(manager.callTool(crashSpec, "info", {})).rejects.toThrow(/crash backoff/i);

    await bumpFile(crashSpec.args[0], buildServerSource("recovered"), 50);
    const recoveredRes = (await manager.callTool(crashSpec, "info", {})) as {
      content: Array<{ text: string }>;
    };
    const recovered = JSON.parse(recoveredRes.content[0].text) as { entry: string; helper: string };
    expect(recovered.entry).toBe("recovered");
    expect(recovered.helper).toBe("h2");
  });
});

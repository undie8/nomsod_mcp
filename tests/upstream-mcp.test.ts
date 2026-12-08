import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { UpstreamMcpManager } from "../src/agent/upstream-mcp-client.js";
import {
  ClusterUpstreamMcpStore,
  callHttpUpstreamMcp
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

    process.env.NOMSOD_TEST_HTTP_MCP_TOKEN = "resolved-secret-xyz";
    try {
      const record = {
        version: 1 as const,
        id: "mock-http",
        name: "Mock HTTP MCP",
        description: "Test remote MCP",
        transport: "http" as const,
        enabled: true,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        headers: { Authorization: "Bearer ${NOMSOD_TEST_HTTP_MCP_TOKEN}" },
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
      delete process.env.NOMSOD_TEST_HTTP_MCP_TOKEN;
    }
  });

  it("falls back to reading .env for newly added ${ENV_VAR} in both HTTP and stdio upstream MCPs without mutating process.env", async () => {
    const dir = await makeTempDir("nomsod-umcp-dotenv-");
    const envFile = path.join(dir, ".env");
    await fs.writeFile(
      envFile,
      [
        "# newly added tokens after startup",
        "NOMSOD_TEST_DOTENV_HTTP_TOKEN=from-dotenv-http-999",
        "NOMSOD_TEST_DOTENV_STDIO_TOKEN=\"from-dotenv-stdio-888\""
      ].join("\n") + "\n",
      "utf8"
    );

    const prevEnvFile = process.env.NOMSOD_ENV_FILE;
    process.env.NOMSOD_ENV_FILE = envFile;
    delete process.env.NOMSOD_TEST_DOTENV_HTTP_TOKEN;
    delete process.env.NOMSOD_TEST_DOTENV_STDIO_TOKEN;
    delete process.env.NOMSOD_TEST_TRULY_MISSING_VAR;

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
        headers: { Authorization: "Bearer ${NOMSOD_TEST_DOTENV_HTTP_TOKEN}" },
        tags: [],
        originNode: "Undie",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now()
      };

      const httpTools = (await callHttpUpstreamMcp(httpRecord, "list_tools")) as any[];
      expect(httpTools).toHaveLength(1);
      expect(seenAuth).toBe("Bearer from-dotenv-http-999");
      expect(process.env.NOMSOD_TEST_DOTENV_HTTP_TOKEN).toBeUndefined();

      // Still throws clearly when var is missing from both process.env and .env
      await expect(
        callHttpUpstreamMcp(
          { ...httpRecord, headers: { Authorization: "Bearer ${NOMSOD_TEST_TRULY_MISSING_VAR}" } },
          "list_tools"
        )
      ).rejects.toThrow(/NOMSOD_TEST_TRULY_MISSING_VAR/);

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
          env: { UPSTREAM_TOKEN: "${NOMSOD_TEST_DOTENV_STDIO_TOKEN}" }
        },
        "read_env",
        {}
      )) as any;
      expect(stdioRes.content[0].text).toBe("from-dotenv-stdio-888");
      expect(process.env.NOMSOD_TEST_DOTENV_STDIO_TOKEN).toBeUndefined();

      // 3) UTF-8 BOM on line 1, single-pass \\n escape, process.env precedence, and concurrent stdio spawn dedup
      await fs.writeFile(
        envFile,
        "\uFEFFNOMSOD_TEST_BOM_KEY=\"literal\\\\nvalue\"\nNOMSOD_TEST_PRECEDENCE=from-dotenv\n",
        "utf8"
      );
      process.env.NOMSOD_TEST_PRECEDENCE = "from-process-env";
      try {
        const [r1, r2] = (await Promise.all([
          manager.callTool(
            {
              id: "dotenv-concurrent",
              command: process.execPath,
              args: [mockScript],
              env: { UPSTREAM_TOKEN: "${NOMSOD_TEST_BOM_KEY}|${NOMSOD_TEST_PRECEDENCE}" }
            },
            "read_env",
            {}
          ),
          manager.callTool(
            {
              id: "dotenv-concurrent",
              command: process.execPath,
              args: [mockScript],
              env: { UPSTREAM_TOKEN: "${NOMSOD_TEST_BOM_KEY}|${NOMSOD_TEST_PRECEDENCE}" }
            },
            "read_env",
            {}
          )
        ])) as any[];
        expect(r1.content[0].text).toBe("literal\\nvalue|from-process-env");
        expect(r2.content[0].text).toBe("literal\\nvalue|from-process-env");
      } finally {
        delete process.env.NOMSOD_TEST_PRECEDENCE;
      }
    } finally {
      if (prevEnvFile === undefined) delete process.env.NOMSOD_ENV_FILE;
      else process.env.NOMSOD_ENV_FILE = prevEnvFile;
    }
  });
});

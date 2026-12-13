import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  getTenantPolicy,
  listTenantMemories,
  listTenantSessions,
  listTenantSkills,
  listTenantUpstreams
} from "../src/mini/cluster-store-fs.js";
import { JwksCache } from "../src/mini/jwt-jwks.js";
import { createMiniMcpHandler } from "../src/mini/mcp-handler.js";
import type { BearerAuthResult } from "../src/mini/mini-oauth.js";
import { assertAllowedMiniUpstreamSave } from "../src/mini/mini-upstream-http.js";
import { MiniServer } from "../src/mini/server.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface RpcResponse {
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
}

function parseMcpResponseBody(raw: string): RpcResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as RpcResponse;
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload && payload !== "[DONE]") {
        return JSON.parse(payload) as RpcResponse;
      }
    }
  }
  throw new Error(`Unable to parse MCP response: ${raw.slice(0, 200)}`);
}

async function postMcpRpc(
  port: number,
  tenantKey: "a" | "b",
  method: string,
  params: Record<string, unknown>
): Promise<RpcResponse> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params
  });
  const res = await fetch(`http://127.0.0.1:${port}/${tenantKey}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18"
    },
    body
  });
  const text = await res.text();
  expect(res.status).toBe(200);
  return parseMcpResponseBody(text);
}

async function callMcpTool(
  port: number,
  tenantKey: "a" | "b",
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; text: string; parsed?: Record<string, unknown> }> {
  const rpc = await postMcpRpc(port, tenantKey, "tools/call", {
    name,
    arguments: args
  });
  const text = rpc.result?.content?.[0]?.text ?? rpc.error?.message ?? "";
  const isError = Boolean(rpc.result?.isError || rpc.error);
  let parsed: Record<string, unknown> | undefined;
  try {
    const p: unknown = JSON.parse(text);
    if (p && typeof p === "object") parsed = p as Record<string, unknown>;
  } catch {
    // plain text error or message
  }
  return { isError, text, parsed };
}

describe("Nomsod Mini per-tenant sessions, memories, global context, and upstream MCP", () => {
  it("isolates sessions, memories, global context/skills, coordination, and HTTPS upstream MCPs strictly per clusterId", async () => {
    const dataDir = await makeTempDir("nomsod-mini-tenant-ctx-");
    const jwks = new JwksCache({ jwksUrl: "https://example.invalid/jwks" });
    const miniServer = await MiniServer.create({
      dataDir,
      miniPublicUrl: "https://mini.example.test",
      adminMiniPublicUrl: "https://admin-mini.example.test",
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: jwks,
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: jwks,
      adminEmails: ["admin@example.test"],
      adminSessionSecret: "a".repeat(64)
    });

    const inviteA = await miniServer.context.registry.inviteUser({
      email: "alice@example.test",
      displayName: "Alice",
      initialSlug: "alice",
      actorId: "admin:admin@example.test"
    });
    const loginA = await miniServer.context.registry.completeVerifiedGoogleLogin({
      email: "alice@example.test",
      googleSub: "sub-alice",
      emailVerified: true
    });
    const userA = loginA.user;
    const clusterA = miniServer.context.registry
      .getSnapshot()
      .clusters.find(c => c.clusterId === inviteA.cluster.clusterId)!;

    const inviteB = await miniServer.context.registry.inviteUser({
      email: "bob@example.test",
      displayName: "Bob",
      initialSlug: "bob",
      actorId: "admin:admin@example.test"
    });
    const loginB = await miniServer.context.registry.completeVerifiedGoogleLogin({
      email: "bob@example.test",
      googleSub: "sub-bob",
      emailVerified: true
    });
    const userB = loginB.user;
    const clusterB = miniServer.context.registry
      .getSnapshot()
      .clusters.find(c => c.clusterId === inviteB.cluster.clusterId)!;

    const makeAuth = (
      user: typeof userA,
      cluster: typeof clusterA
    ): Extract<BearerAuthResult, { ok: true }> => {
      const resource = `https://mini.example.test/c/${cluster.clusterId}/mcp`;
      return {
        ok: true,
        user,
        owner: user,
        cluster,
        role: "owner",
        canonicalResource: resource,
        token: {
          tokenHash: "0".repeat(64),
          tokenId: `tok_${user.userId}`,
          familyId: `fam_${user.userId}`,
          clientId: "test-client",
          userId: user.userId,
          googleSub: user.googleSub!,
          boundClusterId: cluster.clusterId,
          resource,
          scope: "mcp:full",
          userTokenVersion: user.userTokenVersion,
          clusterTokenVersion: cluster.clusterTokenVersion,
          membershipTokenVersion: 1,
          issuedAtSeq: 0,
          expiresAtMs: Date.now() + 3_600_000
        }
      };
    };

    const authMap = {
      a: makeAuth(userA, clusterA),
      b: makeAuth(userB, clusterB)
    };
    const mcpHandler = createMiniMcpHandler();
    const harness = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const key = url.pathname.startsWith("/a/") ? "a" : "b";
      void mcpHandler(req, res, url, authMap[key], `sess_${key}`, miniServer.context);
    });
    await new Promise<void>(resolve => harness.listen(0, "127.0.0.1", () => resolve()));
    const { port } = harness.address() as AddressInfo;

    try {
      // 1. Verify tools/list exposes cluster-context + upstream MCP tools and omits Main-only tools.
      const listRes = await postMcpRpc(port, "a", "tools/list", {});
      const toolNames = new Set((listRes.result?.tools ?? []).map(t => t.name));
      for (const expected of [
        "save_session_checkpoint",
        "list_sessions",
        "get_session",
        "close_session",
        "save_memory",
        "search_memories",
        "get_memory",
        "delete_memory",
        "get_global_context",
        "save_global_policy",
        "save_global_skill",
        "read_global_skill",
        "delete_global_skill",
        "coordinate_file_locks",
        "coordinate_tasks",
        "list_upstream_mcps",
        "manage_upstream_mcp",
        "describe_upstream_tool",
        "call_upstream_mcp"
      ]) {
        expect(toolNames.has(expected), `expected tool ${expected}`).toBe(true);
      }
      for (const forbidden of [
        "reload_runtime",
        "rollback_runtime",
        "list_ssh_targets",
        "create_support_session"
      ]) {
        expect(toolNames.has(forbidden), `forbidden Main tool ${forbidden}`).toBe(false);
      }

      // 2. Tenant A writes session, memory, policy, skill, coordination task, and HTTPS upstream MCP.
      const sessSave = await callMcpTool(port, "a", "save_session_checkpoint", {
        sessionId: "alice-work",
        title: "Alice Private Work",
        summary: "Working on Alice's secret project",
        checkpointNote: "Initialized tenant checkpoint"
      });
      expect(sessSave.isError).toBe(false);
      expect(sessSave.parsed?.sessionId).toBe("alice-work");

      const memSave = await callMcpTool(port, "a", "save_memory", {
        memoryId: "alice-note",
        title: "Alice Environment",
        category: "notes",
        content: "Alice prefers dark mode and Thai prose."
      });
      expect(memSave.isError).toBe(false);
      expect(memSave.parsed?.memoryId).toBe("alice-note");

      const policySave = await callMcpTool(port, "a", "save_global_policy", {
        content: "# Alice Policy\nAlways use Thai.\n"
      });
      expect(policySave.isError).toBe(false);

      const skillSave = await callMcpTool(port, "a", "save_global_skill", {
        name: "alice-skill",
        content: "---\nname: alice-skill\ndescription: Alice helper\n---\n# Steps\n"
      });
      expect(skillSave.isError).toBe(false);

      const taskSave = await callMcpTool(port, "a", "coordinate_tasks", {
        action: "upsert",
        taskId: "alice-task-1",
        title: "Alice Task"
      });
      expect(taskSave.isError).toBe(false);

      const upstreamSave = await callMcpTool(port, "a", "manage_upstream_mcp", {
        action: "save",
        id: "alice-docs",
        name: "Alice Docs MCP",
        transport: "http",
        url: "https://mcp.example.com/v1"
      });
      expect(upstreamSave.isError).toBe(false);

      // 3. Tenant A reads back its own data via MCP tools.
      const aliceSessions = await callMcpTool(port, "a", "list_sessions", {});
      expect(aliceSessions.isError).toBe(false);
      expect(JSON.stringify(aliceSessions.parsed)).toContain("alice-work");

      const aliceMemories = await callMcpTool(port, "a", "search_memories", {});
      expect(aliceMemories.isError).toBe(false);
      expect(JSON.stringify(aliceMemories.parsed)).toContain("alice-note");

      const aliceCtx = await callMcpTool(port, "a", "get_global_context", {});
      expect(aliceCtx.isError).toBe(false);
      expect(JSON.stringify(aliceCtx.parsed)).toContain("Alice Policy");
      expect(JSON.stringify(aliceCtx.parsed)).toContain("alice-skill");

      const aliceUpstreams = await callMcpTool(port, "a", "list_upstream_mcps", {});
      expect(aliceUpstreams.isError).toBe(false);
      expect(JSON.stringify(aliceUpstreams.parsed)).toContain("alice-docs");

      // 4. Tenant Portal FS helpers see the exact same tenant A data on disk.
      const portalSessions = await listTenantSessions(
        miniServer.context.tenantsRoot,
        clusterA.clusterId,
        "",
        Date.now()
      );
      expect(portalSessions.items.map(s => s.sessionId)).toContain("alice-work");
      const portalMemories = await listTenantMemories(
        miniServer.context.tenantsRoot,
        clusterA.clusterId,
        ""
      );
      expect(portalMemories.items.map(m => m.memoryId)).toContain("alice-note");
      const portalPolicy = await getTenantPolicy(
        miniServer.context.tenantsRoot,
        clusterA.clusterId
      );
      expect(portalPolicy.exists).toBe(true);
      expect(portalPolicy.content).toContain("Alice Policy");
      const portalSkills = await listTenantSkills(
        miniServer.context.tenantsRoot,
        clusterA.clusterId
      );
      expect(portalSkills.map(s => s.name)).toContain("alice-skill");
      const portalUpstreams = await listTenantUpstreams(
        miniServer.context.tenantsRoot,
        clusterA.clusterId
      );
      expect(portalUpstreams.map(u => u.id)).toContain("alice-docs");

      // 5. Tenant B sees ZERO of Tenant A's sessions, memories, policy, skills, tasks, or upstreams.
      const bobSessions = await callMcpTool(port, "b", "list_sessions", {});
      expect(bobSessions.isError).toBe(false);
      expect(JSON.stringify(bobSessions.parsed)).not.toContain("alice-work");

      const bobMemories = await callMcpTool(port, "b", "search_memories", {});
      expect(bobMemories.isError).toBe(false);
      expect(JSON.stringify(bobMemories.parsed)).not.toContain("alice-note");

      const bobCtx = await callMcpTool(port, "b", "get_global_context", {});
      expect(bobCtx.isError).toBe(false);
      expect(JSON.stringify(bobCtx.parsed)).not.toContain("Alice Policy");
      expect(JSON.stringify(bobCtx.parsed)).not.toContain("alice-skill");

      const bobTasks = await callMcpTool(port, "b", "coordinate_tasks", { action: "list" });
      expect(bobTasks.isError).toBe(false);
      expect(JSON.stringify(bobTasks.parsed)).not.toContain("alice-task-1");

      const bobUpstreams = await callMcpTool(port, "b", "list_upstream_mcps", {});
      expect(bobUpstreams.isError).toBe(false);
      expect(JSON.stringify(bobUpstreams.parsed)).not.toContain("alice-docs");

      // 6. Security enforcement: reject stdio, non-HTTPS, non-443, SSRF IPs, ${ENV} headers, and fileBase64Fields.
      const stdioRes = await callMcpTool(port, "a", "manage_upstream_mcp", {
        action: "save",
        id: "bad-stdio",
        transport: "stdio",
        command: "node"
      });
      expect(stdioRes.isError).toBe(true);
      expect(stdioRes.text).toMatch(/stdio/i);

      const httpRes = await callMcpTool(port, "a", "manage_upstream_mcp", {
        action: "save",
        id: "bad-http",
        transport: "http",
        url: "http://mcp.example.com/v1"
      });
      expect(httpRes.isError).toBe(true);

      const ssrfRes = await callMcpTool(port, "a", "manage_upstream_mcp", {
        action: "save",
        id: "bad-ssrf",
        transport: "http",
        url: "https://100.64.0.1/mcp"
      });
      expect(ssrfRes.isError).toBe(true);

      const envHeaderRes = await callMcpTool(port, "a", "manage_upstream_mcp", {
        action: "save",
        id: "bad-env",
        transport: "http",
        url: "https://mcp.example.com/v1",
        headers: { "x-leak": "${MINI_ADMIN_SESSION_SECRET}" }
      });
      expect(envHeaderRes.isError).toBe(true);
      expect(envHeaderRes.text).toMatch(/environment variables/i);

      const fileInjectRes = await callMcpTool(port, "a", "call_upstream_mcp", {
        mcpId: "alice-docs",
        toolName: "upload",
        fileBase64Fields: [{ field: "data", path: "/etc/passwd" }]
      });
      expect(fileInjectRes.isError).toBe(true);
      expect(fileInjectRes.text).toMatch(/fileBase64Fields/i);

      // 7. Literal Authorization header: saved unredacted on disk, redacted in MCP tool responses.
      const authUpstreamSave = await callMcpTool(port, "a", "manage_upstream_mcp", {
        action: "save",
        id: "alice-auth-mcp",
        name: "Alice Auth MCP",
        transport: "http",
        url: "https://mcp.example.com/auth",
        headers: { Authorization: "Bearer super-secret-alice-token" }
      });
      expect(authUpstreamSave.isError).toBe(false);
      expect(JSON.stringify(authUpstreamSave.parsed)).not.toContain("super-secret-alice-token");
      expect(JSON.stringify(authUpstreamSave.parsed)).toContain("[REDACTED]");

      const listWithAuth = await callMcpTool(port, "a", "list_upstream_mcps", {});
      expect(listWithAuth.isError).toBe(false);
      expect(JSON.stringify(listWithAuth.parsed)).not.toContain("super-secret-alice-token");
      expect(JSON.stringify(listWithAuth.parsed)).toContain("[REDACTED]");

      // Verify disk record retains literal header so outbound calls can authenticate
      const rawDiskRecord = JSON.parse(
        await fsp.readFile(
          path.join(miniServer.context.tenantsRoot, clusterA.clusterId, "upstreams", "alice-auth-mcp.json"),
          "utf8"
        )
      ) as { headers?: Record<string, string> };
      expect(rawDiskRecord.headers?.Authorization).toBe("Bearer super-secret-alice-token");

      // 8. Cross-tenant get_recent_activity isolation (per-tenant audit/activity.jsonl, never falls back to global log).
      const aliceActivity = await callMcpTool(port, "a", "get_recent_activity", { limit: 20 });
      expect(aliceActivity.isError).toBe(false);
      expect(JSON.stringify(aliceActivity.parsed)).toContain("save_session_checkpoint");

      const bobActivity = await callMcpTool(port, "b", "get_recent_activity", { limit: 20 });
      expect(bobActivity.isError).toBe(false);
      expect(JSON.stringify(bobActivity.parsed)).not.toContain("save_session_checkpoint");
      expect(JSON.stringify(bobActivity.parsed)).not.toContain("alice-work");

      // 9. StorageQuotaLedger enforcement on Mini MCP writes.
      await miniServer.context.registry.setClusterQuotas({
        userId: userB.userId,
        clusterId: clusterB.clusterId,
        quotas: { maxStorageBytes: 32, maxFiles: 100 }
      });
      const quotaBlocked = await callMcpTool(port, "b", "save_memory", {
        memoryId: "bob-too-big",
        title: "Too Big",
        category: "notes",
        content: "x".repeat(256)
      });
      expect(quotaBlocked.isError).toBe(true);
      expect(quotaBlocked.text).toMatch(/quota|storage/i);
    } finally {
      await new Promise<void>(resolve => harness.close(() => resolve()));
      await miniServer.close();
    }
  });

  it("enforces POST-only logout with origin check and rejects invalid OAuth scopes", async () => {
    const dataDir = await makeTempDir("nomsod-mini-security-headers-");
    const jwks = new JwksCache({ jwksUrl: "https://example.invalid/jwks" });
    const miniServer = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: "https://mini.example.test",
      adminMiniPublicUrl: "https://admin-mini.example.test",
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      googleJwks: jwks,
      cfTeamDomain: "test.cloudflareaccess.com",
      cfAccessAud: "test-aud",
      cfAccessJwks: jwks,
      adminEmails: ["admin@example.test"],
      adminSessionSecret: "a".repeat(64),
      pingIntervalMs: 0
    });
    const { port } = await miniServer.start();
    const rawReq = (
      method: string,
      reqPath: string,
      extraHeaders: Record<string, string> = {}
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method,
            path: reqPath,
            headers: { host: "mini.example.test", connection: "close", ...extraHeaders },
            agent: false
          },
          res => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8")
              })
            );
          }
        );
        req.on("error", reject);
        req.end();
      });

    try {
      // GET /portal/logout -> 405
      const getLogout = await rawReq("GET", "/portal/logout");
      expect(getLogout.status).toBe(405);
      expect(getLogout.headers["referrer-policy"]).toBe("no-referrer");

      // POST /portal/logout with cross-origin -> 403
      const badOriginLogout = await rawReq("POST", "/portal/logout", {
        origin: "https://evil.example.test"
      });
      expect(badOriginLogout.status).toBe(403);

      // POST /portal/logout with same origin -> 302
      const goodLogout = await rawReq("POST", "/portal/logout", {
        origin: "https://mini.example.test"
      });
      expect(goodLogout.status).toBe(302);

      // OAuth metadata exposes resource_name and service_documentation
      const prm = await rawReq("GET", "/.well-known/oauth-protected-resource");
      expect(prm.status).toBe(200);
      const prmJson = JSON.parse(prm.body) as { resource_name?: string };
      expect(prmJson.resource_name).toBe("Nomsod Mini");

      // Invalid OAuth scope rejected with 400
      const badScope = await rawReq(
        "GET",
        "/oauth/authorize?response_type=code&client_id=test&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256&scope=admin%3Aall"
      );
      expect(badScope.status).toBe(400);
      expect(badScope.body).toContain("invalid_scope");
    } finally {
      await miniServer.close();
    }
  });

  it("rejects non-443, userinfo, and private/local URLs in assertAllowedMiniUpstreamSave", () => {
    expect(() =>
      assertAllowedMiniUpstreamSave({
        id: "ok",
        transport: "http",
        url: "https://mcp.example.com/v1"
      })
    ).not.toThrow();

    expect(() =>
      assertAllowedMiniUpstreamSave({
        id: "bad-port",
        transport: "http",
        url: "https://mcp.example.com:8443/v1"
      })
    ).toThrow(/upstream_port_forbidden/);

    expect(() =>
      assertAllowedMiniUpstreamSave({
        id: "bad-userinfo",
        transport: "http",
        url: "https://user:pass@mcp.example.com/v1"
      })
    ).toThrow(/upstream_userinfo_forbidden/);

    expect(() =>
      assertAllowedMiniUpstreamSave({
        id: "bad-localhost",
        transport: "http",
        url: "https://localhost/mcp"
      })
    ).toThrow(/blocked host/i);

    expect(() =>
      assertAllowedMiniUpstreamSave({
        id: "bad-lan",
        transport: "http",
        url: "https://192.168.1.10/mcp"
      })
    ).toThrow(/blocked IP/i);
  });
});

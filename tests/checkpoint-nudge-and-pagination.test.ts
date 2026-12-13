import { EventEmitter } from "node:events";
import http from "node:http";
import { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CheckpointNudgeRegistry,
  type CheckpointNudgeResetPayload,
  isReadOnlyShellCommand,
  normalizeProjectScope,
  resolveCheckpointTrackerKey
} from "../src/gateway/checkpoint-nudge.js";
import { createGatewayHttpServer } from "../src/gateway/main.js";
import {
  OAuthService,
  resolveOwnerEmails,
  resolveSingleOwnerEmail
} from "../src/gateway/oauth.js";
import { OAuthStore } from "../src/gateway/oauth-store.js";
import type { SessionRecord } from "../src/shared/session-types.js";
import { parseOverviewSessionLimit } from "../src/supervisor/dashboard.js";
import { filterAndScoreSessions } from "../src/supervisor/session-store-query.js";

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | string[]> = {};
  body = "";

  writeHead(statusCode: number, headers: Record<string, string | string[]> = {}) {
    this.statusCode = statusCode;
    Object.assign(this.headers, headers);
    return this;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit("finish");
    return this;
  }
}

function createMockReq(options: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = Readable.from(options.body ? [Buffer.from(options.body)] : []);
  const req = stream as unknown as http.IncomingMessage;
  req.method = options.method || "GET";
  req.url = options.url;
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (
    req.method === "POST" &&
    !("origin" in headers) &&
    !("referer" in headers) &&
    !("sec-fetch-site" in headers)
  ) {
    headers.origin = "https://mcp.nomsod.net";
  }
  req.headers = headers;
  req.socket = { remoteAddress: "127.0.0.1" } as unknown as http.IncomingMessage["socket"];
  return req;
}

function extractCsrfCookie(headers: Record<string, string | string[]>): string {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const item of list) {
    const pair = String(item).split(";")[0]?.trim();
    if (pair && pair.startsWith("nomsod_csrf=")) return pair;
  }
  return "";
}

async function authorizeViaOwnerKey(
  service: OAuthService,
  publicBase: string,
  ownerKey: string
): Promise<{ consentHtml: string; accessToken: string }> {
  await service.initialize();
  const creds = service.getGeminiCredentials();
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-app";

  const getReq = createMockReq({
    method: "GET",
    url: `/oauth/authorize?client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent(
      redirectUri
    )}&state=state-xyz&scope=mcp`
  });
  const getRes = new MockResponse();
  await service.handle(getReq, getRes as unknown as http.ServerResponse, new URL(getReq.url!, publicBase));
  expect(getRes.statusCode).toBe(200);
  const csrfMatch = getRes.body.match(/name="csrf_token" value="([^"]+)"/);
  expect(csrfMatch?.[1]).toBeTruthy();
  const cookie = extractCsrfCookie(getRes.headers);

  const postReq = createMockReq({
    method: "POST",
    url: "/oauth/authorize",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({
      csrf_token: csrfMatch![1],
      owner_key: ownerKey,
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      state: "state-xyz",
      scope: "mcp"
    }).toString()
  });
  const postRes = new MockResponse();
  await service.handle(postReq, postRes as unknown as http.ServerResponse, new URL(postReq.url!, publicBase));
  expect(postRes.statusCode).toBe(302);
  const location = new URL(String(postRes.headers.location));
  const code = location.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenReq = createMockReq({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      redirect_uri: redirectUri
    }).toString()
  });
  const tokenRes = new MockResponse();
  await service.handle(tokenReq, tokenRes as unknown as http.ServerResponse, new URL(tokenReq.url!, publicBase));
  expect(tokenRes.statusCode).toBe(200);
  const payload = JSON.parse(tokenRes.body) as { access_token: string };
  return { consentHtml: getRes.body, accessToken: payload.access_token };
}

function makeSessionRecord(index: number, baseMs: number): SessionRecord {
  const ts = baseMs - index * 1_000;
  return {
    version: 1,
    sessionId: `20261213-session-${String(index).padStart(3, "0")}-abcdef01`,
    title: `Session #${index}`,
    status: index % 2 === 0 ? "active" : "done",
    tags: ["test"],
    relatedRepos: [],
    devices: ["Undie"],
    summary: `Summary for session ${index}`,
    currentState: "Idle",
    decisions: [],
    nextSteps: [],
    checkpoints: [],
    totalCheckpointsRecorded: 1,
    createdAtMs: ts,
    updatedAtMs: ts,
    closedAtMs: index % 2 === 0 ? null : ts,
    originNode: "Undie"
  };
}

describe("Slice 1: normalizeProjectScope & isReadOnlyShellCommand", () => {
  it("normalizes Windows, workspace-root, interior-dir, POSIX paths, and bare repo names", () => {
    expect(
      normalizeProjectScope("D:\\Projects\\Nomsod MCP\\src\\gateway\\mcp.ts", { isFilePath: true })
    ).toBe("d:/projects/nomsod mcp");
    expect(normalizeProjectScope("d:/projects/nomsod mcp/tests/")).toBe("d:/projects/nomsod mcp");
    expect(normalizeProjectScope("/srv/custom-app/src/index.ts", { isFilePath: true })).toBe(
      "/srv/custom-app"
    );
    expect(normalizeProjectScope("/Users/dev/repos/mini-monitor/firmware/main.cpp", { isFilePath: true })).toBe(
      "/Users/dev/repos/mini-monitor"
    );
    expect(normalizeProjectScope("C:\\Users\\work\\Projects\\app\\src\\index.ts", { isFilePath: true })).toBe(
      "c:/users/work/projects/app"
    );
    expect(normalizeProjectScope("nomsod mcp")).toBe("nomsod mcp");
    expect(normalizeProjectScope("notes.txt", { isFilePath: true })).toBeUndefined();
    expect(normalizeProjectScope("D:\\")).toBeUndefined();
  });

  it("allows conservative read-only shell commands and rejects chaining/mutating invocations", () => {
    for (const cmd of [
      "git status",
      "git status -s",
      "git diff --stat",
      "git log -n 5 --oneline",
      "git branch --show-current",
      "ls -la",
      "rg checkpoint src",
      "Get-ChildItem src"
    ]) {
      expect(isReadOnlyShellCommand("execute_command", { command: cmd }), cmd).toBe(true);
    }

    for (const cmd of [
      "git status && rm -rf tmp",
      "git log | head -n 5",
      "git diff > out.patch",
      "git diff --output=out.patch",
      "git branch -D feature",
      "node -e \"console.log(1)\"",
      ""
    ]) {
      expect(isReadOnlyShellCommand("execute_command", { command: cmd }), cmd).toBe(false);
    }

    expect(isReadOnlyShellCommand("write_text_file", { command: "git status" })).toBe(false);
  });
});

describe("Slice 1: CheckpointNudgeRegistry scoping & reset timestamp guard", () => {
  it("isolates concurrent repos on the same stateless identity and scopes resets", () => {
    let nowMs = 10_000;
    const registry = new CheckpointNudgeRegistry({ threshold: 2, now: () => nowMs });
    const identity = { accountEmail: "owner@example.com" };

    expect(
      registry.record({
        toolName: "patch_text_file",
        argsObj: { path: "D:\\Projects\\repo-a\\src\\a.ts" },
        ...identity
      })
    ).toBeNull();
    expect(
      registry.record({
        toolName: "patch_text_file",
        argsObj: { path: "D:\\Projects\\repo-b\\src\\b.ts" },
        ...identity
      })
    ).toBeNull();

    const keyA = resolveCheckpointTrackerKey({ ...identity, scope: "d:/projects/repo-a" });
    const keyB = resolveCheckpointTrackerKey({ ...identity, scope: "d:/projects/repo-b" });
    expect(registry.getCount(keyA)).toBe(1);
    expect(registry.getCount(keyB)).toBe(1);

    // Read-only git command does not increment counter
    expect(
      registry.record({
        toolName: "execute_command",
        argsObj: { cwd: "D:\\Projects\\repo-a", command: "git status -s" },
        ...identity
      })
    ).toBeNull();
    expect(registry.getCount(keyA)).toBe(1);

    // Bare repo name reset clears only repo-a
    const cleared = registry.reset({ scopeKeys: ["repo-a"], accountEmails: ["owner@example.com"], resetAtMs: nowMs });
    expect(cleared).toBe(1);
    expect(registry.getCount(keyA)).toBe(0);
    expect(registry.getCount(keyB)).toBe(1);

    // Timestamp guard refuses stale reset older than latest mutation
    nowMs = 20_000;
    registry.record({
      toolName: "patch_text_file",
      argsObj: { path: "D:\\Projects\\repo-a\\src\\a.ts" },
      ...identity
    });
    expect(registry.reset({ scopeKeys: ["repo-a"], resetAtMs: 15_000 })).toBe(0);
    expect(registry.getCount(keyA)).toBe(1);
    expect(registry.reset({ scopeKeys: ["repo-a"], resetAtMs: 20_000 })).toBe(1);
    expect(registry.getCount(keyA)).toBe(0);
  });

  it("resets blank-email scoped tracker on checkpoint with email, without clearing a different user", () => {
    const registry = new CheckpointNudgeRegistry({ threshold: 5, now: () => 5_000 });
    registry.record({
      toolName: "write_text_file",
      argsObj: { path: "D:\\Projects\\shared-repo\\a.ts" },
      tokenKey: "tok-blank"
    });
    registry.record({
      toolName: "write_text_file",
      argsObj: { path: "D:\\Projects\\shared-repo\\b.ts" },
      accountEmail: "bob@example.com"
    });

    const blankKey = resolveCheckpointTrackerKey({ tokenKey: "tok-blank", scope: "d:/projects/shared-repo" });
    const bobKey = resolveCheckpointTrackerKey({ accountEmail: "bob@example.com", scope: "d:/projects/shared-repo" });

    const cleared = registry.reset({
      scopeKeys: ["D:\\Projects\\shared-repo"],
      accountEmails: ["alice@example.com"],
      resetAtMs: 5_000
    });
    expect(cleared).toBe(1);
    expect(registry.getCount(blankKey)).toBe(0);
    expect(registry.getCount(bobKey)).toBe(1);
  });
});

describe("Slice 2: gateway internal checkpoint reset endpoint", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>(resolve => s.close(() => resolve()));
    }
  });

  it("enforces runtime key, validates JSON, and invokes onCheckpointReset", async () => {
    const received: CheckpointNudgeResetPayload[] = [];
    const controlKey = "runtime-secret-key-xyz";
    const server = createGatewayHttpServer({
      controlKey,
      version: "0.0.0-test",
      mcpNodeHandler: (_req, res) => {
        res.writeHead(200);
        res.end("ok");
      },
      onCheckpointReset: payload => {
        received.push(payload);
        return 2;
      }
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/internal/checkpoint-nudge/reset`;

    const unauth = await fetch(base, { method: "POST", body: "{}" });
    expect(unauth.status).toBe(401);

    const badJson = await fetch(base, {
      method: "POST",
      headers: { "x-nomsod-runtime-key": controlKey, "content-type": "application/json" },
      body: "{not-json"
    });
    expect(badJson.status).toBe(400);

    const okRes = await fetch(base, {
      method: "POST",
      headers: { "x-nomsod-runtime-key": controlKey, "content-type": "application/json" },
      body: JSON.stringify({
        scopeKeys: ["D:\\Projects\\nomsod mcp"],
        accountEmails: ["owner@example.com"],
        resetAtMs: 123_456
      })
    });
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as { ok: boolean; resetCount: number };
    expect(json).toEqual({ ok: true, resetCount: 2 });
    expect(received).toEqual([
      {
        scopeKeys: ["D:\\Projects\\nomsod mcp"],
        accountEmails: ["owner@example.com"],
        resetAtMs: 123_456
      }
    ]);
  });
});

describe("Slice 3: dashboard overview session limit & query cap", () => {
  it("parses and clamps sessionLimit to [1, 200] with default 50", () => {
    expect(parseOverviewSessionLimit(null)).toBe(50);
    expect(parseOverviewSessionLimit("")).toBe(50);
    expect(parseOverviewSessionLimit("   ")).toBe(50);
    expect(parseOverviewSessionLimit("not-a-number")).toBe(50);
    expect(parseOverviewSessionLimit("0")).toBe(1);
    expect(parseOverviewSessionLimit("-12")).toBe(1);
    expect(parseOverviewSessionLimit("75.9")).toBe(75);
    expect(parseOverviewSessionLimit("200")).toBe(200);
    expect(parseOverviewSessionLimit("999")).toBe(200);
  });

  it("allows filterAndScoreSessions to return more than 50 records up to 200", () => {
    const baseMs = 1_700_000_000_000;
    const records = Array.from({ length: 215 }, (_, i) => makeSessionRecord(i, baseMs));

    const page60 = filterAndScoreSessions(records, { status: "all", limit: 60 }, "Undie", baseMs);
    expect(page60.sessions).toHaveLength(60);
    expect(page60.total).toBe(215);

    const pageMax = filterAndScoreSessions(records, { status: "all", limit: 500 }, "Undie", baseMs);
    expect(pageMax.sessions).toHaveLength(200);
    expect(pageMax.total).toBe(215);
  });
});

describe("Slice 4: single-owner email fallback & consent page warning", () => {
  const publicBase = "https://mcp.nomsod.net";
  const ownerKey = "test-owner-key-12345";

  it("resolves single owner email strictly when deduplicated count equals 1", () => {
    expect(resolveOwnerEmails({ NOMSOD_OWNER_EMAILS: "Solo@Example.com, solo@example.com, invalid" })).toEqual([
      "solo@example.com"
    ]);
    expect(resolveSingleOwnerEmail(["Solo@Example.com", "solo@example.com"])).toBe("solo@example.com");
    expect(resolveSingleOwnerEmail([])).toBeUndefined();
    expect(resolveSingleOwnerEmail(["a@example.com", "b@example.com"])).toBeUndefined();
    expect(resolveSingleOwnerEmail(["a@example.com", "invalid"])).toBeUndefined();
  });

  it("attaches owner email when Google auth has exactly 1 allowed email without exposing it in consent HTML", async () => {
    const store = new OAuthStore();
    const service = new OAuthService(publicBase, ownerKey, store, {
      googleAuth: {
        clientId: "gid",
        clientSecret: "gsecret",
        allowedEmails: ["Solo@Example.com"]
      }
    });
    const { consentHtml, accessToken } = await authorizeViaOwnerKey(service, publicBase, ownerKey);
    expect(consentHtml).toContain('class="hint"');
    expect(consentHtml.toLowerCase()).toContain("single configured owner email");
    expect(consentHtml.toLowerCase()).not.toContain("solo@example.com");

    const record = await store.verifyAccessToken(accessToken);
    expect(record?.email).toBe("solo@example.com");
  });

  it("attaches owner email when ownerEmails option has exactly 1 entry without Google OAuth", async () => {
    const store = new OAuthStore();
    const service = new OAuthService(publicBase, ownerKey, store, {
      ownerEmails: ["Only@Example.com"]
    });
    const { consentHtml, accessToken } = await authorizeViaOwnerKey(service, publicBase, ownerKey);
    expect(consentHtml).toContain('class="hint"');
    expect(consentHtml.toLowerCase()).not.toContain("only@example.com");

    const record = await store.verifyAccessToken(accessToken);
    expect(record?.email).toBe("only@example.com");
  });

  it("leaves email undefined when 2 owner emails are configured and warns on consent HTML", async () => {
    const store = new OAuthStore();
    const service = new OAuthService(publicBase, ownerKey, store, {
      googleAuth: {
        clientId: "gid",
        clientSecret: "gsecret",
        allowedEmails: ["alice@example.com", "bob@example.com"]
      }
    });
    const { consentHtml, accessToken } = await authorizeViaOwnerKey(service, publicBase, ownerKey);
    expect(consentHtml).toContain('class="hint"');
    expect(consentHtml.toLowerCase()).toContain("do not attach an account email");
    expect(consentHtml.toLowerCase()).not.toContain("alice@example.com");
    expect(consentHtml.toLowerCase()).not.toContain("bob@example.com");

    const record = await store.verifyAccessToken(accessToken);
    expect(record?.email).toBeUndefined();
  });

  it("leaves email undefined when no owner emails are configured", async () => {
    const store = new OAuthStore();
    const service = new OAuthService(publicBase, ownerKey, store);
    const { consentHtml, accessToken } = await authorizeViaOwnerKey(service, publicBase, ownerKey);
    expect(consentHtml).toContain('class="hint"');
    expect(consentHtml.toLowerCase()).toContain("no single owner email is configured");

    const record = await store.verifyAccessToken(accessToken);
    expect(record?.email).toBeUndefined();
  });
});

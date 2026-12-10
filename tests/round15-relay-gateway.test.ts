import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";
import { createGatewayHttpServer, verifyRuntimeKey } from "../src/gateway/main.js";
import {
  ClusterRelayStore,
  assertSafeRelayUrl,
  validateTelegramApiBaseUrl
} from "../src/supervisor/relay-store.js";
import {
  formatTelegramHtmlMessage,
  resolveRelayPlaceholders,
  type RelayManifest,
  type RelayRecord
} from "../src/shared/relay-types.js";
import {
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-r15-slice-a-"));
  tempDirs.push(dir);
  return dir;
}

async function listenEphemeral(server: http.Server): Promise<string> {
  openServers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  delete process.env.NOMSOD_RELAY_ALLOW_CUSTOM_TELEGRAM_API_BASE;
  delete process.env.NOMSOD_RELAY_ALLOW_LOOPBACK;
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Round 15 Slice A — Gateway /mcp runtime key auth (P0-1)", () => {
  it("verifyRuntimeKey rejects missing, empty, mismatched, or array headers and accepts exact match", () => {
    expect(verifyRuntimeKey(undefined, "secret-key")).toBe(false);
    expect(verifyRuntimeKey("", "secret-key")).toBe(false);
    expect(verifyRuntimeKey("secret-key", "")).toBe(false);
    expect(verifyRuntimeKey("wrong-key", "secret-key")).toBe(false);
    expect(verifyRuntimeKey(["secret-key"], "secret-key")).toBe(false);
    expect(verifyRuntimeKey("secret-key", "secret-key")).toBe(true);
  });

  it("returns 401 on /mcp without or with wrong x-nomsod-runtime-key and allows valid key", async () => {
    const handlerCalls: Array<{ email?: string; tokenKey?: string }> = [];
    const server = createGatewayHttpServer({
      controlKey: "super-secret-control-key-123",
      version: "1.0.0-test",
      mcpNodeHandler: (req, res) => {
        handlerCalls.push({
          email: String(req.headers["x-nomsod-account-email"] || ""),
          tokenKey: String(req.headers["x-nomsod-token-key"] || "")
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    const base = await listenEphemeral(server);

    // /health does not require runtime key
    const healthRes = await fetch(`${base}/health`);
    expect(healthRes.status).toBe(200);

    // Missing runtime key -> 401
    const noKeyRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "x-nomsod-account-email": "spoofed@example.com" }
    });
    expect(noKeyRes.status).toBe(401);
    expect(await noKeyRes.json()).toEqual({ error: "unauthorized" });

    // Wrong runtime key -> 401
    const badKeyRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "x-nomsod-runtime-key": "wrong-key",
        "x-nomsod-account-email": "spoofed@example.com"
      }
    });
    expect(badKeyRes.status).toBe(401);
    expect(await badKeyRes.json()).toEqual({ error: "unauthorized" });
    expect(handlerCalls).toHaveLength(0);

    // Valid runtime key -> 200
    const okRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "x-nomsod-runtime-key": "super-secret-control-key-123",
        "x-nomsod-account-email": "owner@example.com",
        "x-nomsod-token-key": "tok-1"
      }
    });
    expect(okRes.status).toBe(200);
    expect(handlerCalls).toEqual([{ email: "owner@example.com", tokenKey: "tok-1" }]);
  });

  it("returns 401 on /mcp if server controlKey is empty", async () => {
    const server = createGatewayHttpServer({
      controlKey: "",
      version: "1.0.0-test",
      mcpNodeHandler: (_req, res) => {
        res.writeHead(200);
        res.end("ok");
      }
    });
    const base = await listenEphemeral(server);
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "x-nomsod-runtime-key": "" }
    });
    expect(res.status).toBe(401);
  });
});

describe("Round 15 Slice A — Relay SSRF, redirect:error, and Telegram apiBaseUrl (P1-1)", () => {
  it("blocks loopback, metadata, link-local, CGNAT, 0.0.0.0, and Nomsod internal ports while allowing LAN RFC1918 webhooks", () => {
    const blocked = [
      "http://127.0.0.1:8080/hook",
      "http://localhost:8080/hook",
      "http://[::1]:8080/hook",
      "http://[::ffff:127.0.0.1]:8080/hook",
      "http://0.0.0.0:8080/hook",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata/v1",
      "http://[fe80::1]/hook",
      "http://[fc00::1]/hook",
      "http://100.64.0.5:8080/hook",
      "http://192.168.1.10:3220/mcp",
      "http://192.168.1.10:34122/internal"
    ];
    for (const url of blocked) {
      expect(() => assertSafeRelayUrl(url, "webhook"), `expected ${url} to be blocked`).toThrow();
    }

    // LAN RFC1918 webhooks on non-Nomsod ports remain allowed
    expect(() => assertSafeRelayUrl("http://192.168.1.50:8080/webhook", "webhook")).not.toThrow();
    expect(() => assertSafeRelayUrl("http://10.0.0.5:9000/hook", "webhook")).not.toThrow();
  });

  it("blocks DNS-resolved SSRF at save-time and post-${ENV_VAR} resolution, and passes redirect:error", async () => {
    const rootDir = createTempDir();
    const fetchInits: Array<RequestInit | undefined> = [];
    const mockFetch: typeof fetch = (async (_input: any, init?: RequestInit) => {
      fetchInits.push(init);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const lookupHost = async (hostname: string) => {
      if (hostname === "rebind.evil.test") return [{ address: "127.0.0.1", family: 4 }];
      if (hostname === "meta.evil.test") return [{ address: "169.254.169.254", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    };

    const store = new ClusterRelayStore({
      rootDir,
      nodeName: "UNDIE",
      fetchImpl: mockFetch,
      lookupHost
    });
    await store.initialize();

    // Save-time DNS SSRF check blocks hostname resolving to 127.0.0.1
    await expect(
      store.save({
        id: "hook-rebind",
        provider: "webhook",
        config: { url: "https://rebind.evil.test/hook" }
      })
    ).rejects.toThrow(/loopback/i);

    // Post-${ENV_VAR} resolution SSRF check blocks env-supplied metadata host
    await store.save({
      id: "hook-env",
      provider: "webhook",
      config: { url: "${DYNAMIC_HOOK_URL}" }
    });
    const envRes = await store.sendMessage(
      { relayId: "hook-env", text: "hi" },
      { DYNAMIC_HOOK_URL: "https://meta.evil.test/secret" }
    );
    expect(envRes.ok).toBe(false);
    expect(envRes.results[0]?.error).toMatch(/blocked internal\/metadata/i);

    // Valid webhook & Telegram pass redirect: "error"
    await store.save({
      id: "hook-ok",
      provider: "webhook",
      config: { url: "https://hooks.public.test/ok" }
    });
    await store.save({
      id: "tg-ok",
      provider: "telegram",
      config: { botToken: "${TG_TOK}", chatId: "12345" }
    });

    const hookRes = await store.sendMessage({ relayId: "hook-ok", text: "ok" });
    expect(hookRes.ok).toBe(true);
    const tgRes = await store.sendMessage(
      { relayId: "tg-ok", text: "ok" },
      { TG_TOK: "123456789:AAHTestTokenForRedirectCheck12345" }
    );
    expect(tgRes.ok).toBe(true);
    expect(fetchInits).toHaveLength(2);
    expect(fetchInits[0]?.redirect).toBe("error");
    expect(fetchInits[1]?.redirect).toBe("error");
  });

  it("restricts Telegram apiBaseUrl to https://api.telegram.org unless explicitly enabled", async () => {
    expect(validateTelegramApiBaseUrl("https://api.telegram.org")).toBe("https://api.telegram.org");
    expect(() => validateTelegramApiBaseUrl("https://evil.example.com")).toThrow(
      /Custom Telegram apiBaseUrl is not allowed/i
    );
    expect(() => validateTelegramApiBaseUrl("http://api.telegram.org")).toThrow(/must use https/i);

    process.env.NOMSOD_RELAY_ALLOW_CUSTOM_TELEGRAM_API_BASE = "true";
    expect(validateTelegramApiBaseUrl("https://proxy.example.com")).toBe("https://proxy.example.com");
    expect(() => validateTelegramApiBaseUrl("http://proxy.example.com")).toThrow(/must use https/i);
    expect(() => validateTelegramApiBaseUrl("https://127.0.0.1")).toThrow(/loopback/i);

    // Also enforced post-${ENV_VAR} resolution when disabled
    delete process.env.NOMSOD_RELAY_ALLOW_CUSTOM_TELEGRAM_API_BASE;
    const rootDir = createTempDir();
    const store = new ClusterRelayStore({
      rootDir,
      nodeName: "UNDIE",
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch
    });
    await store.initialize();
    await store.save({
      id: "tg-env-base",
      provider: "telegram",
      config: {
        botToken: "${TG_TOK}",
        chatId: "123",
        apiBaseUrl: "${TG_BASE}"
      }
    });
    const res = await store.sendMessage(
      { relayId: "tg-env-base", text: "hi" },
      {
        TG_TOK: "123456789:AAHTestTokenForBaseCheck1234567",
        TG_BASE: "https://attacker.example.com"
      }
    );
    expect(res.ok).toBe(false);
    expect(res.results[0]?.error).toMatch(/Custom Telegram apiBaseUrl is not allowed/i);
  });
});

describe("Round 15 Slice A — Complete Secret Redaction (P1-2)", () => {
  it("collects resolvedSecretValues from placeholders and redacts URL/header secrets from errors", async () => {
    const resolved = resolveRelayPlaceholders(
      { url: "https://hooks.example.test/p/${PATH_SEC}?k=${QUERY_SEC}" },
      {},
      { PATH_SEC: "psec_998877", QUERY_SEC: "qsec_4455" }
    );
    expect(resolved.resolvedSecretValues).toEqual(["psec_998877", "qsec_4455"]);

    const rootDir = createTempDir();
    const mockFetch: typeof fetch = (async (input: any, init?: RequestInit) => {
      const hdrs = (init?.headers || {}) as Record<string, string>;
      throw new Error(
        `Connection failed to ${String(input)} with auth=${hdrs.authorization} sig=${hdrs["x-custom-sign"]} pass=${hdrs["x-pass"]}`
      );
    }) as typeof fetch;

    const store = new ClusterRelayStore({ rootDir, nodeName: "UNDIE", fetchImpl: mockFetch });
    await store.initialize();

    await store.save({
      id: "hook-secret",
      provider: "webhook",
      config: { url: "https://hooks.example.test/${URL_SECRET}?token=${Q_SECRET}" },
      headers: {
        authorization: "Bearer ${BEARER_SEC}",
        "x-custom-sign": "${SIGN_SEC}",
        "x-pass": "${PASS_SEC}"
      }
    });

    const result = await store.sendMessage(
      { relayId: "hook-secret", text: "hello" },
      {
        URL_SECRET: "ultraSecretPath123",
        Q_SECRET: "queryTok999",
        BEARER_SEC: "bearerSecretABC",
        SIGN_SEC: "hmacSigXYZ",
        PASS_SEC: "pass1234"
      }
    );

    expect(result.ok).toBe(false);
    const errMsg = result.results[0]?.error || "";
    expect(errMsg).not.toContain("ultraSecretPath123");
    expect(errMsg).not.toContain("queryTok999");
    expect(errMsg).not.toContain("bearerSecretABC");
    expect(errMsg).not.toContain("hmacSigXYZ");
    expect(errMsg).not.toContain("pass1234");
    expect(errMsg).toContain("[REDACTED]");
  });
});

describe("Round 15 Slice A — Telegram HTML Safe Truncation (P2-1)", () => {
  it("truncates >4000-char messages safely with balanced tags, valid entities, and intact emoji", () => {
    const chunk = `🚀 <script>&"test"</script> สวัสดี 🎉 `;
    const hugeSummary = chunk.repeat(250);
    const html = formatTelegramHtmlMessage({
      event: "session.close",
      title: "Long <Report> & Summary",
      summary: hugeSummary,
      accountEmail: "owner@example.com",
      sessionId: "sess-trunc-1",
      conversationUrl: "https://gemini.google.com/app/xyz",
      dashboardUrl: "https://mcp.nomsod.net"
    });

    expect(html.length).toBeLessThanOrEqual(4000);
    expect(html).toContain("…(truncated)");

    // Balanced HTML tags
    const count = (re: RegExp) => (html.match(re) || []).length;
    expect(count(/<b>/g)).toBe(count(/<\/b>/g));
    expect(count(/<i>/g)).toBe(count(/<\/i>/g));
    expect(count(/<code>/g)).toBe(count(/<\/code>/g));
    expect(count(/<a\s/g)).toBe(count(/<\/a>/g));

    // No broken HTML entities (every & must be &amp;, &lt;, &gt;, or &quot;)
    const badAmp = html.match(/&(?!amp;|lt;|gt;|quot;)/g);
    expect(badAmp).toBeNull();

    // No lone UTF-16 surrogates
    for (let i = 0; i < html.length; i++) {
      const code = html.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = html.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
        i += 1;
      } else {
        expect(code < 0xdc00 || code > 0xdfff).toBe(true);
      }
    }
  });
});

describe("Round 15 Slice A — Headers Preservation, Bounded Reads & Sync Hardening (P1-3, P1-4, P2-2, P2-3)", () => {
  it("preserves existing headers when save() omits headers and clears when passed {}", async () => {
    const rootDir = createTempDir();
    const store = new ClusterRelayStore({
      rootDir,
      nodeName: "UNDIE",
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch
    });
    await store.initialize();

    await store.save({
      id: "hook-hdr",
      provider: "webhook",
      config: { url: "https://hooks.example.test/a" },
      headers: { "x-api-token": "${HOOK_TOK}" }
    });

    // Update config without specifying headers -> preserved
    const updated = await store.save({
      id: "hook-hdr",
      provider: "webhook",
      config: { url: "https://hooks.example.test/b" }
    });
    expect(updated.record.headers).toEqual({ "x-api-token": "${HOOK_TOK}" });

    // Explicitly pass {} -> cleared
    const cleared = await store.save({
      id: "hook-hdr",
      provider: "webhook",
      config: { url: "https://hooks.example.test/b" },
      headers: {}
    });
    expect(cleared.record.headers).toBeUndefined();
  });

  it("cancels response body on 2xx webhook and bounds error response reads to 64 KiB", async () => {
    const rootDir = createTempDir();
    let cancelCalled = false;
    let mode: "ok" | "err" = "ok";

    const mockFetch: typeof fetch = (async () => {
      if (mode === "ok") {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("ok-body"));
          },
          cancel() {
            cancelCalled = true;
          }
        });
        return new Response(stream, { status: 200 });
      }
      // Large 200 KiB error stream
      let chunksEmitted = 0;
      const hugeStream = new ReadableStream({
        pull(controller) {
          chunksEmitted += 1;
          if (chunksEmitted > 25) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(8192).fill(65)); // 8 KiB of 'A'
        },
        cancel() {
          cancelCalled = true;
        }
      });
      return new Response(hugeStream, { status: 500 });
    }) as typeof fetch;

    const store = new ClusterRelayStore({ rootDir, nodeName: "UNDIE", fetchImpl: mockFetch });
    await store.initialize();
    await store.save({
      id: "hook-stream",
      provider: "webhook",
      config: { url: "https://hooks.example.test/stream" }
    });

    const okRes = await store.sendMessage({ relayId: "hook-stream", text: "hi" });
    expect(okRes.ok).toBe(true);
    expect(cancelCalled).toBe(true);

    cancelCalled = false;
    mode = "err";
    const errRes = await store.sendMessage({ relayId: "hook-stream", text: "hi" });
    expect(errRes.ok).toBe(false);
    expect(cancelCalled).toBe(true);
    expect(errRes.results[0]?.error).toMatch(/Webhook HTTP 500/);
  });

  it("enforces monotonic timestamps on save(), setEnabled(), and delete()", async () => {
    const rootDir = createTempDir();
    const frozenNow = 1_700_000_000_000;
    const store = new ClusterRelayStore({
      rootDir,
      nodeName: "UNDIE",
      now: () => frozenNow,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch
    });
    await store.initialize();

    const s1 = await store.save({
      id: "mono-1",
      provider: "webhook",
      config: { url: "https://hooks.example.test/1" }
    });
    const s2 = await store.save({
      id: "mono-1",
      provider: "webhook",
      config: { url: "https://hooks.example.test/2" }
    });
    const s3 = await store.setEnabled("mono-1", false);
    await store.delete("mono-1");

    expect(s1.record.updatedAtMs).toBe(frozenNow);
    expect(s2.record.updatedAtMs).toBe(frozenNow + 1);
    expect(s3.record.updatedAtMs).toBe(frozenNow + 2);

    const manifest = JSON.parse(
      readFileSync(path.join(store.getStoreDir(), ".relays-manifest.json"), "utf8")
    ) as RelayManifest;
    expect(manifest.entries["mono-1"]?.deleted).toBe(true);
    expect(manifest.entries["mono-1"]?.updatedAtMs).toBe(frozenNow + 3);
  });

  it("guards against sync TOCTOU, skips expired remote tombstones, and enforces MAX_RELAYS on incoming sync", async () => {
    const clusterId = "cluster-r15";
    const clusterKey = "k".repeat(64);
    const nowMs = Date.now();
    const expiredTs = nowMs - 40 * 24 * 60 * 60 * 1000; // 40 days ago (> 30d retention)

    const remoteRecord: RelayRecord = {
      version: 1,
      id: "r-race",
      name: "Remote Older",
      description: "",
      provider: "webhook",
      enabled: true,
      events: ["session.close"],
      config: { url: "https://hooks.example.test/remote", method: "POST" },
      tags: [],
      originNode: "PEER",
      createdAtMs: nowMs - 5000,
      updatedAtMs: nowMs - 2000
    };
    const remoteRecordRaw = `${JSON.stringify(remoteRecord, null, 2)}\n`;
    const remoteRecordSha = sha256Utf8(remoteRecordRaw);

    const overflowRecord: RelayRecord = {
      ...remoteRecord,
      id: "r-overflow",
      name: "Overflow 51st",
      updatedAtMs: nowMs - 1000
    };
    const overflowRaw = `${JSON.stringify(overflowRecord, null, 2)}\n`;
    const overflowSha = sha256Utf8(overflowRaw);

    let onFileFetchStarted: (() => Promise<void>) | undefined;
    let currentManifest: RelayManifest = {
      version: 1,
      nodeName: "PEER",
      updatedAtMs: nowMs,
      entries: {
        "r-race": {
          id: "r-race",
          sha256: remoteRecordSha,
          bytes: Buffer.byteLength(remoteRecordRaw, "utf8"),
          updatedAtMs: nowMs - 2000,
          originNode: "PEER"
        },
        "r-expired-tombstone": {
          id: "r-expired-tombstone",
          sha256: "",
          bytes: 0,
          updatedAtMs: expiredTs,
          originNode: "PEER",
          deleted: true
        }
      }
    };

    const peerServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host}`);
      const auth = verifyPeerAuthRequest(req, url.pathname + url.search, clusterId, clusterKey);
      if (!auth.ok) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      const sendSigned = (body: string) => {
        const sig = signPeerResponse(clusterId, clusterKey, auth.reqNonce, 200, body);
        res.writeHead(200, { "content-type": "application/json", "x-nomsod-peer-sig": sig });
        res.end(body);
      };
      if (url.pathname === "/internal/relays/manifest") {
        sendSigned(JSON.stringify(currentManifest));
        return;
      }
      if (url.pathname === "/internal/relays/file") {
        const id = url.searchParams.get("id");
        if (id === "r-race") {
          if (onFileFetchStarted) await onFileFetchStarted();
          sendSigned(remoteRecordRaw);
          return;
        }
        if (id === "r-overflow") {
          sendSigned(overflowRaw);
          return;
        }
      }
      res.writeHead(404);
      res.end("not_found");
    });

    const peerBase = await listenEphemeral(peerServer);
    const rootDir = createTempDir();
    const store = new ClusterRelayStore({
      rootDir,
      nodeName: "UNDIE",
      clusterId,
      clusterKey,
      now: () => nowMs,
      resolvePeers: async () => [peerBase],
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch
    });
    await store.initialize();

    // During file fetch for r-race, local node writes a newer version of r-race (TOCTOU test)
    onFileFetchStarted = async () => {
      await store.save({
        id: "r-race",
        name: "Local Newer",
        provider: "webhook",
        config: { url: "https://hooks.example.test/local-newer" }
      });
    };

    await store.syncWithPeers();

    // Local newer record must NOT be clobbered by older remote record
    const rec = await store.get("r-race");
    expect(rec?.name).toBe("Local Newer");
    expect(rec?.config.url).toBe("https://hooks.example.test/local-newer");

    // Expired remote tombstone must NOT be persisted in local manifest
    const manifestAfter = JSON.parse(
      readFileSync(path.join(store.getStoreDir(), ".relays-manifest.json"), "utf8")
    ) as RelayManifest;
    expect(manifestAfter.entries["r-expired-tombstone"]).toBeUndefined();

    // Fill local store to 50 active relays and verify 51st synced relay is rejected by MAX_RELAYS
    for (let i = 1; i <= 49; i++) {
      await store.save({
        id: `fill-${i}`,
        provider: "webhook",
        config: { url: `https://hooks.example.test/fill/${i}` }
      });
    }
    expect((await store.list()).length).toBe(50);

    onFileFetchStarted = undefined;
    currentManifest = {
      version: 1,
      nodeName: "PEER",
      updatedAtMs: nowMs,
      entries: {
        "r-overflow": {
          id: "r-overflow",
          sha256: overflowSha,
          bytes: Buffer.byteLength(overflowRaw, "utf8"),
          updatedAtMs: nowMs - 1000,
          originNode: "PEER"
        }
      }
    };

    await store.syncWithPeers();
    expect(await store.get("r-overflow")).toBeNull();
    expect((await store.list()).length).toBe(50);

    await store.stop();
  }, 15_000);
});

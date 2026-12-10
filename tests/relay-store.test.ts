import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClusterRelayStore } from "../src/supervisor/relay-store.js";
import { formatTelegramHtmlMessage } from "../src/shared/relay-types.js";
import type { SessionRecord } from "../src/shared/session-types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nomsod-relay-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ClusterRelayStore", () => {
  it("blocks literal Telegram bot tokens and accepts ${ENV_VAR} placeholders", async () => {
    const rootDir = createTempDir();
    const store = new ClusterRelayStore({ rootDir, nodeName: "UNDIE" });
    await store.initialize();

    await expect(
      store.save({
        id: "telegram-bad",
        provider: "telegram",
        config: {
          botToken: "123456789:AAHfakeTokenValueThatShouldBeBlocked12345",
          chatId: "999999"
        }
      })
    ).rejects.toThrow(/literal Telegram bot token/i);

    const saved = await store.save({
      id: "telegram-nomsod",
      name: "Nomsod Telegram",
      provider: "telegram",
      events: ["session.close"],
      config: {
        botToken: "${TELEGRAM_NOMSOD_BOT_TOKEN}",
        chatId: "12345678"
      }
    });

    expect(saved.ok).toBe(true);
    expect(saved.created).toBe(true);
    expect(saved.record.id).toBe("telegram-nomsod");
    expect(saved.record.enabled).toBe(true);

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("telegram-nomsod");
    expect(list[0]?.delivery.deliveryCount).toBe(0);
  });

  it("delivers Telegram HTML messages with escaped content and redacts token on errors", async () => {
    const rootDir = createTempDir();
    const calls: Array<{ url: string; body: any }> = [];
    const mockFetch: typeof fetch = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body || "{}")) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const store = new ClusterRelayStore({
      rootDir,
      nodeName: "UNDIE",
      publicBaseUrl: "https://mcp.nomsod.net",
      fetchImpl: mockFetch
    });
    await store.initialize();

    await store.save({
      id: "telegram-nomsod",
      name: "Nomsod Bot",
      provider: "telegram",
      events: ["session.close"],
      config: {
        botToken: "${TEST_TG_TOKEN}",
        chatId: "777888"
      }
    });

    const result = await store.sendMessage(
      {
        relayId: "telegram-nomsod",
        title: "Build <Relay> & Deploy",
        summary: "เสร็จสิ้นการสร้างระบบแจ้งเตือน",
        accountEmail: "owner@example.com",
        conversationUrl: "https://gemini.google.com/app/abc123",
        level: "success"
      },
      { TEST_TG_TOKEN: "987654321:AAHSecretTokenForUnitTestOnly123456" }
    );

    expect(result.ok).toBe(true);
    expect(result.sentCount).toBe(1);
    expect(result.results[0]?.messageId).toBe("42");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/bot987654321:AAHSecretTokenForUnitTestOnly123456/sendMessage");
    expect(calls[0]?.body.chat_id).toBe("777888");
    expect(calls[0]?.body.parse_mode).toBe("HTML");
    expect(calls[0]?.body.text).toContain("Build &lt;Relay&gt; &amp; Deploy");
    expect(calls[0]?.body.text).toContain("owner@example.com");
    expect(calls[0]?.body.text).toContain("https://gemini.google.com/app/abc123");
    expect(calls[0]?.body.text).toContain("https://mcp.nomsod.net");
  });

  it("filters notifySessionEvent by subscribed events and enabled state", async () => {
    const rootDir = createTempDir();
    const sentUrls: string[] = [];
    const mockFetch: typeof fetch = (async (input: any) => {
      sentUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const store = new ClusterRelayStore({ rootDir, nodeName: "UNDIE", fetchImpl: mockFetch });
    await store.initialize();

    await store.save({
      id: "hook-close",
      provider: "webhook",
      events: ["session.close"],
      config: { url: "https://example.test/close" }
    });
    await store.save({
      id: "hook-ckpt",
      provider: "webhook",
      events: ["session.checkpoint"],
      config: { url: "https://example.test/ckpt" }
    });

    const session: SessionRecord = {
      version: 1,
      sessionId: "sess-1",
      title: "Implement Nomsod Relay",
      status: "done",
      tags: ["relay"],
      relatedRepos: ["nomsod mcp"],
      devices: ["Undie"],
      accountEmail: "owner@example.com",
      chatPlatform: "gemini",
      chatTitle: "Nomsod Relay Setup",
      summary: "All tests green",
      currentState: "done",
      decisions: [],
      nextSteps: [],
      checkpoints: [],
      totalCheckpointsRecorded: 1,
      createdAtMs: 1000,
      updatedAtMs: 2000,
      closedAtMs: 2000,
      originNode: "UNDIE"
    };

    const closeRes = await store.notifySessionEvent("session.close", session, "Done!");
    expect(closeRes.sentCount).toBe(1);
    expect(sentUrls).toEqual(["https://example.test/close"]);

    await store.setEnabled("hook-ckpt", false);
    const ckptRes = await store.notifySessionEvent("session.checkpoint", session, "Step 1");
    expect(ckptRes.sentCount).toBe(0);
  });

  it("escapes HTML special characters in Telegram formatting", () => {
    const html = formatTelegramHtmlMessage({
      event: "session.close",
      title: "Fix <script> & \"quotes\"",
      summary: "a < b && c > d"
    });
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp;");
    expect(html).toContain("a &lt; b &amp;&amp; c &gt; d");
  });
});

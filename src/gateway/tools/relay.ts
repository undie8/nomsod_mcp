import { z } from "zod";
import { getMcpRequestContext } from "../request-context.js";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerRelayTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations
  } = ctx;

  server.registerTool(
    "list_relays",
    securedToolConfig(
      {
        title: "List Nomsod Relay notification channels",
        description:
          "List all cluster-synced Nomsod Relay channels (Telegram, Webhook, etc.) with their enabled status, subscribed events (session.close, session.checkpoint), and latest delivery status.",
        inputSchema: z.object({})
      },
      readOnlyAnnotations
    ),
    async () => {
      if (!hub.listRelays) {
        throw new Error("Nomsod Relay service is not available on this gateway.");
      }
      return textResult(await hub.listRelays());
    }
  );

  server.registerTool(
    "manage_relay",
    securedToolConfig(
      {
        title: "Manage Nomsod Relay channels",
        description:
          "Create/update (save), enable, disable, delete, or test a cluster-synced Nomsod Relay channel (Telegram or Webhook). Never pass literal bot tokens or API secrets — store them in Encrypted Cluster Secrets and reference them via ${ENV_VAR} placeholders.",
        inputSchema: z.object({
          action: z.enum(["save", "enable", "disable", "delete", "test"]).describe("Relay management operation to perform."),
          id: z.string().min(1).max(64).describe("Unique relay channel identifier (1-64 chars)."),
          name: z.string().max(120).optional().describe("Human-readable channel display name (max 120 chars)."),
          description: z.string().max(400).optional().describe("Optional channel description (max 400 chars)."),
          provider: z.enum(["telegram", "webhook"]).optional().describe("Delivery provider (required when action='save')."),
          enabled: z.boolean().optional().describe("Whether the channel is active for event delivery."),
          events: z.array(z.enum(["session.close", "session.checkpoint", "manual"])).max(10).optional().describe("Subscribed lifecycle events (max 10)."),
          config: z.record(z.string(), z.string().max(1024)).optional().describe("Provider key-value settings using ${ENV_VAR} secret placeholders."),
          headers: z.record(z.string(), z.string().max(1024)).optional().describe("Custom HTTP headers for webhook delivery using ${ENV_VAR} placeholders."),
          tags: z.array(z.string().max(40)).max(12).optional().describe("Optional organization tags (max 12 tags, 40 chars each).")
        })
      },
      destructiveAnnotations
    ),
    async params => {
      const reqCtx = getMcpRequestContext();
      if (params.action === "save") {
        if (!hub.saveRelay) {
          throw new Error("Nomsod Relay service is not available on this gateway.");
        }
        if (!params.provider) {
          throw new Error("provider ('telegram' or 'webhook') is required when action is 'save'.");
        }
        return textResult(
          await hub.saveRelay({
            id: params.id,
            name: params.name,
            description: params.description,
            provider: params.provider,
            enabled: params.enabled,
            events: params.events,
            config: params.config,
            headers: params.headers,
            tags: params.tags
          })
        );
      }
      if (params.action === "enable" || params.action === "disable") {
        if (!hub.setRelayEnabled) {
          throw new Error("Nomsod Relay service is not available on this gateway.");
        }
        return textResult(
          await hub.setRelayEnabled({ id: params.id, enabled: params.action === "enable" })
        );
      }
      if (params.action === "delete") {
        if (!hub.deleteRelay) {
          throw new Error("Nomsod Relay service is not available on this gateway.");
        }
        return textResult(await hub.deleteRelay({ id: params.id }));
      }
      if (!hub.testRelay) {
        throw new Error("Nomsod Relay service is not available on this gateway.");
      }
      return textResult(
        await hub.testRelay({ id: params.id, accountEmail: reqCtx?.accountEmail })
      );
    }
  );

  server.registerTool(
    "send_relay_message",
    securedToolConfig(
      {
        title: "Send a notification via Nomsod Relay",
        description:
          "Send a notification or task summary message to a specific Nomsod Relay channel (or all enabled channels when relayId is omitted), optionally including a short summary, chat link, sessionId, and account email.",
        inputSchema: z.object({
          relayId: z.string().min(1).max(64).optional().describe("Target relay channel ID; omit to broadcast to all enabled channels."),
          title: z.string().min(1).max(200).optional().describe("Notification heading (max 200 chars; provide title, summary, or text)."),
          summary: z.string().min(1).max(4000).optional().describe("Short task summary body (max 4000 chars)."),
          text: z.string().min(1).max(4000).optional().describe("Full notification body text (max 4000 chars)."),
          level: z.enum(["info", "success", "warn", "error"]).optional().describe("Notification severity level (default 'info')."),
          sessionId: z.string().min(1).max(96).optional().describe("Optional related work session ID (max 96 chars)."),
          accountEmail: z.string().min(1).max(254).optional().describe("Sender account email (auto-filled from OAuth identity when omitted)."),
          chatPlatform: z.string().min(1).max(64).optional().describe("Originating chat platform (e.g. gemini, claude, chatgpt, codex)."),
          chatTitle: z.string().min(1).max(200).optional().describe("Originating chat/thread title (max 200 chars)."),
          conversationUrl: z.string().min(1).max(512).optional().describe("Optional https:// link to the originating conversation (max 512 chars)."),
          devices: z.array(z.string().max(64)).max(12).optional().describe("Optional list of involved device names/IDs (max 12)."),
          timeoutMs: z.number().int().min(1000).max(60000).optional().describe("Delivery HTTP timeout in milliseconds (1000-60000).")
        })
      },
      writeAnnotations
    ),
    async params => {
      if (!hub.sendRelayMessage) {
        throw new Error("Nomsod Relay service is not available on this gateway.");
      }
      if (!params.summary && !params.text && !params.title) {
        throw new Error("Provide at least one of title, summary, or text.");
      }
      const reqCtx = getMcpRequestContext();
      return textResult(
        await hub.sendRelayMessage({
          ...params,
          accountEmail: params.accountEmail ?? reqCtx?.accountEmail
        })
      );
    }
  );
}

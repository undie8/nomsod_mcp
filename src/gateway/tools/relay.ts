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
          action: z.enum(["save", "enable", "disable", "delete", "test"]),
          id: z.string().min(1).max(64),
          name: z.string().max(120).optional(),
          description: z.string().max(400).optional(),
          provider: z.enum(["telegram", "webhook"]).optional(),
          enabled: z.boolean().optional(),
          events: z.array(z.enum(["session.close", "session.checkpoint", "manual"])).max(10).optional(),
          config: z.record(z.string(), z.string().max(1024)).optional(),
          headers: z.record(z.string(), z.string().max(1024)).optional(),
          tags: z.array(z.string().max(40)).max(12).optional()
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
          relayId: z.string().min(1).max(64).optional(),
          title: z.string().min(1).max(200).optional(),
          summary: z.string().min(1).max(4000).optional(),
          text: z.string().min(1).max(4000).optional(),
          level: z.enum(["info", "success", "warn", "error"]).optional(),
          sessionId: z.string().min(1).max(96).optional(),
          accountEmail: z.string().min(1).max(254).optional(),
          chatPlatform: z.string().min(1).max(64).optional(),
          chatTitle: z.string().min(1).max(200).optional(),
          conversationUrl: z.string().min(1).max(512).optional(),
          devices: z.array(z.string().max(64)).max(12).optional(),
          timeoutMs: z.number().int().min(1000).max(60000).optional()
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

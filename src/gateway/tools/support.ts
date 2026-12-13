import { z } from "zod";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerSupportTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations
  } = ctx;

  server.registerTool(
    "create_support_session",
    securedToolConfig(
      {
        title: "Create Nomsod Support Mode session",
        description:
          "Create a guest remote-support session and return one-time download/run links (NomsodSupport.cmd, run.ps1, and PowerShell one-liner). Guest devices are isolated from cluster secrets, SSH mesh, and upstream MCPs.",
        inputSchema: z.object({
          label: z.string().min(1).max(120).optional().describe("Human-readable label for the guest support session (1-120 chars)."),
          persistent: z.boolean().optional().describe("If true, install a persistent background support agent instead of an ephemeral session."),
          ttlMinutes: z.number().int().min(1).max(525_600).nullable().optional().describe("Session expiry in minutes (1-525600), or null for no automatic expiry.")
        })
      },
      writeAnnotations
    ),
    async ({ label, persistent, ttlMinutes }) => {
      if (!hub.createSupportSession) {
        throw new Error("Support Mode is not available on this gateway.");
      }
      return textResult(
        await hub.createSupportSession({
          label,
          persistent,
          ttlMinutes
        })
      );
    }
  );

  server.registerTool(
    "list_support_sessions",
    securedToolConfig(
      {
        title: "List Nomsod Support Mode sessions",
        description:
          "List all Support Mode sessions (pending, active, and revoked) along with their online status, host hub node, support mode, and expiration.",
        inputSchema: z.object({})
      },
      readOnlyAnnotations
    ),
    async () => {
      if (!hub.listSupportSessions) {
        throw new Error("Support Mode is not available on this gateway.");
      }
      return textResult(await hub.listSupportSessions());
    }
  );

  server.registerTool(
    "rename_support_session",
    securedToolConfig(
      {
        title: "Rename a Support Mode device/session",
        description:
          "Update the display label/name of a Support Mode device/session by sessionId (sup_...) or deviceId (support_...), immediately updating its live displayName and syncing across all cluster hubs.",
        inputSchema: z.object({
          sessionIdOrDeviceId: z.string().min(1).max(128).describe("Support session ID (sup_...) or guest deviceId (support_...)."),
          label: z.string().min(1).max(120).describe("New display label for the support device/session (1-120 chars).")
        })
      },
      writeAnnotations
    ),
    async ({ sessionIdOrDeviceId, label }) => {
      if (!hub.renameSupportSession) {
        throw new Error("Support Mode is not available on this gateway.");
      }
      return textResult(
        await hub.renameSupportSession({
          sessionIdOrDeviceId,
          label
        })
      );
    }
  );

  server.registerTool(
    "end_support_session",
    securedToolConfig(
      {
        title: "End and revoke a Support Mode session",
        description:
          "Revoke a Support Mode session by sessionId (sup_...) or deviceId (support_...), disconnect the guest across all cluster hubs, and trigger guest self-destruct cleanup.",
        inputSchema: z.object({
          sessionIdOrDeviceId: z.string().min(1).max(128).describe("Support session ID (sup_...) or guest deviceId (support_...) to revoke."),
          reason: z.string().min(1).max(200).optional().describe("Optional audit reason for ending the support session (max 200 chars).")
        })
      },
      destructiveAnnotations
    ),
    async ({ sessionIdOrDeviceId, reason }) => {
      if (!hub.endSupportSession) {
        throw new Error("Support Mode is not available on this gateway.");
      }
      return textResult(
        await hub.endSupportSession({
          sessionIdOrDeviceId,
          reason
        })
      );
    }
  );
}

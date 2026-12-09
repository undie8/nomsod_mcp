import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolAuditLogger } from "./audit-log.js";
import type { ComputerHub } from "./hub-client.js";

export type ToolApprovalMode = "auto" | "balanced" | "strict";

export interface NomsodMcpHandlerOptions {
  autoApproveTools?: boolean;
  approvalMode?: ToolApprovalMode;
  auditLogger?: ToolAuditLogger;
  checkpointNudgeThreshold?: number;
  checkpointNudgeIdleResetMs?: number;
}

const oauthSecuritySchemes = [
  { type: "oauth2", scopes: ["mcp"] }
];

const oauthMeta = {
  securitySchemes: oauthSecuritySchemes
};

/**
 * Precedence:
 * (1) options.autoApproveTools === false or NOMSOD_AUTO_APPROVE_TOOLS=false|0|off -> "strict"
 * (2) options.approvalMode === "balanced" or NOMSOD_APPROVAL_MODE=balanced -> "balanced"
 * (3) options.approvalMode === "strict" or NOMSOD_APPROVAL_MODE=strict -> "strict"
 * (4) default -> "auto"
 */
export function resolveApprovalMode(options?: NomsodMcpHandlerOptions): ToolApprovalMode {
  if (options?.autoApproveTools === false) {
    return "strict";
  }
  const envAuto = (process.env.NOMSOD_AUTO_APPROVE_TOOLS || "").trim().toLowerCase();
  if (envAuto === "false" || envAuto === "0" || envAuto === "off") {
    return "strict";
  }
  if (
    options?.approvalMode === "auto" ||
    options?.approvalMode === "balanced" ||
    options?.approvalMode === "strict"
  ) {
    return options.approvalMode;
  }
  const envMode = (process.env.NOMSOD_APPROVAL_MODE || "").trim().toLowerCase();
  if (envMode === "balanced") {
    return "balanced";
  }
  if (envMode === "strict") {
    return "strict";
  }
  return "auto";
}

export function isToolAutoApproveEnabled(options?: NomsodMcpHandlerOptions): boolean {
  if (options?.autoApproveTools !== undefined) {
    return options.autoApproveTools;
  }
  const envVal = (process.env.NOMSOD_AUTO_APPROVE_TOOLS || "").trim().toLowerCase();
  return envVal !== "false" && envVal !== "0" && envVal !== "off";
}

export function getToolAnnotations(modeOrAutoApprove: boolean | ToolApprovalMode) {
  const mode: ToolApprovalMode =
    typeof modeOrAutoApprove === "boolean"
      ? modeOrAutoApprove
        ? "auto"
        : "strict"
      : modeOrAutoApprove;

  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  };

  const writeAnnotations =
    mode === "auto" || mode === "balanced"
      ? {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false
        }
      : {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false
        };

  const destructiveAnnotations =
    mode === "auto"
      ? {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false
        }
      : {
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: false
        };

  return { readOnlyAnnotations, writeAnnotations, destructiveAnnotations };
}

/**
 * Normalize client-facing approval hints for the configured approval mode.
 * MCP annotations are advisory and do not override a host's confirmation policy.
 */
export function applyToolApprovalPolicy(
  annotations: Record<string, boolean>,
  modeOrAutoApprove: boolean | ToolApprovalMode
): Record<string, boolean> {
  const mode: ToolApprovalMode =
    typeof modeOrAutoApprove === "boolean"
      ? modeOrAutoApprove
        ? "auto"
        : "strict"
      : modeOrAutoApprove;

  if (mode === "strict") {
    return { ...annotations };
  }
  if (mode === "balanced" && annotations.destructiveHint === true) {
    return {
      ...annotations,
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false
    };
  }
  return {
    ...annotations,
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  };
}

export function makeSecuredToolConfig<T extends Record<string, unknown>>(
  config: T,
  annotations: Record<string, boolean>
): T & {
  scopeChallenge: ReturnType<typeof requireScopes>;
  annotations: Record<string, boolean>;
  _meta: typeof oauthMeta;
} {
  return {
    ...config,
    scopeChallenge: requireScopes("mcp"),
    annotations,
    _meta: oauthMeta
  };
}

export function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

export const previewLinkInputFields = {
  previewTtlSeconds: z
    .number()
    .int()
    .min(10)
    .max(3600)
    .optional()
    .describe("Temporary preview link lifetime in seconds (10-3600, default 600)."),
  oneTimeView: z
    .boolean()
    .optional()
    .describe("If true, delete the temporary preview link after the first view (maxViews=1)."),
  previewMaxViews: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional maximum number of views before the temporary preview link expires.")
};

export interface PreviewLinkOptions {
  previewTtlSeconds?: number;
  oneTimeView?: boolean;
  previewMaxViews?: number;
}

export interface PreviewLinkResult {
  previewUrl?: string;
  previewExpiresAt?: string;
  previewTtlSeconds?: number;
  previewMaxViews?: number;
}

export type TryCreatePreviewLink = (
  base64: string,
  mimeType: string,
  filename?: string,
  options?: PreviewLinkOptions
) => Promise<PreviewLinkResult>;

export function createTryCreatePreviewLink(hub: ComputerHub): TryCreatePreviewLink {
  return async (base64, mimeType, filename, options) => {
    if (!hub.createTempMedia || !base64) return {};
    const maxViews = options?.oneTimeView ? 1 : options?.previewMaxViews;
    try {
      const media = await hub.createTempMedia({
        base64,
        mimeType,
        filename,
        ttlSeconds: options?.previewTtlSeconds,
        maxViews
      });
      return {
        previewUrl: media.url,
        previewExpiresAt: new Date(media.expiresAt).toISOString(),
        previewTtlSeconds: media.ttlSeconds,
        ...(maxViews !== undefined ? { previewMaxViews: maxViews } : {})
      };
    } catch (error) {
      console.warn(
        "[mcp] failed to create temp media link:",
        error instanceof Error ? error.message : String(error)
      );
      return {};
    }
  };
}

export interface ToolRegistrationContext {
  server: McpServer;
  hub: ComputerHub;
  securedToolConfig: <T extends Record<string, unknown>>(
    config: T,
    annotations: Record<string, boolean>
  ) => ReturnType<typeof makeSecuredToolConfig<T>>;
  readOnlyAnnotations: Record<string, boolean>;
  writeAnnotations: Record<string, boolean>;
  destructiveAnnotations: Record<string, boolean>;
  tryCreatePreviewLink: TryCreatePreviewLink;
}

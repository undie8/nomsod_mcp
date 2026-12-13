import { z } from "zod";
import {
  MINI_ACCESS_MODES,
  MINI_CLUSTER_ID_HEX_RE,
  MINI_SURFACES,
  MINI_USER_ID_RE
} from "./mini-types.js";

export const MINI_CONTAINMENT_RPC_OPS = [
  "mini.admin.list_users",
  "mini.admin.get_user",
  "mini.admin.list_clusters",
  "mini.admin.create_user_invite",
  "mini.admin.set_user_status",
  "mini.admin.reset_user_sub",
  "mini.admin.create_cluster",
  "mini.admin.set_cluster_status",
  "mini.admin.set_cluster_quotas",
  "mini.admin.revoke_device"
] as const;

export const MINI_DOWNGRADE_ACCESS_MODE_OP = "mini.admin.set_cluster_access_mode" as const;

export const MINI_ACCESS_MODE_GATED_RPC_OPS = [
  "mini.admin.create_enroll_token",
  "mini.admin.create_export_ticket",
  "mini.admin.cluster_overview",
  "mini.admin.cluster_get_session",
  "mini.admin.cluster_set_session_status",
  "mini.admin.cluster_get_memory",
  "mini.admin.cluster_get_policy",
  "mini.admin.cluster_get_skill",
  "mini.admin.cluster_list_backups",
  "mini.admin.cluster_list_activity",
  "mini.admin.cluster_toggle_upstream",
  "mini.admin.cluster_toggle_relay",
  "mini.admin.cluster_test_relay"
] as const;

export const MINI_FEDERATION_RPC_OPS = [
  "mini.list_clusters",
  "mini.list_devices",
  "mini.invoke"
] as const;

export const MINI_ALL_ADMIN_RPC_OPS = [
  ...MINI_CONTAINMENT_RPC_OPS,
  MINI_DOWNGRADE_ACCESS_MODE_OP,
  ...MINI_ACCESS_MODE_GATED_RPC_OPS,
  ...MINI_FEDERATION_RPC_OPS
] as const;

export type MiniContainmentRpcOp = (typeof MINI_CONTAINMENT_RPC_OPS)[number];
export type MiniAccessModeGatedRpcOp = (typeof MINI_ACCESS_MODE_GATED_RPC_OPS)[number];
export type MiniFederationRpcOp = (typeof MINI_FEDERATION_RPC_OPS)[number];
export type MiniAdminRpcOp = (typeof MINI_ALL_ADMIN_RPC_OPS)[number];

export const MINI_ADMIN_RPC_MAX_BODY_BYTES = 1_048_576;
export const MINI_ADMIN_RPC_MAX_SKEW_MS = 30_000;
export const MINI_ADMIN_RPC_NONCE_TTL_MS = 120_000;
export const MINI_ADMIN_RPC_MAX_TIMEOUT_MS = 85_000;

export const MINI_ADMIN_RPC_HEADERS = {
  KEY_ID: "x-nomsod-admin-key-id",
  TIMESTAMP: "x-nomsod-admin-ts",
  NONCE: "x-nomsod-admin-nonce",
  SIGNATURE: "x-nomsod-admin-sig"
} as const;

export function buildAdminRpcCanonicalRequest(parts: {
  method: string;
  path: string;
  host: string;
  keyId: string;
  ts: string;
  nonce: string;
  rawBodySha256Hex: string;
}): string {
  return [
    "NOMSOD-ADMIN-RPC-REQ-V1",
    parts.method.toUpperCase(),
    parts.path,
    parts.host.toLowerCase(),
    parts.keyId,
    parts.ts,
    parts.nonce,
    parts.rawBodySha256Hex.toLowerCase()
  ].join("\n");
}

export function buildAdminRpcCanonicalResponse(parts: {
  keyId: string;
  ts: string;
  reqNonce: string;
  payloadSha256Hex: string;
}): string {
  return [
    "NOMSOD-ADMIN-RPC-RESP-V1",
    parts.keyId,
    parts.ts,
    parts.reqNonce,
    parts.payloadSha256Hex.toLowerCase()
  ].join("\n");
}

export const MiniAdminRpcRequestEnvelopeSchema = z
  .object({
    op: z.enum(MINI_ALL_ADMIN_RPC_OPS),
    claimedActorEmail: z.string().min(3).max(320),
    params: z.record(z.string(), z.unknown())
  })
  .strict();

export type MiniAdminRpcRequestEnvelope = z.infer<typeof MiniAdminRpcRequestEnvelopeSchema>;

export const MiniExportTicketResultSchema = z
  .object({
    ticketId: z.string().min(32).max(128),
    downloadPath: z.string().startsWith("/admin-rpc/exports/"),
    filename: z.string().min(1).max(128),
    expiresAtMs: z.number().int().positive()
  })
  .strict();

export type MiniExportTicketResult = z.infer<typeof MiniExportTicketResultSchema>;

export const MiniEnrollBootstrapResultSchema = z
  .object({
    clusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE),
    innerDeviceId: z.string().min(1).max(64),
    wireDeviceId: z.string().min(1).max(96),
    deviceToken: z.string().startsWith("nmd_"),
    gatewayUrl: z.string().startsWith("wss://"),
    accessMode: z.enum(MINI_ACCESS_MODES),
    minAgentVersion: z.string().min(1).max(32)
  })
  .strict();

export type MiniEnrollBootstrapResult = z.infer<typeof MiniEnrollBootstrapResultSchema>;

export const MiniRelayTestResultSchema = z
  .object({
    ok: z.boolean(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    errorClass: z.string().max(64).optional(),
    latencyMs: z.number().int().nonnegative()
  })
  .strict();

export type MiniRelayTestResult = z.infer<typeof MiniRelayTestResultSchema>;

export const MiniDashboardCapabilitiesSchema = z
  .object({
    showMain: z.boolean(),
    showWorkers: z.boolean(),
    showClusterSync: z.boolean(),
    showSshMesh: z.boolean(),
    showSshTargets: z.boolean(),
    showSupportGuests: z.boolean(),
    showIncidentsArchive: z.boolean(),
    canEnrollDevice: z.boolean(),
    canRevokeDevice: z.boolean(),
    canExportCluster: z.boolean(),
    canUpgradeAccessMode: z.boolean(),
    canDowngradeAccessMode: z.boolean()
  })
  .strict();

export type MiniDashboardCapabilities = z.infer<typeof MiniDashboardCapabilitiesSchema>;

export const MiniBootConfigSchema = z
  .object({
    surface: z.enum(MINI_SURFACES),
    apiBase: z
      .string()
      .startsWith("/")
      .refine(value => !value.startsWith("//") && !value.includes(".."), "Unsafe apiBase"),
    loginUrl: z.string().startsWith("/"),
    logoutUrl: z.string().startsWith("/"),
    installMode: z.enum(["main", "mini"]),
    agentDownloadReady: z.boolean(),
    miniPublicBaseUrl: z.string().url().optional(),
    adminMiniPublicBaseUrl: z.string().url().optional(),
    mcpUrl: z.string().url().optional(),
    userId: z.string().regex(MINI_USER_ID_RE).optional(),
    clusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE).optional(),
    capabilities: MiniDashboardCapabilitiesSchema
  })
  .strict();

export type MiniBootConfig = z.infer<typeof MiniBootConfigSchema>;

const SAFE_JSON_ESCAPE_RE = /[<>&/\u2028\u2029]/g;
const SAFE_JSON_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "/": "\\u002f",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029"
};

/**
 * HTML-safe JSON serialization for embedding inside `<script id="nomsodBoot" type="application/json">`.
 * Escapes `<`, `>`, `&`, `/`, U+2028, and U+2029 to prevent `</script>` or comment break-out.
 */
export function serializeSafeBootJson(value: unknown): string {
  return JSON.stringify(value).replace(SAFE_JSON_ESCAPE_RE, ch => SAFE_JSON_ESCAPES[ch] ?? ch);
}

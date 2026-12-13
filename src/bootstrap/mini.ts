import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createMiniAdminRpcHandler, parseMiniAdminRpcConfigFromEnv } from "../mini/admin-rpc.js";
import { createMiniAdminHandler } from "../mini/admin-ui.js";
import { createMiniInstallHandler } from "../mini/install-handler.js";
import { createMiniMcpHandler } from "../mini/mcp-handler.js";
import { GOOGLE_JWKS_URL, JwksCache } from "../mini/jwt-jwks.js";
import { assertNoWorkersEnvVars, installMiniSpawnGuard } from "../mini/runtime-guard.js";
import { MiniServer, type MiniServerOptions } from "../mini/server.js";
import { createMiniPortalHandler } from "../mini/tenant-portal.js";
import { loadDotEnv } from "./env.js";

const MiniEnvSchema = z.object({
  NOMSOD_MINI_DATA_DIR: z.string().min(1).default("/data"),
  NOMSOD_MINI_BIND_HOST: z.string().min(1).default("0.0.0.0"),
  NOMSOD_MINI_PORT: z.coerce.number().int().min(1).max(65_535).default(3220),
  NOMSOD_MINI_PUBLIC_URL: z.string().url().default("https://mini.nomsod.net"),
  NOMSOD_MINI_ADMIN_URL: z.string().url().default("https://admin-mini.nomsod.net"),
  NOMSOD_MINI_GOOGLE_CLIENT_ID: z.string().min(8),
  NOMSOD_MINI_GOOGLE_CLIENT_SECRET: z.string().min(8),
  NOMSOD_MINI_ADMIN_EMAILS: z.string().min(3),
  NOMSOD_MINI_ADMIN_SESSION_SECRET: z.string().min(32),
  NOMSOD_MINI_CF_TEAM_DOMAIN: z.string().min(4),
  NOMSOD_MINI_CF_ACCESS_AUD: z.string().min(8),
  NOMSOD_MINI_BLOCKED_EMAILS: z.string().optional(),
  NOMSOD_MINI_MIN_AGENT_VERSION: z.string().optional(),
  NOMSOD_MINI_RECOMMENDED_AGENT_VERSION: z.string().optional(),
  NOMSOD_MINI_AGENT_BUNDLE_DIR: z.string().optional()
});

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

/**
 * Validates `nomsod-mini` startup environment variables (fail-closed if any Workers variable
 * is set or required Google OIDC / Cloudflare Access credentials are absent).
 */
export function parseMiniServerEnv(
  env: Readonly<Record<string, string | undefined>>
): Omit<MiniServerOptions, "googleJwks" | "cfAccessJwks"> & { cfJwksUrl: string } {
  assertNoWorkersEnvVars(env);
  const parsed = MiniEnvSchema.parse(env);
  const miniHost = new URL(parsed.NOMSOD_MINI_PUBLIC_URL).hostname.toLowerCase();
  const adminHost = new URL(parsed.NOMSOD_MINI_ADMIN_URL).hostname.toLowerCase();
  if (miniHost === adminHost) {
    throw new Error("NOMSOD_MINI_PUBLIC_URL and NOMSOD_MINI_ADMIN_URL must have distinct hostnames");
  }
  const adminEmails = splitCsv(parsed.NOMSOD_MINI_ADMIN_EMAILS);
  if (adminEmails.length === 0) {
    throw new Error("NOMSOD_MINI_ADMIN_EMAILS must contain at least one email address");
  }
  const cleanTeam = parsed.NOMSOD_MINI_CF_TEAM_DOMAIN.trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");

  return {
    dataDir: parsed.NOMSOD_MINI_DATA_DIR,
    bindHost: parsed.NOMSOD_MINI_BIND_HOST,
    port: parsed.NOMSOD_MINI_PORT,
    miniPublicUrl: parsed.NOMSOD_MINI_PUBLIC_URL,
    adminMiniPublicUrl: parsed.NOMSOD_MINI_ADMIN_URL,
    googleClientId: parsed.NOMSOD_MINI_GOOGLE_CLIENT_ID,
    googleClientSecret: parsed.NOMSOD_MINI_GOOGLE_CLIENT_SECRET,
    adminEmails,
    adminSessionSecret: parsed.NOMSOD_MINI_ADMIN_SESSION_SECRET,
    cfTeamDomain: cleanTeam,
    cfAccessAud: parsed.NOMSOD_MINI_CF_ACCESS_AUD,
    cfJwksUrl: `https://${cleanTeam}/cdn-cgi/access/certs`,
    blockedEmails: splitCsv(parsed.NOMSOD_MINI_BLOCKED_EMAILS),
    ...(parsed.NOMSOD_MINI_MIN_AGENT_VERSION
      ? { minAgentVersion: parsed.NOMSOD_MINI_MIN_AGENT_VERSION }
      : {}),
    ...(parsed.NOMSOD_MINI_RECOMMENDED_AGENT_VERSION
      ? { recommendedAgentVersion: parsed.NOMSOD_MINI_RECOMMENDED_AGENT_VERSION }
      : {}),
    ...(parsed.NOMSOD_MINI_AGENT_BUNDLE_DIR?.trim()
      ? { agentBundleDir: parsed.NOMSOD_MINI_AGENT_BUNDLE_DIR.trim() }
      : {}),
    env
  };
}

async function main(): Promise<void> {
  loadDotEnv();
  const cfg = parseMiniServerEnv(process.env);
  installMiniSpawnGuard();

  const adminRpcConfig = parseMiniAdminRpcConfigFromEnv(process.env);
  const server = await MiniServer.create({
    ...cfg,
    googleJwks: new JwksCache({ jwksUrl: GOOGLE_JWKS_URL }),
    cfAccessJwks: new JwksCache({ jwksUrl: cfg.cfJwksUrl }),
    onAdminRequest: createMiniAdminHandler(),
    onPortalRequest: createMiniPortalHandler(),
    onInstallRequest: createMiniInstallHandler(),
    onMcpRequest: createMiniMcpHandler(),
    ...(adminRpcConfig ? { onAdminRpcRequest: createMiniAdminRpcHandler(adminRpcConfig) } : {})
  });
  const bound = await server.start();
  console.log(
    `[nomsod-mini] listening on ${bound.host}:${bound.port} (mini=${cfg.miniPublicUrl}, admin=${cfg.adminMiniPublicUrl})`
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[nomsod-mini] received ${signal}; shutting down`);
    const hardExitTimer = setTimeout(() => {
      console.error("[nomsod-mini] shutdown exceeded 8s grace window; forcing exit");
      process.exit(1);
    }, 8_000);
    hardExitTimer.unref();
    void server.close().finally(() => {
      clearTimeout(hardExitTimer);
      process.exit(0);
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryArg === currentFile) {
  main().catch(err => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[nomsod-mini] fatal startup error: ${msg}`);
    process.exit(1);
  });
}

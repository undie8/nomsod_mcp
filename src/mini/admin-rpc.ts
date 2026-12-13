import type { KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import {
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  MINI_ADMIN_RPC_ACTOR_HEADER,
  constantTimeEqualUtf8,
  importEd25519PrivateKey,
  normalizeAdminRpcKeyring,
  parseAdminRpcPublicKeyring,
  readSingleHeader,
  signAdminRpcResponse,
  verifyAdminRpcRequestSignature
} from "../shared/mini-admin-crypto.js";
import {
  MINI_ADMIN_RPC_MAX_BODY_BYTES,
  MINI_ADMIN_RPC_MAX_SKEW_MS,
  MINI_ADMIN_RPC_NONCE_TTL_MS,
  MiniAdminRpcRequestEnvelopeSchema
} from "../shared/mini-contracts.js";
import type { MiniActorId } from "../shared/mini-types.js";
import { AdminRpcNonceCapacityError, AdminRpcNonceStore } from "./admin-rpc-nonces.js";
import {
  dispatchMiniAdminRpcOp,
  type MiniDeviceInvokeInput,
  type MiniDeviceInvoker
} from "./admin-rpc-ops.js";
import { authorizeClusterAccess } from "./mini-policy.js";
import type { MiniDnsLookup } from "./mini-ssrf.js";
import type { MiniServerContext } from "./server.js";
import { FixedWindowRateLimiter, getClientIp, sendMiniJson } from "./server-helpers.js";
import { MiniStorageError } from "./storage-quota.js";
import { MiniExportError, streamClusterTarGz } from "./streaming-export.js";
import { MiniHubError } from "./tenant-hub.js";
import { MiniTenantManagerError } from "./tenant-manager.js";
import { MiniRegistryError } from "./tenant-registry.js";

export type { MiniDeviceInvokeInput, MiniDeviceInvoker };

const DEFAULT_PRE_AUTH_IP_PER_MIN = 30;
const DEFAULT_POST_AUTH_KEY_PER_MIN = 180;
const EXPORT_ROUTE_RE = /^\/admin-rpc\/exports\/([A-Za-z0-9_-]{32,128})$/;

export interface MiniAdminRpcHandlerOptions {
  /** Allowed Main caller Ed25519 public keys keyed by `keyId` (supports multi-key rotation). */
  clientPublicKeys: ReadonlyMap<string, KeyObject | string> | Readonly<Record<string, KeyObject | string>>;
  /** Mini's own Ed25519 signing `keyId` placed on signed response envelopes. */
  serverKeyId: string;
  /** Mini's own Ed25519 private signing key (PEM or raw 32-byte base64url). */
  serverPrivateKey: KeyObject | string;
  /** Optional Cloudflare Access Service Token enforced in addition to Ed25519 signing. */
  cfAccessServiceToken?: {
    clientId: string;
    clientSecret: string;
  };
  /** Optional explicit replay-store file path (defaults to `<ctx.dataDir>/admin-rpc-nonces.json`). */
  nonceStorePath?: string;
  /** Optional explicit allowlist of admin actor emails (defaults to `ctx.oauth.isAllowedAdminEmail`). */
  adminEmails?: Iterable<string>;
  maxBodyBytes?: number;
  maxSkewMs?: number;
  nonceTtlMs?: number;
  maxNonceEntries?: number;
  preAuthMaxPerMin?: number;
  postAuthMaxPerMin?: number;
  now?: () => number;
  relayLookupHost?: MiniDnsLookup;
  extraBlockedIps?: Iterable<string>;
  invokeDevice?: MiniDeviceInvoker;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("payload_too_large");
    this.name = "PayloadTooLargeError";
  }
}

async function readRawBodyLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawContentLen = readSingleHeader(req.headers, "content-length");
  if (rawContentLen !== null) {
    const declared = Number(rawContentLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.byteLength;
    if (total > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

function checkCfServiceToken(
  req: IncomingMessage,
  expected: MiniAdminRpcHandlerOptions["cfAccessServiceToken"]
): boolean {
  if (!expected) return true;
  const id = readSingleHeader(req.headers, CF_ACCESS_CLIENT_ID_HEADER);
  const secret = readSingleHeader(req.headers, CF_ACCESS_CLIENT_SECRET_HEADER);
  if (!id || !secret) return false;
  const idOk = constantTimeEqualUtf8(id, expected.clientId);
  const secretOk = constantTimeEqualUtf8(secret, expected.clientSecret);
  return idOk && secretOk;
}

function mapDomainError(err: unknown): { status: number; code: string; message: string } {
  if (
    err instanceof MiniRegistryError ||
    err instanceof MiniExportError ||
    err instanceof MiniStorageError ||
    err instanceof MiniTenantManagerError
  ) {
    return { status: err.httpStatus, code: err.code, message: err.message };
  }
  if (err instanceof MiniHubError) {
    const status =
      err.code === "agent_method_denied"
        ? 403
        : err.code === "device_offline"
          ? 503
          : err.code === "rpc_timeout"
            ? 504
            : err.code === "rpc_capacity_exceeded"
              ? 429
              : 502;
    return { status, code: err.code, message: err.message };
  }
  return { status: 500, code: "internal_error", message: "Internal admin RPC error" };
}

/**
 * Loads optional Admin RPC handler configuration from environment variables.
 * Returns `null` when none of the Ed25519 Admin RPC variables are configured.
 * Throws fail-closed if only a partial configuration is supplied.
 */
export function parseMiniAdminRpcConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>
): MiniAdminRpcHandlerOptions | null {
  const rawKeys = env.NOMSOD_MINI_ADMIN_RPC_PUBLIC_KEYS?.trim() ?? "";
  const serverKeyId = env.NOMSOD_MINI_ADMIN_RPC_SERVER_KEY_ID?.trim() ?? "";
  const serverPrivateKey = env.NOMSOD_MINI_ADMIN_RPC_SERVER_PRIVATE_KEY?.trim() ?? "";
  if (!rawKeys && !serverKeyId && !serverPrivateKey) {
    return null;
  }
  if (!rawKeys || !serverKeyId || !serverPrivateKey) {
    throw new Error(
      "Incomplete Admin RPC config: set NOMSOD_MINI_ADMIN_RPC_PUBLIC_KEYS, NOMSOD_MINI_ADMIN_RPC_SERVER_KEY_ID, and NOMSOD_MINI_ADMIN_RPC_SERVER_PRIVATE_KEY together"
    );
  }
  const cfId = env.NOMSOD_MINI_ADMIN_RPC_CF_CLIENT_ID?.trim() ?? "";
  const cfSecret = env.NOMSOD_MINI_ADMIN_RPC_CF_CLIENT_SECRET?.trim() ?? "";
  if ((cfId && !cfSecret) || (!cfId && cfSecret)) {
    throw new Error(
      "Incomplete Admin RPC Cloudflare Access service token: set both CLIENT_ID and CLIENT_SECRET"
    );
  }
  return {
    clientPublicKeys: parseAdminRpcPublicKeyring(rawKeys),
    serverKeyId,
    serverPrivateKey: importEd25519PrivateKey(serverPrivateKey),
    ...(cfId && cfSecret ? { cfAccessServiceToken: { clientId: cfId, clientSecret: cfSecret } } : {})
  };
}

/**
 * Creates the signed Ed25519 Admin RPC handler wired to `POST /admin-rpc` and
 * streaming `GET /admin-rpc/exports/<ticketId>` inside `MiniServer`.
 */
export function createMiniAdminRpcHandler(
  options: MiniAdminRpcHandlerOptions
): (req: IncomingMessage, res: ServerResponse, url: URL, ctx: MiniServerContext) => Promise<void> {
  const clientKeyring = normalizeAdminRpcKeyring(options.clientPublicKeys);
  const serverPrivateKey =
    typeof options.serverPrivateKey === "string"
      ? importEd25519PrivateKey(options.serverPrivateKey)
      : options.serverPrivateKey;
  if (serverPrivateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Admin RPC serverPrivateKey must be an Ed25519 key");
  }
  const maxBodyBytes = options.maxBodyBytes ?? MINI_ADMIN_RPC_MAX_BODY_BYTES;
  const maxSkewMs = options.maxSkewMs ?? MINI_ADMIN_RPC_MAX_SKEW_MS;
  const nonceTtlMs = options.nonceTtlMs ?? MINI_ADMIN_RPC_NONCE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const preAuthLimiter = new FixedWindowRateLimiter(options.preAuthMaxPerMin ?? DEFAULT_PRE_AUTH_IP_PER_MIN);
  const postAuthLimiter = new FixedWindowRateLimiter(
    options.postAuthMaxPerMin ?? DEFAULT_POST_AUTH_KEY_PER_MIN
  );
  const configuredAdminEmails =
    options.adminEmails !== undefined
      ? new Set(
          Array.from(options.adminEmails)
            .map(e => e.trim().toLowerCase())
            .filter(Boolean)
        )
      : null;
  const isAllowedAdminActor = (ctx: MiniServerContext, email: string): boolean => {
    if (configuredAdminEmails !== null) {
      return configuredAdminEmails.has(email);
    }
    if (typeof ctx.oauth?.isAllowedAdminEmail === "function") {
      return ctx.oauth.isAllowedAdminEmail(email);
    }
    return false;
  };

  const nonceStoresByPath = new Map<string, AdminRpcNonceStore>();
  const getNonceStore = (ctx: MiniServerContext): AdminRpcNonceStore => {
    const filePath = options.nonceStorePath ?? path.join(ctx.dataDir, "admin-rpc-nonces.json");
    let store = nonceStoresByPath.get(filePath);
    if (!store) {
      store = new AdminRpcNonceStore({
        filePath,
        ttlMs: nonceTtlMs,
        maxEntries: options.maxNonceEntries
      });
      nonceStoresByPath.set(filePath, store);
    }
    return store;
  };

  const sendSignedJson = (
    res: ServerResponse,
    httpStatus: number,
    reqNonce: string,
    payload: unknown,
    nowMs: number
  ): void => {
    try {
      const { serialized } = signAdminRpcResponse({
        keyId: options.serverKeyId,
        privateKey: serverPrivateKey,
        reqNonce,
        payload,
        tsMs: nowMs,
        maxBytes: maxBodyBytes
      });
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "private, no-store");
      res.setHeader("pragma", "no-cache");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-frame-options", "DENY");
      res.statusCode = httpStatus;
      res.end(serialized);
    } catch (err) {
      const code = err instanceof Error && err.message === "response_too_large"
        ? "response_too_large"
        : "response_sign_failed";
      sendMiniJson(res, 500, { ok: false, error: code });
    }
  };

  return async (req, res, url, ctx) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    const nowMs = now();

    const isRpcPost = pathname === "/admin-rpc";
    const exportMatch = EXPORT_ROUTE_RE.exec(pathname);
    if (!isRpcPost && !exportMatch) {
      sendMiniJson(res, 404, { ok: false, error: "not_found" });
      return;
    }
    if (isRpcPost && method !== "POST") {
      sendMiniJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }
    if (exportMatch && method !== "GET") {
      sendMiniJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    if (!checkCfServiceToken(req, options.cfAccessServiceToken)) {
      sendMiniJson(res, 403, { ok: false, error: "cf_service_token_required" });
      return;
    }

    if (!preAuthLimiter.allow(getClientIp(req), nowMs)) {
      sendMiniJson(res, 429, { ok: false, error: "rate_limited" });
      return;
    }

    if (url.search !== "") {
      sendMiniJson(res, 400, { ok: false, error: "query_params_forbidden" });
      return;
    }

    const host = readSingleHeader(req.headers, "host") ?? url.host;
    if (!host) {
      sendMiniJson(res, 400, { ok: false, error: "missing_host" });
      return;
    }

    let rawBody: Buffer;
    if (isRpcPost) {
      try {
        rawBody = await readRawBodyLimited(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendMiniJson(res, 413, { ok: false, error: "payload_too_large" });
          return;
        }
        sendMiniJson(res, 400, { ok: false, error: "body_read_failed" });
        return;
      }
    } else {
      rawBody = Buffer.alloc(0);
    }

    // Verify Ed25519 signature strictly BEFORE JSON parsing or store access.
    const verified = verifyAdminRpcRequestSignature({
      method,
      path: pathname,
      host,
      headers: req.headers,
      rawBody,
      keyring: clientKeyring,
      nowMs,
      maxSkewMs
    });
    if (!verified.ok) {
      sendMiniJson(res, verified.status, { ok: false, error: verified.code });
      return;
    }

    if (!postAuthLimiter.allow(verified.keyId, nowMs)) {
      sendMiniJson(res, 429, { ok: false, error: "key_rate_limited" });
      return;
    }

    try {
      const fresh = await getNonceStore(ctx).checkAndConsume(
        verified.keyId,
        verified.nonce,
        verified.tsMs,
        nowMs
      );
      if (!fresh) {
        sendMiniJson(res, 401, { ok: false, error: "nonce_replayed" });
        return;
      }
    } catch (err) {
      if (err instanceof AdminRpcNonceCapacityError) {
        sendMiniJson(res, 503, { ok: false, error: "replay_store_full" });
        return;
      }
      sendMiniJson(res, 500, { ok: false, error: "replay_store_error" });
      return;
    }

    // Streaming export ticket download: GET /admin-rpc/exports/<ticketId>
    if (exportMatch?.[1]) {
      const ticketId = exportMatch[1];
      const rawActor = readSingleHeader(req.headers, MINI_ADMIN_RPC_ACTOR_HEADER) ?? "";
      const claimedActorEmail = rawActor.toLowerCase();
      if (claimedActorEmail.length < 3 || claimedActorEmail.length > 320 || !claimedActorEmail.includes("@")) {
        await ctx.audit.adminRpc.append(
          {
            event: "export_download",
            outcome: "denied",
            tsMs: nowMs,
            authChannel: "main-ed25519",
            keyId: verified.keyId,
            reason: "invalid_actor_email"
          },
          [ticketId]
        );
        sendMiniJson(res, 400, { ok: false, error: "invalid_actor_email" });
        return;
      }
      if (!isAllowedAdminActor(ctx, claimedActorEmail)) {
        await ctx.audit.adminRpc.append(
          {
            event: "export_download",
            outcome: "denied",
            tsMs: nowMs,
            authChannel: "main-ed25519",
            keyId: verified.keyId,
            claimedActorEmail,
            reason: "actor_not_authorized"
          },
          [ticketId]
        );
        sendMiniJson(res, 403, { ok: false, error: "actor_not_authorized" });
        return;
      }
      const actorId = `admin:${claimedActorEmail}` as MiniActorId;
      try {
        const consumed = ctx.exportTickets.consume({
          ticketId,
          claimedActorEmail,
          surface: "admin-rpc",
          keyId: verified.keyId
        });
        const snapshot = ctx.registry.getSnapshot();
        const cluster = snapshot.clusters.find(c => c.clusterId === consumed.clusterId);
        if (!cluster) {
          sendMiniJson(res, 404, { ok: false, error: "cluster_not_found" });
          return;
        }
        const decision = authorizeClusterAccess(
          snapshot,
          { kind: "admin-remote", expectedOwnerUserId: cluster.ownerUserId },
          cluster.clusterId,
          "export_cluster",
          nowMs
        );
        if (!decision.allowed) {
          const auditBase = {
            event: "export_download",
            outcome: "denied" as const,
            tsMs: nowMs,
            authChannel: "main-ed25519" as const,
            keyId: verified.keyId,
            actorId,
            claimedActorEmail,
            targetOwnerId: cluster.ownerUserId,
            clusterId: cluster.clusterId,
            reason: decision.code
          };
          await ctx.audit.adminRpc.append(auditBase, [ticketId]);
          await ctx.audit.appendTenantOwnerVisibleEvent(cluster.clusterId, auditBase, [ticketId]);
          sendMiniJson(res, decision.httpStatus, { ok: false, error: decision.code });
          return;
        }
        const auditOk = {
          event: "export_download",
          outcome: "ok" as const,
          tsMs: nowMs,
          authChannel: "main-ed25519" as const,
          keyId: verified.keyId,
          actorId,
          claimedActorEmail,
          targetOwnerId: cluster.ownerUserId,
          clusterId: cluster.clusterId,
          detail: { filename: consumed.filename }
        };
        await ctx.audit.adminRpc.append(auditOk, [ticketId]);
        await ctx.audit.appendTenantOwnerVisibleEvent(cluster.clusterId, auditOk, [ticketId]);
        const ac = new AbortController();
        const onDisconnect = () => {
          if (!res.writableEnded) ac.abort();
        };
        req.once("aborted", onDisconnect);
        res.once("close", onDisconnect);
        try {
          await streamClusterTarGz({
            tenantsRoot: ctx.tenantsRoot,
            clusterId: cluster.clusterId,
            tenantManager: ctx.tenantManager,
            destination: res,
            nowMs,
            signal: ac.signal,
            onHeadersReady: () => {
              res.writeHead(200, {
                "content-type": "application/gzip",
                "content-disposition": `attachment; filename="${consumed.filename}"`,
                "cache-control": "private, no-store",
                pragma: "no-cache",
                "x-content-type-options": "nosniff",
                "x-frame-options": "DENY"
              });
            }
          });
        } finally {
          req.off("aborted", onDisconnect);
          res.off("close", onDisconnect);
        }
      } catch (err) {
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        const mapped = mapDomainError(err);
        await ctx.audit.adminRpc.append(
          {
            event: "export_download",
            outcome: "denied",
            tsMs: nowMs,
            authChannel: "main-ed25519",
            keyId: verified.keyId,
            actorId,
            claimedActorEmail,
            reason: mapped.code
          },
          [ticketId]
        );
        sendMiniJson(res, mapped.status, { ok: false, error: mapped.code, message: mapped.message });
      }
      return;
    }

    // Signed JSON envelope dispatch: POST /admin-rpc
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendSignedJson(res, 400, verified.nonce, { ok: false, error: "invalid_json" }, nowMs);
      return;
    }
    const envelope = MiniAdminRpcRequestEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) {
      await ctx.audit.adminRpc.append({
        event: "admin_rpc.invalid_envelope",
        outcome: "denied",
        tsMs: nowMs,
        authChannel: "main-ed25519",
        keyId: verified.keyId,
        reason: "invalid_envelope"
      });
      sendSignedJson(
        res,
        400,
        verified.nonce,
        { ok: false, error: "invalid_envelope", message: "Request failed Admin RPC schema validation" },
        nowMs
      );
      return;
    }

    const claimedActorEmail = envelope.data.claimedActorEmail.trim().toLowerCase();
    if (!claimedActorEmail || !claimedActorEmail.includes("@")) {
      sendSignedJson(
        res,
        400,
        verified.nonce,
        { ok: false, error: "invalid_actor_email", message: "claimedActorEmail must be a valid email" },
        nowMs
      );
      return;
    }
    if (!isAllowedAdminActor(ctx, claimedActorEmail)) {
      await ctx.audit.adminRpc.append({
        event: envelope.data.op,
        outcome: "denied",
        tsMs: nowMs,
        authChannel: "main-ed25519",
        keyId: verified.keyId,
        claimedActorEmail,
        reason: "actor_not_authorized"
      });
      sendSignedJson(
        res,
        403,
        verified.nonce,
        { ok: false, error: "actor_not_authorized", message: "claimedActorEmail is not an authorized admin" },
        nowMs
      );
      return;
    }
    const actorId = `admin:${claimedActorEmail}` as MiniActorId;

    try {
      const outcome = await dispatchMiniAdminRpcOp({
        ctx,
        op: envelope.data.op,
        params: envelope.data.params,
        keyId: verified.keyId,
        claimedActorEmail,
        actorId,
        nowMs,
        relayLookupHost: options.relayLookupHost,
        extraBlockedIps: options.extraBlockedIps,
        invokeDevice: options.invokeDevice
      });
      sendSignedJson(res, outcome.httpStatus, verified.nonce, outcome.body, nowMs);
    } catch (err) {
      const mapped = mapDomainError(err);
      const rawClusterId = typeof envelope.data.params.clusterId === "string" ? envelope.data.params.clusterId : undefined;
      const rawUserId =
        typeof envelope.data.params.userId === "string"
          ? envelope.data.params.userId
          : typeof envelope.data.params.ownerUserId === "string"
            ? envelope.data.params.ownerUserId
            : undefined;
      await ctx.audit.adminRpc.append({
        event: envelope.data.op,
        outcome: mapped.status >= 500 ? "error" : "denied",
        tsMs: nowMs,
        authChannel: "main-ed25519",
        keyId: verified.keyId,
        actorId,
        claimedActorEmail,
        ...(rawUserId ? { targetUserId: rawUserId } : {}),
        ...(rawClusterId ? { clusterId: rawClusterId } : {}),
        reason: mapped.code
      });
      sendSignedJson(
        res,
        mapped.status,
        verified.nonce,
        { ok: false, error: mapped.code, message: mapped.message },
        nowMs
      );
    }
  };
}

import type { KeyObject } from "node:crypto";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { classifyDevice, type ClassifiableDevice } from "../shared/device-visibility.js";
import {
  importEd25519PrivateKey,
  normalizeAdminRpcKeyring,
  parseAdminRpcPublicKeyring,
  signAdminRpcRequest,
  verifyAdminRpcResponse
} from "../shared/mini-admin-crypto.js";
import {
  MINI_ADMIN_RPC_MAX_BODY_BYTES,
  MINI_ADMIN_RPC_MAX_SKEW_MS,
  MINI_ADMIN_RPC_MAX_TIMEOUT_MS,
  type MiniAdminRpcOp
} from "../shared/mini-contracts.js";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_LAUNCHER_TIMEOUT_MS = 3_000;
const DEFAULT_NEGATIVE_CACHE_MS = 10_000;
const DEFAULT_SNAPSHOT_TTL_MS = 15_000;
const MIN_RPC_TIMEOUT_MS = 200;
const DEFAULT_ADMIN_MINI_PUBLIC_URL = "https://admin-mini.nomsod.net";

export type MainDeviceScope = "core" | "non-mini" | "mini" | "all";

/**
 * Centralized Main node scope selector built on `classifyDevice`.
 * Guarantees `deviceKind: "mini"` (or `isMiniNode` / `mini_<12hex>:`) records are
 * strictly excluded from Main's core inventory, offline alerts, and Workers peer discovery.
 */
export function selectScopedMainDevices<T extends ClassifiableDevice>(
  devices: readonly T[],
  scope: MainDeviceScope = "core"
): T[] {
  if (scope === "all") return devices.slice();
  if (scope === "mini") return devices.filter(d => classifyDevice(d) === "mini");
  if (scope === "non-mini") return devices.filter(d => classifyDevice(d) !== "mini");
  return devices.filter(d => classifyDevice(d) === "core");
}

/** Excludes federated Mini devices while preserving all non-Mini Main records untouched. */
export function excludeMiniDevices<T extends ClassifiableDevice>(devices: readonly T[]): T[] {
  return selectScopedMainDevices(devices, "non-mini");
}

export interface MiniFederatedCluster {
  clusterId: string;
  ownerUserId: string;
  slug: string;
  displayName: string;
  status: "active" | "suspended" | "revoked";
  effectiveStatus: string;
  isDefault: boolean;
  accessMode: "managed" | "on-demand" | "disabled";
  onDemandGrantExpiresAtMs: number | null;
  quotas: { maxDevices: number; maxStorageBytes: number; maxFiles: number };
  createdAtMs: number;
  updatedAtMs: number;
  statusReason: string | null;
  deviceCount: number;
  activeDeviceCount: number;
  onlineDeviceCount: number;
}

export interface MiniFederatedUser {
  userId: string;
  email: string;
  displayName: string;
  status: "invited" | "active" | "suspended" | "revoked";
  googleSubBound: boolean;
  rebindExpiresAtMs: number | null;
  defaultClusterId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  statusReason: string | null;
  clusters: MiniFederatedCluster[];
}

export interface MiniFederatedDevice {
  deviceId: string;
  wireDeviceId: string;
  innerDeviceId: string;
  deviceKind: "mini";
  isMiniNode: true;
  clusterId: string;
  miniClusterId: string;
  miniClusterSlug: string;
  ownerUserId: string;
  displayName: string;
  platform: string;
  arch: string;
  version: string;
  status: "active" | "revoked";
  clusterStatus: string;
  accessMode: "managed" | "on-demand" | "disabled";
  online: boolean;
  lastSeenAt?: string;
}

export interface MiniFederationSnapshot {
  users: readonly MiniFederatedUser[];
  clusters: readonly MiniFederatedCluster[];
  devices: readonly MiniFederatedDevice[];
  updatedAtMs: number;
}

export interface MiniLauncherStatus {
  state: "ok" | "stale" | "offline" | "unconfigured";
  adminMiniPublicUrl: string;
  userCount: number;
  clusterCount: number;
  onlineClusterCount: number;
  deviceCount: number;
  onlineDeviceCount: number;
  checkedAtMs: number;
  cached?: boolean;
  error?: string;
}

export class MiniFederationError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message = code) {
    super(message);
    this.name = "MiniFederationError";
    this.status = status;
    this.code = code;
  }
}

export interface MiniInstallManifest {
  agentVersion: string;
  minAgentVersion: string;
  nodeMinVersion: string;
  filename: string;
  sha256: string;
  sizeBytes: number;
  builtAt: string;
}

export interface MiniFederationOptions {
  miniBaseUrl: string;
  miniPublicUrl?: string;
  adminMiniPublicUrl?: string;
  clientKeyId: string;
  clientPrivateKey: KeyObject | string;
  serverPublicKeys: ReadonlyMap<string, KeyObject | string> | Readonly<Record<string, KeyObject | string>>;
  cfAccessServiceToken?: {
    clientId: string;
    clientSecret: string;
  };
  /** Optional `Host` header override (useful when routing through an internal loopback tunnel). */
  hostHeaderOverride?: string;
  defaultTimeoutMs?: number;
  launcherTimeoutMs?: number;
  negativeCacheMs?: number;
  snapshotTtlMs?: number;
  maxBodyBytes?: number;
  maxSkewMs?: number;
  now?: () => number;
}

function clampTimeoutMs(raw: number | undefined, fallback: number, maxMs = MINI_ADMIN_RPC_MAX_TIMEOUT_MS): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
  return Math.min(maxMs, Math.max(MIN_RPC_TIMEOUT_MS, Math.trunc(value)));
}

function performHttpRequest(params: {
  targetUrl: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  maxBodyBytes: number;
}): Promise<{ status: number; rawBody: Buffer }> {
  return new Promise((resolve, reject) => {
    const isHttps = params.targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = transport.request(
      {
        hostname: params.targetUrl.hostname,
        port: params.targetUrl.port || (isHttps ? 443 : 80),
        path: `${params.targetUrl.pathname}${params.targetUrl.search}`,
        method: params.method,
        headers: params.headers
      },
      res => {
        const declared = Number(res.headers["content-length"] ?? "");
        if (Number.isFinite(declared) && declared > params.maxBodyBytes) {
          res.destroy();
          done(() => reject(new MiniFederationError(502, "response_too_large")));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", chunk => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
          total += buf.byteLength;
          if (total > params.maxBodyBytes) {
            res.destroy();
            done(() => reject(new MiniFederationError(502, "response_too_large")));
            return;
          }
          chunks.push(buf);
        });
        res.once("end", () => {
          const rawBody = total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
          done(() => resolve({ status: res.statusCode ?? 502, rawBody }));
        });
        res.once("error", err => {
          done(() => reject(new MiniFederationError(502, "upstream_stream_error", err.message)));
        });
      }
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new MiniFederationError(504, "mini_rpc_timeout", "Mini Admin RPC timed out")));
    }, params.timeoutMs);
    timer.unref();
    req.once("error", err => {
      done(() => reject(new MiniFederationError(503, "mini_rpc_unreachable", err.message)));
    });
    if (params.body && params.body.byteLength > 0) {
      req.write(params.body);
    }
    req.end();
  });
}

function normalizeTaggedDevice(raw: MiniFederatedDevice): MiniFederatedDevice {
  return {
    ...raw,
    deviceKind: "mini",
    isMiniNode: true
  };
}

/**
 * Signed Ed25519 Admin RPC client and isolated read-only inventory snapshot cache
 * hosted on Main. Federated Mini devices live strictly inside this snapshot cache
 * and are never merged into Main's mutable core devices map.
 */
export class MiniFederationService {
  readonly miniBaseUrl: URL;
  readonly miniPublicUrl: string;
  readonly adminMiniPublicUrl: string;
  private readonly clientKeyId: string;
  private readonly clientPrivateKey: KeyObject;
  private readonly serverKeyring: Map<string, KeyObject>;
  private readonly cfServiceToken?: { clientId: string; clientSecret: string };
  private readonly hostHeaderOverride?: string;
  private readonly defaultTimeoutMs: number;
  private readonly launcherTimeoutMs: number;
  private readonly negativeCacheMs: number;
  private readonly snapshotTtlMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxSkewMs: number;
  private readonly now: () => number;

  private snapshot: MiniFederationSnapshot | null = null;
  private lastError: { code: string; message: string; atMs: number } | null = null;
  private negativeCacheUntilMs = 0;
  private inFlightRefresh: Promise<MiniLauncherStatus> | null = null;
  private manifestCache: { value: MiniInstallManifest | null; expiresAtMs: number } | null = null;

  constructor(options: MiniFederationOptions) {
    const parsedBase = new URL(options.miniBaseUrl.trim().replace(/\/+$/, ""));
    if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
      throw new Error("miniBaseUrl must use http:// or https://");
    }
    this.miniBaseUrl = parsedBase;
    const rawAdmin = (options.adminMiniPublicUrl ?? DEFAULT_ADMIN_MINI_PUBLIC_URL).trim().replace(/\/+$/, "");
    const parsedAdmin = new URL(rawAdmin);
    if (parsedAdmin.protocol !== "https:" && parsedAdmin.protocol !== "http:") {
      throw new Error("adminMiniPublicUrl must use http:// or https://");
    }
    this.adminMiniPublicUrl = parsedAdmin.origin;
    const rawPublic = options.miniPublicUrl?.trim().replace(/\/+$/, "");
    if (rawPublic) {
      const parsedPublic = new URL(rawPublic);
      if (parsedPublic.protocol !== "https:" && parsedPublic.protocol !== "http:") {
        throw new Error("miniPublicUrl must use http:// or https://");
      }
      this.miniPublicUrl = parsedPublic.origin;
    } else if (options.hostHeaderOverride?.trim()) {
      this.miniPublicUrl = `${parsedAdmin.protocol}//${options.hostHeaderOverride.trim().toLowerCase()}`;
    } else {
      this.miniPublicUrl = parsedBase.origin;
    }
    this.clientKeyId = options.clientKeyId.trim();
    this.clientPrivateKey =
      typeof options.clientPrivateKey === "string"
        ? importEd25519PrivateKey(options.clientPrivateKey)
        : options.clientPrivateKey;
    if (this.clientPrivateKey.asymmetricKeyType !== "ed25519") {
      throw new Error("clientPrivateKey must be an Ed25519 key");
    }
    this.serverKeyring = normalizeAdminRpcKeyring(options.serverPublicKeys);
    this.cfServiceToken = options.cfAccessServiceToken;
    this.hostHeaderOverride = options.hostHeaderOverride?.trim().toLowerCase() || undefined;
    this.defaultTimeoutMs = clampTimeoutMs(options.defaultTimeoutMs, DEFAULT_RPC_TIMEOUT_MS);
    this.launcherTimeoutMs = clampTimeoutMs(options.launcherTimeoutMs, DEFAULT_LAUNCHER_TIMEOUT_MS);
    this.negativeCacheMs = Math.max(0, options.negativeCacheMs ?? DEFAULT_NEGATIVE_CACHE_MS);
    this.snapshotTtlMs = Math.max(0, options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS);
    this.maxBodyBytes = options.maxBodyBytes ?? MINI_ADMIN_RPC_MAX_BODY_BYTES;
    this.maxSkewMs = options.maxSkewMs ?? MINI_ADMIN_RPC_MAX_SKEW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getCachedSnapshot(): MiniFederationSnapshot | null {
    if (!this.snapshot) return null;
    return {
      users: this.snapshot.users.slice(),
      clusters: this.snapshot.clusters.slice(),
      devices: this.snapshot.devices.slice(),
      updatedAtMs: this.snapshot.updatedAtMs
    };
  }

  getCachedUsers(): MiniFederatedUser[] {
    return this.snapshot ? this.snapshot.users.slice() : [];
  }

  getCachedClusters(): MiniFederatedCluster[] {
    return this.snapshot ? this.snapshot.clusters.slice() : [];
  }

  getCachedDevices(): MiniFederatedDevice[] {
    return this.snapshot ? this.snapshot.devices.slice() : [];
  }

  invalidateCache(): void {
    this.negativeCacheUntilMs = 0;
    if (this.snapshot) {
      this.snapshot = { ...this.snapshot, updatedAtMs: 0 };
    }
  }

  async callOp<T>(
    op: MiniAdminRpcOp,
    claimedActorEmail: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<T> {
    const email = claimedActorEmail.trim().toLowerCase();
    const rawBody = Buffer.from(JSON.stringify({ op, claimedActorEmail: email, params }), "utf8");
    if (rawBody.byteLength > this.maxBodyBytes) {
      throw new MiniFederationError(413, "payload_too_large", "Admin RPC request exceeds 1 MB cap");
    }
    const rpcPath = "/admin-rpc";
    const targetUrl = new URL(rpcPath, this.miniBaseUrl);
    const host = this.hostHeaderOverride ?? targetUrl.host.toLowerCase();
    const signed = signAdminRpcRequest({
      method: "POST",
      path: rpcPath,
      host,
      keyId: this.clientKeyId,
      privateKey: this.clientPrivateKey,
      rawBody,
      tsMs: this.now(),
      cfAccessClientId: this.cfServiceToken?.clientId,
      cfAccessClientSecret: this.cfServiceToken?.clientSecret
    });
    const headers: Record<string, string> = {
      ...signed.headers,
      host,
      "content-type": "application/json; charset=utf-8",
      "content-length": String(rawBody.byteLength)
    };
    const { status, rawBody: responseBuf } = await performHttpRequest({
      targetUrl,
      method: "POST",
      headers,
      body: rawBody,
      timeoutMs: clampTimeoutMs(timeoutMs, this.defaultTimeoutMs, Math.max(MINI_ADMIN_RPC_MAX_TIMEOUT_MS, 95_000)),
      maxBodyBytes: this.maxBodyBytes
    });

    const verified = verifyAdminRpcResponse({
      rawResponse: responseBuf,
      expectedReqNonce: signed.nonce,
      keyring: this.serverKeyring,
      nowMs: this.now(),
      maxSkewMs: this.maxSkewMs,
      maxBytes: this.maxBodyBytes
    });
    if (!verified.ok) {
      // Surface unsigned pre-auth error codes accurately when server rejected before dispatch.
      if (status === 401 || status === 403 || status === 413 || status === 429) {
        let code = verified.code;
        try {
          const parsedErr = JSON.parse(responseBuf.toString("utf8")) as { error?: unknown };
          if (typeof parsedErr.error === "string" && parsedErr.error) {
            code = parsedErr.error;
          }
        } catch {
          // keep verification failure code
        }
        throw new MiniFederationError(status, code);
      }
      throw new MiniFederationError(502, verified.code, `Mini response signature check failed: ${verified.code}`);
    }

    const payload = verified.payload as {
      ok?: unknown;
      result?: unknown;
      error?: unknown;
      message?: unknown;
    };
    if (!payload || typeof payload !== "object") {
      throw new MiniFederationError(502, "invalid_rpc_payload");
    }
    if (payload.ok !== true) {
      const code = typeof payload.error === "string" ? payload.error : "mini_rpc_error";
      const message = typeof payload.message === "string" ? payload.message : code;
      throw new MiniFederationError(status >= 400 ? status : 502, code, message);
    }
    return payload.result as T;
  }

  /**
   * Opens a signed streaming `GET /admin-rpc/exports/<ticketId>` response without buffering
   * the full archive into memory. Caller is responsible for consuming or destroying `stream`.
   */
  openExportStream(
    ticketId: string,
    claimedActorEmail: string,
    timeoutMs?: number
  ): Promise<{ status: number; filename: string | null; stream: IncomingMessage }> {
    const cleanTicket = ticketId.trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(cleanTicket)) {
      return Promise.reject(new MiniFederationError(400, "invalid_export_ticket"));
    }
    const exportPath = `/admin-rpc/exports/${cleanTicket}`;
    const targetUrl = new URL(exportPath, this.miniBaseUrl);
    const host = this.hostHeaderOverride ?? targetUrl.host.toLowerCase();
    const signed = signAdminRpcRequest({
      method: "GET",
      path: exportPath,
      host,
      keyId: this.clientKeyId,
      privateKey: this.clientPrivateKey,
      rawBody: Buffer.alloc(0),
      tsMs: this.now(),
      actorEmail: claimedActorEmail,
      cfAccessClientId: this.cfServiceToken?.clientId,
      cfAccessClientSecret: this.cfServiceToken?.clientSecret
    });
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const limitMs = clampTimeoutMs(timeoutMs, this.defaultTimeoutMs);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          req.destroy();
          reject(new MiniFederationError(504, "mini_export_timeout"));
        }
      }, limitMs);
      timer.unref();
      const req = transport.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: exportPath,
          method: "GET",
          headers: { ...signed.headers, host }
        },
        res => {
          if (settled) {
            res.destroy();
            return;
          }
          settled = true;
          clearTimeout(timer);
          const disp = String(res.headers["content-disposition"] ?? "");
          const match = /filename="([^"]+)"/.exec(disp);
          resolve({ status: res.statusCode ?? 502, filename: match?.[1] ?? null, stream: res });
        }
      );
      req.once("error", err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new MiniFederationError(503, "mini_rpc_unreachable", err.message));
        }
      });
      req.end();
    });
  }

  /**
   * Single-flight non-blocking status refresh for the Main Home Launcher card, backed by
   * a 10-second negative cache so repeated loads never stall when `nomsod-mini` is offline.
   */
  async getLauncherStatus(
    claimedActorEmail: string,
    opts?: { force?: boolean; timeoutMs?: number }
  ): Promise<MiniLauncherStatus> {
    const nowMs = this.now();
    if (!opts?.force) {
      if (this.negativeCacheUntilMs > nowMs && this.lastError) {
        return this.buildLauncherStatus(this.snapshot ? "stale" : "offline", this.lastError.atMs, {
          cached: true,
          error: this.lastError.code
        });
      }
      if (this.snapshot && nowMs - this.snapshot.updatedAtMs < this.snapshotTtlMs) {
        return this.buildLauncherStatus("ok", this.snapshot.updatedAtMs, { cached: true });
      }
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const probeTimeout = clampTimeoutMs(opts?.timeoutMs, this.launcherTimeoutMs);
    const task = (async (): Promise<MiniLauncherStatus> => {
      try {
        const [usersRes, devicesRes] = await Promise.all([
          this.callOp<{ users: MiniFederatedUser[] }>("mini.admin.list_users", claimedActorEmail, {}, probeTimeout),
          this.callOp<{ devices: MiniFederatedDevice[] }>("mini.list_devices", claimedActorEmail, {}, probeTimeout)
        ]);
        const users = Object.freeze(usersRes.users.slice());
        const clusters = Object.freeze(users.flatMap(u => u.clusters));
        const devices = Object.freeze(devicesRes.devices.map(normalizeTaggedDevice));
        const updatedAtMs = this.now();
        this.snapshot = Object.freeze({ users, clusters, devices, updatedAtMs });
        this.lastError = null;
        this.negativeCacheUntilMs = 0;
        return this.buildLauncherStatus("ok", updatedAtMs);
      } catch (err) {
        const atMs = this.now();
        const code = err instanceof MiniFederationError ? err.code : "mini_rpc_unreachable";
        const message = err instanceof Error ? err.message : code;
        this.lastError = { code, message, atMs };
        this.negativeCacheUntilMs = atMs + this.negativeCacheMs;
        return this.buildLauncherStatus(this.snapshot ? "stale" : "offline", atMs, { error: code });
      } finally {
        this.inFlightRefresh = null;
      }
    })();
    this.inFlightRefresh = task;
    return task;
  }

  private buildLauncherStatus(
    state: "ok" | "stale" | "offline",
    checkedAtMs: number,
    extra?: { cached?: boolean; error?: string }
  ): MiniLauncherStatus {
    const snap = this.snapshot;
    const clusters = snap?.clusters ?? [];
    const devices = snap?.devices ?? [];
    return {
      state,
      adminMiniPublicUrl: this.adminMiniPublicUrl,
      userCount: snap?.users.length ?? 0,
      clusterCount: clusters.length,
      onlineClusterCount: clusters.filter(c => c.onlineDeviceCount > 0).length,
      deviceCount: devices.length,
      onlineDeviceCount: devices.filter(d => d.online).length,
      checkedAtMs,
      ...(extra?.cached ? { cached: true } : {}),
      ...(extra?.error ? { error: extra.error } : {})
    };
  }

  // Lifecycle-only typed wrappers used by Main's `/mini/*` plain-text proxy.
  async listUsers(actorEmail: string): Promise<MiniFederatedUser[]> {
    const res = await this.callOp<{ users: MiniFederatedUser[] }>("mini.admin.list_users", actorEmail);
    return res.users;
  }

  async getUser(actorEmail: string, userId: string): Promise<MiniFederatedUser> {
    const res = await this.callOp<{ user: MiniFederatedUser }>("mini.admin.get_user", actorEmail, { userId });
    return res.user;
  }

  async listClusters(actorEmail: string, userId?: string): Promise<MiniFederatedCluster[]> {
    const res = await this.callOp<{ clusters: MiniFederatedCluster[] }>(
      "mini.admin.list_clusters",
      actorEmail,
      userId ? { userId } : {}
    );
    return res.clusters;
  }

  async createUserInvite(
    actorEmail: string,
    input: { email: string; displayName: string; initialSlug: string; initialClusterName?: string }
  ): Promise<{ user: MiniFederatedUser; cluster: MiniFederatedCluster; gmailDuplicateEmails?: string[] }> {
    this.invalidateCache();
    return this.callOp("mini.admin.create_user_invite", actorEmail, { ...input });
  }

  async setUserStatus(
    actorEmail: string,
    input: { userId: string; status: "active" | "suspended" | "revoked"; reason?: string }
  ): Promise<{ userId: string; status: string }> {
    this.invalidateCache();
    return this.callOp("mini.admin.set_user_status", actorEmail, { ...input });
  }

  async resetUserSub(
    actorEmail: string,
    input: { userId: string; reason: string; rebindTtlMs?: number; rebindTtlMinutes?: number; revokeDevices?: boolean }
  ): Promise<{ userId: string; rebindExpiresAtMs: number | null }> {
    this.invalidateCache();
    return this.callOp("mini.admin.reset_user_sub", actorEmail, { ...input });
  }

  async createCluster(
    actorEmail: string,
    input: { userId: string; slug: string; displayName?: string }
  ): Promise<{ cluster: MiniFederatedCluster }> {
    this.invalidateCache();
    return this.callOp("mini.admin.create_cluster", actorEmail, { ...input });
  }

  async setClusterStatus(
    actorEmail: string,
    input: { userId: string; clusterId: string; status: "active" | "suspended" | "revoked"; reason?: string }
  ): Promise<{ clusterId: string; status: string }> {
    this.invalidateCache();
    return this.callOp("mini.admin.set_cluster_status", actorEmail, { ...input });
  }

  async setClusterQuotas(
    actorEmail: string,
    input: { userId: string; clusterId: string; maxDevices?: number; maxStorageBytes?: number; maxFiles?: number }
  ): Promise<{ clusterId: string; quotas: MiniFederatedCluster["quotas"] }> {
    this.invalidateCache();
    return this.callOp("mini.admin.set_cluster_quotas", actorEmail, { ...input });
  }

  async revokeDevice(
    actorEmail: string,
    input: { userId: string; clusterId: string; innerDeviceId: string }
  ): Promise<{ clusterId: string; innerDeviceId: string; status: string }> {
    this.invalidateCache();
    return this.callOp("mini.admin.revoke_device", actorEmail, { ...input });
  }

  async setClusterAccessMode(
    actorEmail: string,
    input: {
      userId: string;
      clusterId: string;
      accessMode: "managed" | "on-demand" | "disabled";
      ttlHours?: number;
      onDemandGrantExpiresAtMs?: number;
    }
  ): Promise<{ clusterId: string; accessMode: string; onDemandGrantExpiresAtMs: number | null }> {
    this.invalidateCache();
    return this.callOp("mini.admin.set_cluster_access_mode", actorEmail, { ...input });
  }

  /**
   * Best-effort cached fetch of the public `/install/manifest.json` metadata served by `nomsod-mini`.
   * Omits Cloudflare Access service credentials since `/install/*` is unauthenticated.
   */
  async fetchInstallManifest(timeoutMs = 2_500): Promise<MiniInstallManifest | null> {
    const nowMs = this.now();
    if (this.manifestCache && this.manifestCache.expiresAtMs > nowMs) {
      return this.manifestCache.value;
    }
    try {
      const targetUrl = new URL("/install/manifest.json", this.miniBaseUrl);
      const host = this.hostHeaderOverride ?? targetUrl.host.toLowerCase();
      const { status, rawBody } = await performHttpRequest({
        targetUrl,
        method: "GET",
        headers: { host, accept: "application/json" },
        timeoutMs: clampTimeoutMs(timeoutMs, 2_500),
        maxBodyBytes: 16_384
      });
      if (status !== 200) {
        this.manifestCache = { value: null, expiresAtMs: nowMs + 10_000 };
        return null;
      }
      const parsed = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.agentVersion === "string" &&
        parsed.agentVersion.length > 0 &&
        typeof parsed.minAgentVersion === "string" &&
        parsed.minAgentVersion.length > 0 &&
        typeof parsed.nodeMinVersion === "string" &&
        parsed.nodeMinVersion.length > 0 &&
        parsed.filename === "agent-bundle.tgz" &&
        typeof parsed.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(parsed.sha256) &&
        typeof parsed.sizeBytes === "number" &&
        Number.isFinite(parsed.sizeBytes) &&
        parsed.sizeBytes > 0 &&
        typeof parsed.builtAt === "string" &&
        parsed.builtAt.length > 0
      ) {
        const value: MiniInstallManifest = {
          agentVersion: parsed.agentVersion,
          minAgentVersion: parsed.minAgentVersion,
          nodeMinVersion: parsed.nodeMinVersion,
          filename: parsed.filename,
          sha256: parsed.sha256,
          sizeBytes: parsed.sizeBytes,
          builtAt: parsed.builtAt
        };
        this.manifestCache = { value, expiresAtMs: nowMs + 60_000 };
        return value;
      }
      this.manifestCache = { value: null, expiresAtMs: nowMs + 10_000 };
      return null;
    } catch {
      this.manifestCache = { value: null, expiresAtMs: nowMs + 10_000 };
      return null;
    }
  }

  // Access-mode-gated cluster data-plane wrappers used by Main's embedded `/mini/:userId/:clusterId` 7-tab view.
  getClusterOverview(
    actorEmail: string,
    input: { userId: string; clusterId: string; q?: string }
  ): Promise<Record<string, unknown>> {
    return this.callOp("mini.admin.cluster_overview", actorEmail, { ...input });
  }

  getClusterSession(
    actorEmail: string,
    input: { userId: string; clusterId: string; id: string }
  ): Promise<{ session: unknown }> {
    return this.callOp("mini.admin.cluster_get_session", actorEmail, { ...input });
  }

  setClusterSessionStatus(
    actorEmail: string,
    input: { userId: string; clusterId: string; id: string; status: "active" | "done" }
  ): Promise<{ session: unknown }> {
    return this.callOp("mini.admin.cluster_set_session_status", actorEmail, { ...input });
  }

  getClusterMemory(
    actorEmail: string,
    input: { userId: string; clusterId: string; id: string }
  ): Promise<{ memory: unknown }> {
    return this.callOp("mini.admin.cluster_get_memory", actorEmail, { ...input });
  }

  getClusterPolicy(
    actorEmail: string,
    input: { userId: string; clusterId: string }
  ): Promise<Record<string, unknown>> {
    return this.callOp("mini.admin.cluster_get_policy", actorEmail, { ...input });
  }

  getClusterSkill(
    actorEmail: string,
    input: { userId: string; clusterId: string; name: string; file?: string }
  ): Promise<Record<string, unknown>> {
    return this.callOp("mini.admin.cluster_get_skill", actorEmail, { ...input });
  }

  listClusterBackups(
    actorEmail: string,
    input: { userId: string; clusterId: string }
  ): Promise<{ backups: unknown[] }> {
    return this.callOp("mini.admin.cluster_list_backups", actorEmail, { ...input });
  }

  listClusterActivity(
    actorEmail: string,
    input: { userId: string; clusterId: string; limit?: number; onlyErrors?: boolean; reqId?: string; q?: string }
  ): Promise<{ entries: unknown[] }> {
    return this.callOp("mini.admin.cluster_list_activity", actorEmail, { ...input });
  }

  toggleClusterUpstream(
    actorEmail: string,
    input: { userId: string; clusterId: string; id: string; enabled: boolean }
  ): Promise<{ upstream: unknown }> {
    return this.callOp("mini.admin.cluster_toggle_upstream", actorEmail, { ...input });
  }

  toggleClusterRelay(
    actorEmail: string,
    input: { userId: string; clusterId: string; id: string; enabled: boolean }
  ): Promise<{ relay: unknown }> {
    return this.callOp("mini.admin.cluster_toggle_relay", actorEmail, { ...input });
  }

  testClusterRelay(
    actorEmail: string,
    input: { userId: string; clusterId: string; id: string }
  ): Promise<Record<string, unknown>> {
    return this.callOp("mini.admin.cluster_test_relay", actorEmail, { ...input });
  }

  createEnrollToken(
    actorEmail: string,
    input: { userId: string; clusterId: string; label?: string; ttlMs?: number }
  ): Promise<{ clusterId: string; enrollToken: string; expiresAtMs: number; wsUrl: string; mcpUrl: string }> {
    return this.callOp("mini.admin.create_enroll_token", actorEmail, { ...input });
  }

  createExportTicket(
    actorEmail: string,
    input: { userId: string; clusterId: string; ttlMs?: number }
  ): Promise<{ ticketId: string; downloadPath: string; filename: string; expiresAtMs: number }> {
    return this.callOp("mini.admin.create_export_ticket", actorEmail, { ...input });
  }

  /**
   * Returns federated Mini devices from the cached snapshot (refreshing via
   * `getLauncherStatus` with bounded timeout and negative caching so an offline
   * Mini server never stalls Main's `/devices` endpoint).
   */
  async listFederatedDevices(
    actorEmail: string,
    opts?: { force?: boolean; timeoutMs?: number }
  ): Promise<readonly MiniFederatedDevice[]> {
    await this.getLauncherStatus(actorEmail, opts);
    return this.snapshot?.devices ?? [];
  }

  /**
   * Forwards an agent RPC call for a federated `mini_<12hex>:<innerDeviceId>`
   * device to the Mini server's signed `/admin-rpc` (`mini.invoke`) endpoint.
   */
  async invokeDevice(
    actorEmail: string,
    input: { wireDeviceId: string; method: string; params?: unknown; timeoutMs?: number }
  ): Promise<unknown> {
    const rpcTimeoutMs = input.timeoutMs !== undefined ? Math.max(1_000, Math.trunc(input.timeoutMs)) : 30_000;
    const httpTimeoutMs = Math.min(90_000, rpcTimeoutMs + 5_000);
    const res = await this.callOp<{
      wireDeviceId: string;
      method: string;
      timeoutMs: number;
      output: unknown;
    }>(
      "mini.invoke",
      actorEmail,
      {
        wireDeviceId: input.wireDeviceId,
        method: input.method,
        args: input.params && typeof input.params === "object" && !Array.isArray(input.params) ? input.params : {},
        timeoutMs: rpcTimeoutMs
      },
      httpTimeoutMs
    );
    return res.output;
  }
}

/**
 * Builds `MiniFederationService` from environment variables when all required values are present;
 * returns `null` when Nomsod Mini federation is not configured on this Main node.
 */
export function createMiniFederationFromEnv(
  env: Readonly<Record<string, string | undefined>>
): MiniFederationService | null {
  const miniBaseUrl = (env.NOMSOD_MINI_RPC_BASE_URL ?? env.NOMSOD_MINI_PUBLIC_URL ?? "").trim();
  const clientKeyId = (env.NOMSOD_MINI_ADMIN_RPC_KEY_ID ?? "").trim();
  const clientPrivateKey = (env.NOMSOD_MINI_ADMIN_RPC_PRIVATE_KEY ?? "").trim();
  const serverKeysRaw = (env.NOMSOD_MINI_ADMIN_RPC_SERVER_PUBLIC_KEYS ?? "").trim();
  if (!miniBaseUrl || !clientKeyId || !clientPrivateKey || !serverKeysRaw) {
    return null;
  }
  const cfId = (env.NOMSOD_MINI_ADMIN_RPC_CF_CLIENT_ID ?? "").trim();
  const cfSecret = (env.NOMSOD_MINI_ADMIN_RPC_CF_CLIENT_SECRET ?? "").trim();
  return new MiniFederationService({
    miniBaseUrl,
    ...(env.NOMSOD_MINI_PUBLIC_URL?.trim() ? { miniPublicUrl: env.NOMSOD_MINI_PUBLIC_URL.trim() } : {}),
    adminMiniPublicUrl: env.NOMSOD_MINI_ADMIN_URL?.trim() || DEFAULT_ADMIN_MINI_PUBLIC_URL,
    clientKeyId,
    clientPrivateKey,
    serverPublicKeys: parseAdminRpcPublicKeyring(serverKeysRaw),
    ...(cfId && cfSecret ? { cfAccessServiceToken: { clientId: cfId, clientSecret: cfSecret } } : {}),
    ...(env.NOMSOD_MINI_RPC_HOST_HEADER?.trim()
      ? { hostHeaderOverride: env.NOMSOD_MINI_RPC_HOST_HEADER.trim() }
      : {})
  });
}

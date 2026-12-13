import { createHash, createHmac, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { MiniRevocationEvent } from "../shared/mini-types.js";
import { constantTimeStringEqual } from "./mini-policy.js";
import { AsyncFifoMutex, fsyncDirectory, getErrCode, sha256Hex } from "./tenant-registry-store.js";

const OAUTH_STATE_FILENAME = "oauth-state.json";
const MAX_DCR_CLIENTS = 128;
const MAX_OIDC_STATES = 512;

export const AUTH_CODE_TTL_MS = 60_000;
export const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
export const PORTAL_SESSION_IDLE_MS = 24 * 60 * 60_000;
export const PORTAL_SESSION_ABS_MS = 7 * 24 * 60 * 60_000;
export const ADMIN_SESSION_IDLE_MS = 8 * 60 * 60_000;
export const ADMIN_SESSION_ABS_MS = 24 * 60 * 60_000;
export const OIDC_STATE_TTL_MS = 10 * 60_000;
export const OAUTH_CONSENT_TTL_MS = 5 * 60_000;
const MAX_PENDING_CONSENTS = 512;

export interface PendingOAuthConsent {
  consentId: string;
  browserBindHash: string;
  csrfHash: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  clientState: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  userId: string;
  userEmail: string;
  googleSub: string;
  boundClusterId: string;
  clusterDisplayName: string;
  userTokenVersion: number;
  clusterTokenVersion: number;
  membershipTokenVersion: number;
  issuedAtSeq: number;
  expiresAtMs: number;
}

const MiniOAuthClientSchema = z
  .object({
    clientId: z.string().min(4).max(128),
    clientName: z.string().min(1).max(120),
    redirectUris: z.array(z.string().min(1).max(512)).min(1).max(16),
    clientSecretHash: z.string().length(64).optional(),
    createdAtMs: z.number().int().nonnegative(),
    lastUsedAtMs: z.number().int().nonnegative()
  })
  .strict();

export type MiniOAuthClientRecord = z.infer<typeof MiniOAuthClientSchema>;

const MiniAuthCodeSchema = z
  .object({
    codeHash: z.string().length(64),
    clientId: z.string(),
    redirectUri: z.string(),
    codeChallenge: z.string().min(43).max(128),
    codeChallengeMethod: z.literal("S256"),
    userId: z.string(),
    googleSub: z.string(),
    boundClusterId: z.string(),
    resource: z.string(),
    scope: z.string(),
    userTokenVersion: z.number().int().positive(),
    clusterTokenVersion: z.number().int().positive(),
    membershipTokenVersion: z.number().int().positive(),
    issuedAtSeq: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative()
  })
  .strict();

export type MiniAuthCodeRecord = z.infer<typeof MiniAuthCodeSchema>;

const MiniAccessTokenSchema = z
  .object({
    tokenHash: z.string().length(64),
    tokenId: z.string(),
    familyId: z.string(),
    clientId: z.string(),
    userId: z.string(),
    googleSub: z.string(),
    boundClusterId: z.string(),
    resource: z.string(),
    scope: z.string(),
    userTokenVersion: z.number().int().positive(),
    clusterTokenVersion: z.number().int().positive(),
    membershipTokenVersion: z.number().int().positive(),
    issuedAtSeq: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative()
  })
  .strict();

export type MiniAccessTokenRecord = z.infer<typeof MiniAccessTokenSchema>;

const MiniRefreshTokenSchema = z
  .object({
    tokenHash: z.string().length(64),
    familyId: z.string(),
    clientId: z.string(),
    userId: z.string(),
    googleSub: z.string(),
    boundClusterId: z.string(),
    resource: z.string(),
    scope: z.string(),
    userTokenVersion: z.number().int().positive(),
    clusterTokenVersion: z.number().int().positive(),
    membershipTokenVersion: z.number().int().positive(),
    issuedAtSeq: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    consumedAtMs: z.number().int().nonnegative().optional(),
    revokedAtMs: z.number().int().nonnegative().optional()
  })
  .strict();

export type MiniRefreshTokenRecord = z.infer<typeof MiniRefreshTokenSchema>;

const MiniBrowserSessionSchema = z
  .object({
    sessionHash: z.string().length(64),
    surface: z.enum(["mini-portal", "mini-admin"]),
    email: z.string(),
    googleSub: z.string(),
    userId: z.string().optional(),
    userTokenVersion: z.number().int().positive().optional(),
    issuedAtSeq: z.number().int().nonnegative(),
    createdAtMs: z.number().int().nonnegative(),
    lastSeenAtMs: z.number().int().nonnegative(),
    absExpiresAtMs: z.number().int().nonnegative()
  })
  .strict();

export type MiniBrowserSessionRecord = z.infer<typeof MiniBrowserSessionSchema>;

const MiniOAuthPersistedStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    clients: z.array(MiniOAuthClientSchema),
    authCodes: z.array(MiniAuthCodeSchema),
    accessTokens: z.array(MiniAccessTokenSchema),
    refreshTokens: z.array(MiniRefreshTokenSchema),
    sessions: z.array(MiniBrowserSessionSchema),
    adminPinnedSubs: z.record(z.string(), z.string())
  })
  .strict();

type MiniOAuthPersistedState = z.infer<typeof MiniOAuthPersistedStateSchema>;

export interface PendingOidcState {
  stateHash: string;
  browserBindHash: string;
  codeVerifier: string;
  nonce: string;
  flow: "mcp" | "portal" | "admin";
  surface: "mini" | "admin";
  nextPath?: string;
  mcpRequest?: {
    clientId: string;
    redirectUri: string;
    clientState: string;
    codeChallenge: string;
    resource: string;
    explicitClusterId?: string;
    scope: string;
  };
  expiresAtMs: number;
}

function emptyState(): MiniOAuthPersistedState {
  return {
    schemaVersion: 1,
    clients: [],
    authCodes: [],
    accessTokens: [],
    refreshTokens: [],
    sessions: [],
    adminPinnedSubs: {}
  };
}

function randomPrefixed(prefix: "nmc_" | "nma_" | "nmr_" | "nms_" | "nmcid_" | "nmcs_"): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

export function signAdminSessionCookie(sessionToken: string, adminSessionSecret: string): string {
  const mac = createHmac("sha256", adminSessionSecret).update(sessionToken, "utf8").digest("base64url");
  return `${sessionToken}.${mac}`;
}

export function verifyAdminSessionCookie(cookieValue: string, adminSessionSecret: string): string | null {
  const dot = cookieValue.lastIndexOf(".");
  if (dot <= 0) return null;
  const sessionToken = cookieValue.slice(0, dot);
  const providedMac = cookieValue.slice(dot + 1);
  if (!sessionToken.startsWith("nms_") || !providedMac) return null;
  const expectedMac = createHmac("sha256", adminSessionSecret)
    .update(sessionToken, "utf8")
    .digest("base64url");
  return constantTimeStringEqual(providedMac, expectedMac) ? sessionToken : null;
}

export function computePkceS256(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

export function isAllowedRedirectUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === "https:") {
    return Boolean(parsed.hostname) && !parsed.hostname.includes("*");
  }
  if (parsed.protocol === "http:") {
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  }
  return false;
}

export class MiniOAuthStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly mutex = new AsyncFifoMutex();
  private readonly oidcStates = new Map<string, PendingOidcState>();
  private readonly pendingConsents = new Map<string, PendingOAuthConsent>();
  private state: MiniOAuthPersistedState;
  private persistChain: Promise<void> = Promise.resolve();

  private constructor(filePath: string, state: MiniOAuthPersistedState, now: () => number) {
    this.filePath = filePath;
    this.state = state;
    this.now = now;
  }

  static async open(dataDir: string, now: () => number = () => Date.now()): Promise<MiniOAuthStore> {
    const dir = path.resolve(dataDir);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, OAUTH_STATE_FILENAME);
    let state = emptyState();
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = MiniOAuthPersistedStateSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        throw new Error(`oauth-state.json schema invalid: ${parsed.error.issues[0]?.message ?? "unknown"}`);
      }
      state = parsed.data;
    } catch (err) {
      if (getErrCode(err) !== "ENOENT") throw err;
    }
    return new MiniOAuthStore(filePath, state, now);
  }

  getClient(clientId: string): MiniOAuthClientRecord | null {
    const found = this.state.clients.find(c => c.clientId === clientId);
    return found ? structuredClone(found) : null;
  }

  touchClientUsed(clientId: string): void {
    const found = this.state.clients.find(c => c.clientId === clientId);
    if (found) {
      found.lastUsedAtMs = this.now();
    }
  }

  issuePendingConsent(
    input: Omit<PendingOAuthConsent, "consentId" | "browserBindHash" | "csrfHash" | "expiresAtMs">
  ): { consentId: string; browserBind: string; csrf: string } {
    const nowMs = this.now();
    for (const [k, v] of this.pendingConsents.entries()) {
      if (nowMs > v.expiresAtMs) this.pendingConsents.delete(k);
    }
    if (this.pendingConsents.size >= MAX_PENDING_CONSENTS) {
      const oldest = this.pendingConsents.keys().next().value;
      if (oldest) this.pendingConsents.delete(oldest);
    }
    const consentId = randomBytes(24).toString("base64url");
    const browserBind = randomBytes(32).toString("base64url");
    const csrf = randomBytes(24).toString("base64url");
    this.pendingConsents.set(consentId, {
      ...input,
      consentId,
      browserBindHash: sha256Hex(browserBind),
      csrfHash: sha256Hex(csrf),
      expiresAtMs: nowMs + OAUTH_CONSENT_TTL_MS
    });
    return { consentId, browserBind, csrf };
  }

  peekPendingConsent(consentId: string, browserBind: string): PendingOAuthConsent | null {
    if (!consentId || !browserBind) return null;
    const record = this.pendingConsents.get(consentId);
    if (!record) return null;
    if (this.now() > record.expiresAtMs) {
      this.pendingConsents.delete(consentId);
      return null;
    }
    if (!constantTimeStringEqual(record.browserBindHash, sha256Hex(browserBind))) {
      return null;
    }
    return structuredClone(record);
  }

  consumePendingConsent(consentId: string, browserBind: string, csrf: string): PendingOAuthConsent | null {
    if (!consentId || !browserBind || !csrf) return null;
    const record = this.pendingConsents.get(consentId);
    if (!record) return null;
    this.pendingConsents.delete(consentId);
    if (this.now() > record.expiresAtMs) return null;
    if (!constantTimeStringEqual(record.browserBindHash, sha256Hex(browserBind))) return null;
    if (!constantTimeStringEqual(record.csrfHash, sha256Hex(csrf))) return null;
    return record;
  }

  async registerClient(params: {
    clientName: string;
    redirectUris: string[];
    confidential?: boolean;
  }): Promise<{ client: MiniOAuthClientRecord; clientSecret?: string }> {
    return this.mutex.run(async () => {
      const nowMs = this.now();
      const clientId = randomPrefixed("nmcid_").slice(0, 38);
      const clientSecret = params.confidential ? randomPrefixed("nmcs_") : undefined;
      const client: MiniOAuthClientRecord = {
        clientId,
        clientName: params.clientName.trim().slice(0, 120) || "MCP Client",
        redirectUris: params.redirectUris,
        ...(clientSecret ? { clientSecretHash: sha256Hex(clientSecret) } : {}),
        createdAtMs: nowMs,
        lastUsedAtMs: nowMs
      };
      this.state.clients.push(client);
      if (this.state.clients.length > MAX_DCR_CLIENTS) {
        this.state.clients.sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs);
        this.state.clients.splice(0, this.state.clients.length - MAX_DCR_CLIENTS);
      }
      await this.persistLocked();
      return { client: structuredClone(client), ...(clientSecret ? { clientSecret } : {}) };
    });
  }

  issueOidcState(input: Omit<PendingOidcState, "stateHash" | "browserBindHash" | "codeVerifier" | "nonce" | "expiresAtMs">): {
    state: string;
    browserBind: string;
    codeChallenge: string;
    nonce: string;
  } {
    const nowMs = this.now();
    for (const [k, v] of this.oidcStates.entries()) {
      if (nowMs > v.expiresAtMs) this.oidcStates.delete(k);
    }
    if (this.oidcStates.size >= MAX_OIDC_STATES) {
      const oldest = this.oidcStates.keys().next().value;
      if (oldest) this.oidcStates.delete(oldest);
    }
    const state = randomBytes(32).toString("base64url");
    const browserBind = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const stateHash = sha256Hex(state);
    this.oidcStates.set(stateHash, {
      ...input,
      stateHash,
      browserBindHash: sha256Hex(browserBind),
      codeVerifier,
      nonce,
      expiresAtMs: nowMs + OIDC_STATE_TTL_MS
    });
    return { state, browserBind, codeChallenge: computePkceS256(codeVerifier), nonce };
  }

  consumeOidcState(state: string, browserBind: string, surface: "mini" | "admin"): PendingOidcState | null {
    if (!state || !browserBind) return null;
    const nowMs = this.now();
    const stateHash = sha256Hex(state);
    const bindHash = sha256Hex(browserBind);
    let matchedKey: string | undefined;
    let record: PendingOidcState | undefined;
    for (const [key, item] of this.oidcStates.entries()) {
      if (constantTimeStringEqual(key, stateHash)) {
        matchedKey = key;
        record = item;
        break;
      }
    }
    if (!matchedKey || !record) return null;
    this.oidcStates.delete(matchedKey);
    if (nowMs > record.expiresAtMs || record.surface !== surface) return null;
    if (!constantTimeStringEqual(record.browserBindHash, bindHash)) return null;
    return record;
  }

  async verifyAndPinAdminSub(email: string, googleSub: string): Promise<{ ok: true } | { ok: false }> {
    return this.mutex.run(async () => {
      const existing = this.state.adminPinnedSubs[email];
      if (!existing) {
        this.state.adminPinnedSubs[email] = googleSub;
        await this.persistLocked();
        return { ok: true };
      }
      return constantTimeStringEqual(existing, googleSub) ? { ok: true } : { ok: false };
    });
  }

  async issueAuthCode(input: Omit<MiniAuthCodeRecord, "codeHash" | "expiresAtMs">): Promise<string> {
    return this.mutex.run(async () => {
      const nowMs = this.now();
      this.pruneExpiredLocked(nowMs);
      const code = randomPrefixed("nmc_");
      this.state.authCodes.push({
        ...input,
        codeHash: sha256Hex(code),
        expiresAtMs: nowMs + AUTH_CODE_TTL_MS
      });
      await this.persistLocked();
      return code;
    });
  }

  async exchangeAuthCode(
    rawCode: string,
    validate: (record: MiniAuthCodeRecord, nowMs: number) =>
      | { ok: true; issuedAtSeq: number; userTokenVersion: number; clusterTokenVersion: number; membershipTokenVersion: number }
      | { ok: false; code: string; httpStatus: 400 | 401 | 403 | 404 | 409 }
  ): Promise<
    | { ok: true; accessToken: string; refreshToken: string; expiresInSec: number; scope: string }
    | { ok: false; code: string; httpStatus: 400 | 401 | 403 | 404 | 409 }
  > {
    return this.mutex.run(async () => {
      const nowMs = this.now();
      this.pruneExpiredLocked(nowMs);
      if (!rawCode.startsWith("nmc_")) {
        return { ok: false, code: "invalid_grant", httpStatus: 400 };
      }
      const presented = sha256Hex(rawCode);
      const idx = this.state.authCodes.findIndex(entry => constantTimeStringEqual(entry.codeHash, presented));
      if (idx < 0) {
        return { ok: false, code: "invalid_grant", httpStatus: 400 };
      }
      const record = this.state.authCodes.splice(idx, 1)[0]!;
      if (nowMs > record.expiresAtMs) {
        await this.persistLocked();
        return { ok: false, code: "authorization_code_expired", httpStatus: 400 };
      }
      const check = validate(record, nowMs);
      if (!check.ok) {
        await this.persistLocked();
        return check;
      }
      const familyId = randomBytes(16).toString("hex");
      const minted = this.mintTokenPairLocked({
        familyId,
        clientId: record.clientId,
        userId: record.userId,
        googleSub: record.googleSub,
        boundClusterId: record.boundClusterId,
        resource: record.resource,
        scope: record.scope,
        userTokenVersion: check.userTokenVersion,
        clusterTokenVersion: check.clusterTokenVersion,
        membershipTokenVersion: check.membershipTokenVersion,
        issuedAtSeq: check.issuedAtSeq,
        nowMs
      });
      await this.persistLocked();
      return { ok: true, ...minted, scope: record.scope };
    });
  }

  async rotateRefreshToken(
    rawRefreshToken: string,
    validate: (record: MiniRefreshTokenRecord, nowMs: number) =>
      | { ok: true; issuedAtSeq: number; userTokenVersion: number; clusterTokenVersion: number; membershipTokenVersion: number }
      | { ok: false; code: string; httpStatus: 400 | 401 | 403 | 404 | 409 }
  ): Promise<
    | { ok: true; accessToken: string; refreshToken: string; expiresInSec: number; scope: string; userId: string; clusterId: string }
    | { ok: false; code: string; httpStatus: 400 | 401 | 403 | 404 | 409; familyRevoked?: boolean; userId?: string; clusterId?: string }
  > {
    return this.mutex.run(async () => {
      const nowMs = this.now();
      this.pruneExpiredLocked(nowMs);
      if (!rawRefreshToken.startsWith("nmr_")) {
        return { ok: false, code: "invalid_grant", httpStatus: 400 };
      }
      const presented = sha256Hex(rawRefreshToken);
      const record = this.state.refreshTokens.find(entry => constantTimeStringEqual(entry.tokenHash, presented));
      if (!record) {
        return { ok: false, code: "invalid_grant", httpStatus: 400 };
      }
      if (record.consumedAtMs !== undefined || record.revokedAtMs !== undefined) {
        this.revokeTokenFamilyLocked(record.familyId, nowMs);
        await this.persistLocked();
        return {
          ok: false,
          code: "refresh_token_reused",
          httpStatus: 401,
          familyRevoked: true,
          userId: record.userId,
          clusterId: record.boundClusterId
        };
      }
      if (nowMs > record.expiresAtMs) {
        return { ok: false, code: "refresh_token_expired", httpStatus: 401 };
      }
      const check = validate(record, nowMs);
      if (!check.ok) {
        return check;
      }
      record.consumedAtMs = nowMs;
      const minted = this.mintTokenPairLocked({
        familyId: record.familyId,
        clientId: record.clientId,
        userId: record.userId,
        googleSub: record.googleSub,
        boundClusterId: record.boundClusterId,
        resource: record.resource,
        scope: record.scope,
        userTokenVersion: check.userTokenVersion,
        clusterTokenVersion: check.clusterTokenVersion,
        membershipTokenVersion: check.membershipTokenVersion,
        issuedAtSeq: check.issuedAtSeq,
        nowMs
      });
      await this.persistLocked();
      return {
        ok: true,
        ...minted,
        scope: record.scope,
        userId: record.userId,
        clusterId: record.boundClusterId
      };
    });
  }

  findAccessToken(rawToken: string): MiniAccessTokenRecord | null {
    if (!rawToken.startsWith("nma_")) return null;
    const nowMs = this.now();
    const presented = sha256Hex(rawToken);
    const found = this.state.accessTokens.find(entry => constantTimeStringEqual(entry.tokenHash, presented));
    if (!found || nowMs > found.expiresAtMs) return null;
    return structuredClone(found);
  }

  async createSession(params: {
    surface: "mini-portal" | "mini-admin";
    email: string;
    googleSub: string;
    userId?: string;
    userTokenVersion?: number;
    issuedAtSeq: number;
  }): Promise<{ sessionToken: string; record: MiniBrowserSessionRecord }> {
    return this.mutex.run(async () => {
      const nowMs = this.now();
      this.pruneExpiredLocked(nowMs);
      const sessionToken = randomPrefixed("nms_");
      const absTtl = params.surface === "mini-admin" ? ADMIN_SESSION_ABS_MS : PORTAL_SESSION_ABS_MS;
      const record: MiniBrowserSessionRecord = {
        sessionHash: sha256Hex(sessionToken),
        surface: params.surface,
        email: params.email,
        googleSub: params.googleSub,
        ...(params.userId ? { userId: params.userId } : {}),
        ...(params.userTokenVersion !== undefined ? { userTokenVersion: params.userTokenVersion } : {}),
        issuedAtSeq: params.issuedAtSeq,
        createdAtMs: nowMs,
        lastSeenAtMs: nowMs,
        absExpiresAtMs: nowMs + absTtl
      };
      this.state.sessions.push(record);
      await this.persistLocked();
      return { sessionToken, record: structuredClone(record) };
    });
  }

  lookupAndTouchSession(
    rawSessionToken: string,
    surface: "mini-portal" | "mini-admin"
  ): MiniBrowserSessionRecord | null {
    if (!rawSessionToken.startsWith("nms_")) return null;
    const nowMs = this.now();
    const presented = sha256Hex(rawSessionToken);
    const record = this.state.sessions.find(
      entry => entry.surface === surface && constantTimeStringEqual(entry.sessionHash, presented)
    );
    if (!record) return null;
    const idleLimit = surface === "mini-admin" ? ADMIN_SESSION_IDLE_MS : PORTAL_SESSION_IDLE_MS;
    if (nowMs > record.absExpiresAtMs || nowMs - record.lastSeenAtMs > idleLimit) {
      return null;
    }
    record.lastSeenAtMs = nowMs;
    return structuredClone(record);
  }

  async revokeSession(rawSessionToken: string, surface: "mini-portal" | "mini-admin"): Promise<void> {
    if (!rawSessionToken.startsWith("nms_")) return;
    await this.mutex.run(async () => {
      const presented = sha256Hex(rawSessionToken);
      const before = this.state.sessions.length;
      this.state.sessions = this.state.sessions.filter(
        entry => !(entry.surface === surface && constantTimeStringEqual(entry.sessionHash, presented))
      );
      if (this.state.sessions.length !== before) {
        await this.persistLocked();
      }
    });
  }

  /**
   * Synchronously purges matching codes, access tokens, refresh tokens, and portal sessions
   * from memory on control-plane revocation and queues durable persistence.
   */
  handleRevocationEvent(event: MiniRevocationEvent): void {
    const clusterSet = new Set(event.clusterIds);
    const userId = event.userId;
    const nowMs = this.now();
    const matchToken = (item: { userId: string; boundClusterId: string }): boolean =>
      (userId !== undefined && item.userId === userId) ||
      (event.kind !== "device_revoked" && event.kind !== "user_sub_reset" && clusterSet.has(item.boundClusterId));

    this.state.authCodes = this.state.authCodes.filter(item => !matchToken(item));
    this.state.accessTokens = this.state.accessTokens.filter(item => !matchToken(item));
    for (const rt of this.state.refreshTokens) {
      if (matchToken(rt) && rt.revokedAtMs === undefined) {
        rt.revokedAtMs = nowMs;
      }
    }
    if (userId) {
      this.state.sessions = this.state.sessions.filter(
        s => !(s.surface === "mini-portal" && s.userId === userId)
      );
    }
    this.persistChain = this.persistChain
      .then(() => this.mutex.run(() => this.persistLocked()))
      .catch(() => undefined);
  }

  async flush(): Promise<void> {
    await this.persistChain;
    await this.mutex.run(() => this.persistLocked());
  }

  private mintTokenPairLocked(params: {
    familyId: string;
    clientId: string;
    userId: string;
    googleSub: string;
    boundClusterId: string;
    resource: string;
    scope: string;
    userTokenVersion: number;
    clusterTokenVersion: number;
    membershipTokenVersion: number;
    issuedAtSeq: number;
    nowMs: number;
  }): { accessToken: string; refreshToken: string; expiresInSec: number } {
    const accessToken = randomPrefixed("nma_");
    const refreshToken = randomPrefixed("nmr_");
    this.state.accessTokens.push({
      tokenHash: sha256Hex(accessToken),
      tokenId: randomBytes(12).toString("hex"),
      familyId: params.familyId,
      clientId: params.clientId,
      userId: params.userId,
      googleSub: params.googleSub,
      boundClusterId: params.boundClusterId,
      resource: params.resource,
      scope: params.scope,
      userTokenVersion: params.userTokenVersion,
      clusterTokenVersion: params.clusterTokenVersion,
      membershipTokenVersion: params.membershipTokenVersion,
      issuedAtSeq: params.issuedAtSeq,
      expiresAtMs: params.nowMs + ACCESS_TOKEN_TTL_MS
    });
    this.state.refreshTokens.push({
      tokenHash: sha256Hex(refreshToken),
      familyId: params.familyId,
      clientId: params.clientId,
      userId: params.userId,
      googleSub: params.googleSub,
      boundClusterId: params.boundClusterId,
      resource: params.resource,
      scope: params.scope,
      userTokenVersion: params.userTokenVersion,
      clusterTokenVersion: params.clusterTokenVersion,
      membershipTokenVersion: params.membershipTokenVersion,
      issuedAtSeq: params.issuedAtSeq,
      expiresAtMs: params.nowMs + REFRESH_TOKEN_TTL_MS
    });
    return {
      accessToken,
      refreshToken,
      expiresInSec: Math.floor(ACCESS_TOKEN_TTL_MS / 1000)
    };
  }

  private revokeTokenFamilyLocked(familyId: string, nowMs: number): void {
    this.state.accessTokens = this.state.accessTokens.filter(t => t.familyId !== familyId);
    for (const rt of this.state.refreshTokens) {
      if (rt.familyId === familyId && rt.revokedAtMs === undefined) {
        rt.revokedAtMs = nowMs;
      }
    }
  }

  private pruneExpiredLocked(nowMs: number): void {
    this.state.authCodes = this.state.authCodes.filter(c => nowMs <= c.expiresAtMs);
    this.state.accessTokens = this.state.accessTokens.filter(t => nowMs <= t.expiresAtMs);
    this.state.refreshTokens = this.state.refreshTokens.filter(t => nowMs <= t.expiresAtMs);
    this.state.sessions = this.state.sessions.filter(s => {
      const idle = s.surface === "mini-admin" ? ADMIN_SESSION_IDLE_MS : PORTAL_SESSION_IDLE_MS;
      return nowMs <= s.absExpiresAtMs && nowMs - s.lastSeenAtMs <= idle;
    });
  }

  private async persistLocked(): Promise<void> {
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(tmpPath, "w", 0o600);
      await handle.writeFile(`${JSON.stringify(this.state, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(tmpPath, this.filePath);
      await fsyncDirectory(dir);
    } catch (err) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}

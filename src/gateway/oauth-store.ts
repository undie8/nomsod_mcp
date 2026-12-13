import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, promises as fs, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveClusterKey, signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";

export interface OAuthClientRecord {
  clientId: string;
  redirectUris: string[];
  clientName?: string;
  clientSecret?: string;
  createdAt: string;
}

export interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  scope: string;
  resource: string;
  email?: string;
  expiresAt: number;
}

export interface GoogleAuthStateRecord {
  flow?: "oauth" | "dashboard";
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  oidcNonce: string;
  browserBind: string;
  googleCodeVerifier?: string;
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  scope: string;
  resource: string;
  email?: string;
  expiresAt: number;
}

interface OAuthStoreFile {
  clients: Record<string, OAuthClientRecord>;
  accessTokens: Record<string, TokenRecord>;
  refreshTokens: Record<string, TokenRecord>;
  revokedClusterTokens?: Record<string, number>;
}

const MAX_DYNAMIC_CLIENTS = 256;
const MAX_REVOKED_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_NON_CLUSTER_EPHEMERAL = 4096;

export interface CsrfTokenBinding {
  browserBind?: string;
  codeChallenge?: string;
  scope?: string;
  resource?: string;
  state?: string;
}

interface CsrfTokenRecord extends CsrfTokenBinding {
  clientId: string;
  redirectUri: string;
  expiresAt: number;
}

interface ClusterClientPayload {
  redirectUris: string[];
  clientName?: string;
  createdAt: string;
}

interface ClusterTokenPayload {
  clientId: string;
  scope: string;
  resource: string;
  email?: string;
  expiresAt: number;
}

export type CsrfConsumeResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "empty"
        | "bad_prefix"
        | "verify_failed"
        | "expired"
        | "client_mismatch"
        | "redirect_mismatch"
        | "already_used"
        | "cookie_mismatch"
        | "binding_mismatch"
        | "not_in_memory";
    };

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 7 * 24 * 3600; // 7 days
const MIN_ACCESS_TOKEN_TTL_SECONDS = 300;
const MAX_ACCESS_TOKEN_TTL_SECONDS = 30 * 24 * 3600;

export function resolveAccessTokenTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.NOMSOD_OAUTH_ACCESS_TOKEN_TTL_SECONDS || "").trim();
  if (!raw) return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  return Math.min(Math.max(Math.trunc(parsed), MIN_ACCESS_TOKEN_TTL_SECONDS), MAX_ACCESS_TOKEN_TTL_SECONDS);
}

function loadOrCreateGeminiClientSecret(
  rootDir: string = process.cwd(),
  clusterKey?: string
): string {
  const configured = (process.env.NOMSOD_OAUTH_CLIENT_SECRET || process.env.NOMSOD_GEMINI_CLIENT_SECRET || "").trim();
  if (configured) return configured;

  const explicitPath = (process.env.NOMSOD_OAUTH_CLIENT_SECRET_PATH || process.env.NOMSOD_GEMINI_CLIENT_SECRET_PATH || "").trim();
  if (clusterKey && !explicitPath) {
    // Deterministically derive a cluster-wide secret so every node (Windows/macOS)
    // validates Gemini OAuth refreshes identically during multi-node failover.
    const derived = createHmac("sha256", clusterKey)
      .update("nomsod-gemini-client-secret-v1")
      .digest("base64url")
      .slice(0, 32);
    return `ngs_${derived}`;
  }

  const secretPath = explicitPath || path.resolve(rootDir, "data", "gemini-client.secret");

  try {
    if (existsSync(secretPath)) {
      const existing = readFileSync(secretPath, "utf8").trim();
      if (existing) return existing;
    }
  } catch {}

  const generated = "ngs_" + randomBytes(24).toString("base64url");
  mkdirSync(path.dirname(secretPath), { recursive: true });
  writeFileSync(secretPath, generated + "\n", { encoding: "utf8", mode: 0o600 });
  try { chmodSync(secretPath, 0o600); } catch {}
  return generated;
}

export class OAuthStore {
  private data: OAuthStoreFile = { clients: Object.create(null), accessTokens: {}, refreshTokens: {} };
  private loaded = false;
  private loadError = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private readonly usedClusterCodes = new Map<string, number>();
  private readonly csrfTokens = new Map<string, CsrfTokenRecord>();
  private readonly usedCsrfTokens = new Map<string, number>();
  private readonly googleAuthStates = new Map<string, GoogleAuthStateRecord>();
  private readonly usedGoogleAuthStates = new Map<string, number>();
  private readonly oauthClientId: string;
  private readonly oauthClientName: string;
  private readonly oauthClientSecret: string;
  private readonly oauthRedirectUris: string[];

  constructor(
    private readonly file = process.env.NOMSOD_OAUTH_STORE_PATH || path.resolve("data", "oauth.json"),
    private readonly clusterKey = resolveClusterKey(),
    private readonly rootDir = process.cwd()
  ) {
    this.oauthClientId = (process.env.NOMSOD_OAUTH_CLIENT_ID || process.env.NOMSOD_GEMINI_CLIENT_ID || "nomsod-mcp").trim();
    this.oauthClientName = (process.env.NOMSOD_OAUTH_CLIENT_NAME || "Nomsod MCP").trim();
    this.oauthClientSecret = loadOrCreateGeminiClientSecret(this.rootDir, this.clusterKey);
    this.oauthRedirectUris = (process.env.NOMSOD_OAUTH_REDIRECT_URIS || "")
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
  }

  private hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  hasLoadError(): boolean {
    return this.loadError;
  }

  private parseRevokedClusterTokens(raw: unknown): Record<string, number> {
    if (raw === undefined) return {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("OAuthStore revokedClusterTokens must be a JSON object");
    }
    const clean: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`OAuthStore revokedClusterTokens entry "${key}" must be a finite number`);
      }
      clean[key] = value;
    }
    return clean;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = await fs.readFile(this.file, "utf8");
        const parsed = JSON.parse(raw) as OAuthStoreFile;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("OAuthStore file root must be a JSON object");
        }
        const cleanClients: Record<string, OAuthClientRecord> = Object.create(null);
        if (parsed.clients && typeof parsed.clients === "object" && !Array.isArray(parsed.clients)) {
          for (const [key, val] of Object.entries(parsed.clients)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
            cleanClients[key] = val;
          }
        }
        const revokedClusterTokens = this.parseRevokedClusterTokens(parsed.revokedClusterTokens);
        this.data = {
          clients: cleanClients,
          accessTokens: parsed.accessTokens || {},
          refreshTokens: parsed.refreshTokens || {},
          revokedClusterTokens
        };
        this.loadError = false;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        this.data = { clients: Object.create(null), accessTokens: {}, refreshTokens: {}, revokedClusterTokens: {} };
        if (code === "ENOENT") {
          this.loadError = false;
        } else {
          this.loadError = true;
          console.error(
            `[oauth-store] failed to load ${this.file}; entering fail-closed mode:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      this.prune();
      this.loaded = true;
    })().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private ensureLoadedSync(): void {
    if (this.loaded) return;
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as OAuthStoreFile;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("OAuthStore file root must be a JSON object");
        }
        const cleanClients: Record<string, OAuthClientRecord> = Object.create(null);
        if (parsed.clients && typeof parsed.clients === "object" && !Array.isArray(parsed.clients)) {
          for (const [key, val] of Object.entries(parsed.clients)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
            cleanClients[key] = val;
          }
        }
        const revokedClusterTokens = this.parseRevokedClusterTokens(parsed.revokedClusterTokens);
        this.data = {
          clients: cleanClients,
          accessTokens: parsed.accessTokens || {},
          refreshTokens: parsed.refreshTokens || {},
          revokedClusterTokens
        };
      }
      this.loadError = false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      this.data = { clients: Object.create(null), accessTokens: {}, refreshTokens: {}, revokedClusterTokens: {} };
      if (code === "ENOENT") {
        this.loadError = false;
      } else {
        this.loadError = true;
        console.error(
          `[oauth-store] failed to load ${this.file} synchronously; entering fail-closed mode:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    this.prune();
    this.loaded = true;
  }

  isRevokedTokenSync(tokenKey: string, now = Date.now()): boolean {
    if (!tokenKey) return false;
    this.ensureLoadedSync();
    if (this.loadError) return true;
    const exp = this.data.revokedClusterTokens?.[tokenKey];
    if (typeof exp !== "number") return false;
    if (exp > now) return true;
    delete this.data.revokedClusterTokens![tokenKey];
    return false;
  }

  async revokeTokenKey(tokenKey: string, expiresAtMs: number): Promise<void> {
    if (
      !tokenKey ||
      tokenKey === "__proto__" ||
      tokenKey === "constructor" ||
      tokenKey === "prototype" ||
      tokenKey.length > 160
    ) {
      return;
    }
    const now = Date.now();
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return;
    this.ensureLoadedSync();
    if (!this.data.revokedClusterTokens) this.data.revokedClusterTokens = {};
    this.data.revokedClusterTokens[tokenKey] = Math.min(expiresAtMs, now + MAX_REVOKED_TTL_MS);
    this.prune();
    await this.persist();
  }

  exportRevokedTokens(now = Date.now()): Record<string, number> {
    this.ensureLoadedSync();
    const out: Record<string, number> = {};
    const map = this.data.revokedClusterTokens;
    if (!map) return out;
    for (const [key, exp] of Object.entries(map)) {
      if (typeof exp === "number" && Number.isFinite(exp) && exp > now) {
        out[key] = exp;
      }
    }
    return out;
  }

  async mergeRevokedTokens(entries: unknown, now = Date.now()): Promise<number> {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return 0;
    this.ensureLoadedSync();
    if (!this.data.revokedClusterTokens) this.data.revokedClusterTokens = {};
    const maxExp = now + MAX_REVOKED_TTL_MS;
    let applied = 0;
    for (const [key, rawExp] of Object.entries(entries as Record<string, unknown>)) {
      if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (key.length > 160) continue;
      if (typeof rawExp !== "number" || !Number.isFinite(rawExp) || rawExp <= now) continue;
      const clampedExp = Math.min(rawExp, maxExp);
      const existing = this.data.revokedClusterTokens[key] ?? 0;
      if (clampedExp > existing) {
        this.data.revokedClusterTokens[key] = clampedExp;
        applied += 1;
      }
    }
    if (applied > 0) {
      this.prune();
      await this.persist();
    }
    return applied;
  }

  private consumeReplayOnce(map: Map<string, number>, token: string, expiresAt: number, now: number): boolean {
    for (const [k, exp] of map) {
      if (exp <= now) map.delete(k);
    }
    const tokenHash = this.hash(token);
    if (map.has(tokenHash)) return false;
    if (map.size >= 4096) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
    map.set(tokenHash, expiresAt);
    return true;
  }

  private prune(): void {
    const now = Date.now();
    for (const [key, record] of Object.entries(this.data.accessTokens)) {
      if (record.expiresAt <= now) delete this.data.accessTokens[key];
    }
    for (const [key, record] of Object.entries(this.data.refreshTokens)) {
      if (record.expiresAt <= now) delete this.data.refreshTokens[key];
    }
    for (const [key, record] of this.authCodes) {
      if (record.expiresAt <= now) this.authCodes.delete(key);
    }
    for (const [key, expiresAt] of this.usedClusterCodes) {
      if (expiresAt <= now) this.usedClusterCodes.delete(key);
    }
    for (const [key, record] of this.csrfTokens) {
      if (record.expiresAt <= now) this.csrfTokens.delete(key);
    }
    for (const [key, expiresAt] of this.usedCsrfTokens) {
      if (expiresAt <= now) this.usedCsrfTokens.delete(key);
    }
    for (const [key, record] of this.googleAuthStates) {
      if (record.expiresAt <= now) this.googleAuthStates.delete(key);
    }
    for (const [key, expiresAt] of this.usedGoogleAuthStates) {
      if (expiresAt <= now) this.usedGoogleAuthStates.delete(key);
    }
    if (this.data.revokedClusterTokens) {
      for (const [key, expiresAt] of Object.entries(this.data.revokedClusterTokens)) {
        if (typeof expiresAt !== "number" || expiresAt <= now) {
          delete this.data.revokedClusterTokens[key];
        }
      }
    }
  }

  private async persist(): Promise<void> {
    if (this.loadError) {
      throw new Error("Refusing to persist OAuthStore while in fail-closed loadError state");
    }
    this.prune();
    const snapshot = JSON.stringify(this.data, null, 2);
    const nextWrite = this.writeChain
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
        await fs.writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
        try { await fs.chmod(tmp, 0o600); } catch {}
        try {
          let lastErr: unknown;
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              await fs.rename(tmp, this.file);
              lastErr = undefined;
              break;
            } catch (err) {
              const code = (err as NodeJS.ErrnoException)?.code;
              if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < 4) {
                lastErr = err;
                await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
                continue;
              }
              throw err;
            }
          }
          if (lastErr) throw lastErr;
        } catch (err) {
          try { await fs.unlink(tmp); } catch {}
          throw err;
        }
      });
    this.writeChain = nextWrite.catch(() => {});
    return nextWrite;
  }

  async registerClient(input: {
    redirectUris: string[];
    clientName?: string;
    clientSecret?: string;
  }): Promise<OAuthClientRecord> {
    await this.load();
    const createdAt = new Date().toISOString();

    if (this.clusterKey && !input.clientSecret) {
      const payload: ClusterClientPayload = {
        redirectUris: [...new Set(input.redirectUris)],
        clientName: input.clientName,
        createdAt
      };
      const clientId = signClusterToken("nmc2", payload, this.clusterKey);
      return { clientId, ...payload };
    }

    const clientId = "nmc_" + randomBytes(24).toString("base64url");
    const record: OAuthClientRecord = {
      clientId,
      redirectUris: [...new Set(input.redirectUris)],
      clientName: input.clientName,
      clientSecret: input.clientSecret,
      createdAt
    };
    this.data.clients[clientId] = record;
    const clientEntries = Object.entries(this.data.clients);
    if (clientEntries.length > MAX_DYNAMIC_CLIENTS) {
      clientEntries.sort((a, b) => (a[1].createdAt || "").localeCompare(b[1].createdAt || ""));
      const toRemove = clientEntries.length - MAX_DYNAMIC_CLIENTS;
      for (let i = 0; i < toRemove; i += 1) {
        delete this.data.clients[clientEntries[i]![0]];
      }
    }
    await this.persist();
    return record;
  }

  async adoptLegacyClient(
    clientId: string,
    redirectUri: string,
    clientName = "ChatGPT legacy client"
  ): Promise<OAuthClientRecord> {
    if (!clientId || clientId === "__proto__" || clientId === "constructor" || clientId === "prototype") {
      throw new Error("Invalid OAuth clientId.");
    }
    await this.load();

    const existing = Object.hasOwn(this.data.clients, clientId)
      ? this.data.clients[clientId]
      : undefined;
    if (existing) {
      if (!existing.redirectUris.includes(redirectUri)) {
        if (existing.redirectUris.length >= 16) {
          existing.redirectUris.shift();
        }
        existing.redirectUris.push(redirectUri);
        await this.persist();
      }
      return existing;
    }

    const record: OAuthClientRecord = {
      clientId,
      redirectUris: [redirectUri],
      clientName,
      createdAt: new Date().toISOString()
    };
    this.data.clients[clientId] = record;
    const clientEntries = Object.entries(this.data.clients);
    if (clientEntries.length > MAX_DYNAMIC_CLIENTS) {
      clientEntries.sort((a, b) => (a[1].createdAt || "").localeCompare(b[1].createdAt || ""));
      const toRemove = clientEntries.length - MAX_DYNAMIC_CLIENTS;
      for (let i = 0; i < toRemove; i += 1) {
        delete this.data.clients[clientEntries[i]![0]];
      }
    }
    await this.persist();
    return record;
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | undefined> {
    await this.load();

    if (clientId && (clientId === this.oauthClientId || clientId === "gemini-enterprise")) {
      return {
        clientId,
        clientSecret: this.oauthClientSecret,
        clientName: this.oauthClientName,
        redirectUris: [...this.oauthRedirectUris],
        createdAt: "2026-10-14T00:00:00.000Z"
      };
    }

    if (this.clusterKey && clientId.startsWith("nmc2.")) {
      const payload = verifyClusterToken<ClusterClientPayload>(clientId, "nmc2", this.clusterKey);
      if (!payload || !Array.isArray(payload.redirectUris)) return undefined;
      return {
        clientId,
        redirectUris: payload.redirectUris,
        clientName: payload.clientName,
        createdAt: payload.createdAt
      };
    }

    return Object.hasOwn(this.data.clients, clientId)
      ? this.data.clients[clientId]
      : undefined;
  }

  getOAuthClientCredentials(): { clientId: string; clientSecret: string } {
    return {
      clientId: this.oauthClientId,
      clientSecret: this.oauthClientSecret
    };
  }

  getGeminiCredentials(): { clientId: string; clientSecret: string } {
    return this.getOAuthClientCredentials();
  }

  async issueAuthorizationCode(record: AuthCodeRecord): Promise<string> {
    await this.load();

    if (this.clusterKey) {
      const ttlSeconds = Math.max(1, Math.ceil((record.expiresAt - Date.now()) / 1000));
      return signClusterToken("nac2", record, this.clusterKey, ttlSeconds);
    }

    const code = "nmc_code_" + randomBytes(24).toString("base64url");
    if (this.authCodes.size >= MAX_NON_CLUSTER_EPHEMERAL) {
      const oldest = this.authCodes.keys().next().value;
      if (oldest) this.authCodes.delete(oldest);
    }
    this.authCodes.set(code, record);
    return code;
  }

  async consumeAuthorizationCode(
    code: string,
    validate?: (record: AuthCodeRecord) => boolean
  ): Promise<AuthCodeRecord | undefined> {
    await this.load();
    if (this.loadError) return undefined;

    if (this.clusterKey && code.startsWith("nac2.")) {
      const record = verifyClusterToken<AuthCodeRecord>(code, "nac2", this.clusterKey);
      const now = Date.now();
      if (!record || record.expiresAt <= now) return undefined;
      for (const [k, exp] of this.usedClusterCodes) {
        if (exp <= now) this.usedClusterCodes.delete(k);
      }
      const codeHash = this.hash(code);
      if (this.usedClusterCodes.has(codeHash)) return undefined;
      if (this.data.revokedClusterTokens && (this.data.revokedClusterTokens[codeHash] ?? 0) > now) {
        return undefined;
      }
      if (validate && !validate(record)) {
        return undefined;
      }
      if (this.usedClusterCodes.size >= 4096) {
        const oldest = this.usedClusterCodes.keys().next().value;
        if (oldest) this.usedClusterCodes.delete(oldest);
      }
      this.usedClusterCodes.set(codeHash, record.expiresAt);
      if (!this.data.revokedClusterTokens) this.data.revokedClusterTokens = {};
      this.data.revokedClusterTokens[codeHash] = record.expiresAt;
      await this.persist();
      return record;
    }

    const record = this.authCodes.get(code);
    if (!record || record.expiresAt <= Date.now()) {
      this.authCodes.delete(code);
      return undefined;
    }
    if (validate && !validate(record)) {
      return undefined;
    }
    this.authCodes.delete(code);
    return record;
  }

  issueCsrfToken(
    clientId: string,
    redirectUri: string,
    ttlSeconds = 1800,
    binding?: CsrfTokenBinding
  ): string {
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;
    const record: CsrfTokenRecord = {
      clientId,
      redirectUri,
      expiresAt,
      ...(binding?.browserBind !== undefined ? { browserBind: binding.browserBind } : {}),
      ...(binding?.codeChallenge !== undefined ? { codeChallenge: binding.codeChallenge } : {}),
      ...(binding?.scope !== undefined ? { scope: binding.scope } : {}),
      ...(binding?.resource !== undefined ? { resource: binding.resource } : {}),
      ...(binding?.state !== undefined ? { state: binding.state } : {})
    };
    if (this.clusterKey) {
      return signClusterToken("ncs1", record, this.clusterKey, ttlSeconds);
    }
    for (const [k, v] of this.csrfTokens) {
      if (v.expiresAt <= now) this.csrfTokens.delete(k);
    }
    if (this.csrfTokens.size >= MAX_NON_CLUSTER_EPHEMERAL) {
      const oldest = this.csrfTokens.keys().next().value;
      if (oldest) this.csrfTokens.delete(oldest);
    }
    const token = "ncs_" + randomBytes(24).toString("base64url");
    this.csrfTokens.set(token, record);
    return token;
  }

  private verifyCsrfBinding(
    record: CsrfTokenRecord,
    expected?: CsrfTokenBinding
  ): CsrfConsumeResult | null {
    if (record.browserBind !== undefined) {
      const actual = expected?.browserBind || "";
      const a = createHash("sha256").update(record.browserBind).digest();
      const b = createHash("sha256").update(actual).digest();
      if (!actual || !timingSafeEqual(a, b)) {
        return { ok: false, reason: "cookie_mismatch" };
      }
    }
    if (record.codeChallenge !== undefined && (expected?.codeChallenge ?? "") !== record.codeChallenge) {
      return { ok: false, reason: "binding_mismatch" };
    }
    if (record.scope !== undefined && (expected?.scope ?? "") !== record.scope) {
      return { ok: false, reason: "binding_mismatch" };
    }
    if (record.resource !== undefined && (expected?.resource ?? "") !== record.resource) {
      return { ok: false, reason: "binding_mismatch" };
    }
    if (record.state !== undefined && (expected?.state ?? "") !== record.state) {
      return { ok: false, reason: "binding_mismatch" };
    }
    return null;
  }

  consumeCsrfTokenDetailed(
    token: string,
    clientId: string,
    redirectUri: string,
    expectedBinding?: CsrfTokenBinding
  ): CsrfConsumeResult {
    if (!token) return { ok: false, reason: "empty" };
    const now = Date.now();
    if (this.clusterKey) {
      if (!token.startsWith("ncs1.")) return { ok: false, reason: "bad_prefix" };
      const payload = verifyClusterToken<CsrfTokenRecord>(
        token,
        "ncs1",
        this.clusterKey
      );
      if (!payload) return { ok: false, reason: "verify_failed" };
      if (payload.expiresAt <= now) return { ok: false, reason: "expired" };
      if (payload.clientId !== clientId) return { ok: false, reason: "client_mismatch" };
      if (payload.redirectUri !== redirectUri) return { ok: false, reason: "redirect_mismatch" };
      const bindingErr = this.verifyCsrfBinding(payload, expectedBinding);
      if (bindingErr) return bindingErr;
      for (const [k, exp] of this.usedCsrfTokens) {
        if (exp <= now) this.usedCsrfTokens.delete(k);
      }
      const hash = this.hash(token);
      if (this.usedCsrfTokens.has(hash)) return { ok: false, reason: "already_used" };
      if (this.usedCsrfTokens.size >= 4096) {
        const oldest = this.usedCsrfTokens.keys().next().value;
        if (oldest) this.usedCsrfTokens.delete(oldest);
      }
      this.usedCsrfTokens.set(hash, payload.expiresAt);
      return { ok: true };
    }
    const record = this.csrfTokens.get(token);
    this.csrfTokens.delete(token);
    if (!record) return { ok: false, reason: "not_in_memory" };
    if (record.expiresAt <= now) return { ok: false, reason: "expired" };
    if (record.clientId !== clientId) return { ok: false, reason: "client_mismatch" };
    if (record.redirectUri !== redirectUri) return { ok: false, reason: "redirect_mismatch" };
    const bindingErr = this.verifyCsrfBinding(record, expectedBinding);
    if (bindingErr) return bindingErr;
    return { ok: true };
  }

  consumeCsrfToken(
    token: string,
    clientId: string,
    redirectUri: string,
    expectedBinding?: CsrfTokenBinding
  ): boolean {
    return this.consumeCsrfTokenDetailed(token, clientId, redirectUri, expectedBinding).ok;
  }

  issueGoogleAuthState(record: Omit<GoogleAuthStateRecord, "expiresAt">, ttlSeconds = 600): string {
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;
    const fullRecord: GoogleAuthStateRecord = { ...record, expiresAt };
    if (this.clusterKey) {
      return signClusterToken("ngo1", fullRecord, this.clusterKey, ttlSeconds);
    }
    for (const [k, v] of this.googleAuthStates) {
      if (v.expiresAt <= now) this.googleAuthStates.delete(k);
    }
    if (this.googleAuthStates.size >= MAX_NON_CLUSTER_EPHEMERAL) {
      const oldest = this.googleAuthStates.keys().next().value;
      if (oldest) this.googleAuthStates.delete(oldest);
    }
    const token = "ngo_" + randomBytes(24).toString("base64url");
    this.googleAuthStates.set(token, fullRecord);
    return token;
  }

  consumeGoogleAuthState(token: string): GoogleAuthStateRecord | undefined {
    if (!token) return undefined;
    const now = Date.now();
    if (this.clusterKey && token.startsWith("ngo1.")) {
      const record = verifyClusterToken<GoogleAuthStateRecord>(token, "ngo1", this.clusterKey);
      if (!record || record.expiresAt <= now) return undefined;
      if (!this.consumeReplayOnce(this.usedGoogleAuthStates, token, record.expiresAt, now)) {
        return undefined;
      }
      return record;
    }
    const record = this.googleAuthStates.get(token);
    this.googleAuthStates.delete(token);
    if (!record || record.expiresAt <= now) return undefined;
    return record;
  }

  async issueTokens(clientId: string, scope: string, resource: string, email?: string): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
  }> {
    await this.load();
    const expiresIn = resolveAccessTokenTtlSeconds();
    const refreshTtlSeconds = Math.max(30 * 24 * 3600, expiresIn * 2);
    const normalizedEmail =
      typeof email === "string" && email.trim() ? email.trim().toLowerCase() : undefined;

    if (this.clusterKey) {
      const accessPayload: ClusterTokenPayload = {
        clientId,
        scope,
        resource,
        ...(normalizedEmail ? { email: normalizedEmail } : {}),
        expiresAt: Date.now() + expiresIn * 1000
      };
      const refreshPayload: ClusterTokenPayload = {
        clientId,
        scope,
        resource,
        ...(normalizedEmail ? { email: normalizedEmail } : {}),
        expiresAt: Date.now() + refreshTtlSeconds * 1000
      };
      return {
        accessToken: signClusterToken("nma2", accessPayload, this.clusterKey, expiresIn),
        refreshToken: signClusterToken("nmr2", refreshPayload, this.clusterKey, refreshTtlSeconds),
        expiresIn
      };
    }

    const accessToken = "nma_" + randomBytes(32).toString("base64url");
    const refreshToken = "nmr_" + randomBytes(40).toString("base64url");
    this.data.accessTokens[this.hash(accessToken)] = {
      clientId,
      scope,
      resource,
      ...(normalizedEmail ? { email: normalizedEmail } : {}),
      expiresAt: Date.now() + expiresIn * 1000
    };
    this.data.refreshTokens[this.hash(refreshToken)] = {
      clientId,
      scope,
      resource,
      ...(normalizedEmail ? { email: normalizedEmail } : {}),
      expiresAt: Date.now() + refreshTtlSeconds * 1000
    };
    await this.persist();
    return { accessToken, refreshToken, expiresIn };
  }

  async peekRefreshTokenClientId(refreshToken: string): Promise<string | undefined> {
    if (!refreshToken) return undefined;
    await this.load();
    if (this.loadError) return undefined;
    if (this.clusterKey && refreshToken.startsWith("nmr2.")) {
      const record = verifyClusterToken<ClusterTokenPayload>(refreshToken, "nmr2", this.clusterKey);
      if (!record || record.expiresAt <= Date.now()) return undefined;
      return record.clientId;
    }
    const record = this.data.refreshTokens[this.hash(refreshToken)];
    if (!record || record.expiresAt <= Date.now()) return undefined;
    return record.clientId;
  }

  async rotateRefreshToken(refreshToken: string, clientId?: string, resource?: string): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    scope: string;
    resource: string;
  } | undefined> {
    await this.load();
    if (this.loadError) return undefined;

    if (this.clusterKey && refreshToken.startsWith("nmr2.")) {
      const record = verifyClusterToken<ClusterTokenPayload>(refreshToken, "nmr2", this.clusterKey);
      const now = Date.now();
      if (!record || record.expiresAt <= now) return undefined;
      if (clientId && record.clientId !== clientId) return undefined;
      if (resource && record.resource !== resource) return undefined;
      const key = this.hash(refreshToken);
      if (this.data.revokedClusterTokens && (this.data.revokedClusterTokens[key] ?? 0) > now) {
        return undefined;
      }
      if (!this.data.revokedClusterTokens) this.data.revokedClusterTokens = {};
      this.data.revokedClusterTokens[key] = record.expiresAt;
      await this.persist();

      const next = await this.issueTokens(record.clientId, record.scope, record.resource, record.email);
      return { ...next, scope: record.scope, resource: record.resource };
    }

    const key = this.hash(refreshToken);
    const record = this.data.refreshTokens[key];
    if (!record || record.expiresAt <= Date.now()) return undefined;
    if (clientId && record.clientId !== clientId) return undefined;
    if (resource && record.resource !== resource) return undefined;
    delete this.data.refreshTokens[key];
    await this.persist();

    const next = await this.issueTokens(record.clientId, record.scope, record.resource, record.email);
    return { ...next, scope: record.scope, resource: record.resource };
  }

  async revokeAccessToken(accessToken: string): Promise<boolean> {
    if (!accessToken) return false;
    await this.load();
    const tokenHash = this.hash(accessToken);
    if (this.clusterKey && accessToken.startsWith("nma2.")) {
      const record = verifyClusterToken<ClusterTokenPayload>(accessToken, "nma2", this.clusterKey);
      if (!record || record.expiresAt <= Date.now()) return false;
      if (!this.data.revokedClusterTokens) this.data.revokedClusterTokens = {};
      this.data.revokedClusterTokens[tokenHash] = record.expiresAt;
      await this.persist();
      return true;
    }
    if (Object.hasOwn(this.data.accessTokens, tokenHash)) {
      delete this.data.accessTokens[tokenHash];
      await this.persist();
      return true;
    }
    return false;
  }

  async verifyAccessToken(
    accessToken: string,
    resource?: string,
    requiredScopes: string[] = []
  ): Promise<TokenRecord | undefined> {
    await this.load();
    if (this.loadError) return undefined;

    let record: TokenRecord | undefined;
    const now = Date.now();

    if (this.clusterKey && accessToken.startsWith("nma2.")) {
      const tokenHash = this.hash(accessToken);
      if (this.data.revokedClusterTokens && (this.data.revokedClusterTokens[tokenHash] ?? 0) > now) {
        return undefined;
      }
      record = verifyClusterToken<ClusterTokenPayload>(accessToken, "nma2", this.clusterKey);
    } else {
      record = this.data.accessTokens[this.hash(accessToken)];
    }

    if (!record || record.expiresAt <= now) return undefined;
    if (resource && record.resource !== resource) return undefined;

    const granted = new Set(record.scope.split(/\s+/).filter(Boolean));
    if (requiredScopes.some(scope => !granted.has(scope))) return undefined;

    return record;
  }
}

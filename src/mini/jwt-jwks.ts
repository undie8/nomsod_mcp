import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { normalizeMiniEmail } from "../shared/mini-types.js";
import { constantTimeStringEqual } from "./mini-policy.js";

const DEFAULT_JWKS_TTL_MS = 60 * 60_000;
const MIN_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_FETCH_TIMEOUT_MS = 10_000;
const MAX_JWKS_BYTES = 262_144;
const DEFAULT_CLOCK_SKEW_SEC = 60;

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

const ALLOWED_ASYMMETRIC_ALGS: Readonly<
  Record<string, { digest: string | null; ieeeP1363?: boolean }>
> = {
  RS256: { digest: "RSA-SHA256" },
  RS384: { digest: "RSA-SHA384" },
  RS512: { digest: "RSA-SHA512" },
  ES256: { digest: "SHA256", ieeeP1363: true },
  ES384: { digest: "SHA384", ieeeP1363: true },
  ES512: { digest: "SHA512", ieeeP1363: true },
  EdDSA: { digest: null }
};

export interface JwkKeyEntry extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export interface JwksKeySource {
  getKey(kid?: string): Promise<KeyObject[]>;
}

export class JwksCache implements JwksKeySource {
  private readonly jwksUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private keysByKid = new Map<string, KeyObject>();
  private allKeys: KeyObject[] = [];
  private fetchedAtMs = 0;

  constructor(options: {
    jwksUrl: string;
    fetchImpl?: typeof fetch;
    ttlMs?: number;
    cooldownMs?: number;
    now?: () => number;
  }) {
    this.jwksUrl = options.jwksUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.ttlMs = options.ttlMs ?? DEFAULT_JWKS_TTL_MS;
    this.cooldownMs = options.cooldownMs ?? MIN_REFRESH_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  static fromStaticKeys(entries: ReadonlyArray<JwkKeyEntry>): JwksKeySource {
    const byKid = new Map<string, KeyObject>();
    const all: KeyObject[] = [];
    for (const entry of entries) {
      const keyObj = createPublicKey({ key: entry, format: "jwk" });
      all.push(keyObj);
      if (typeof entry.kid === "string" && entry.kid) {
        byKid.set(entry.kid, keyObj);
      }
    }
    return {
      async getKey(kid?: string): Promise<KeyObject[]> {
        if (kid) {
          const exact = byKid.get(kid);
          return exact ? [exact] : [];
        }
        return all;
      }
    };
  }

  async getKey(kid?: string): Promise<KeyObject[]> {
    const nowMs = this.now();
    const expired = this.fetchedAtMs === 0 || nowMs - this.fetchedAtMs >= this.ttlMs;
    if (expired) {
      await this.refresh(nowMs);
    }
    if (kid) {
      const hit = this.keysByKid.get(kid);
      if (hit) return [hit];
      if (!expired && nowMs - this.fetchedAtMs >= this.cooldownMs) {
        await this.refresh(nowMs);
        const retry = this.keysByKid.get(kid);
        return retry ? [retry] : [];
      }
      return [];
    }
    return this.allKeys;
  }

  private async refresh(nowMs: number): Promise<void> {
    const resp = await this.fetchImpl(this.jwksUrl, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS)
    });
    if (!resp.ok) {
      throw new Error(`JWKS fetch failed (${resp.status})`);
    }
    const text = await resp.text();
    if (Buffer.byteLength(text, "utf8") > MAX_JWKS_BYTES) {
      throw new Error("JWKS payload exceeds size limit");
    }
    const parsed: unknown = JSON.parse(text);
    const keys =
      typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { keys?: unknown }).keys)
        ? ((parsed as { keys: unknown[] }).keys as JwkKeyEntry[])
        : null;
    if (!keys) {
      throw new Error("Invalid JWKS response shape");
    }
    const nextByKid = new Map<string, KeyObject>();
    const nextAll: KeyObject[] = [];
    for (const entry of keys) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.use && entry.use !== "sig") continue;
      try {
        const keyObj = createPublicKey({ key: entry, format: "jwk" });
        nextAll.push(keyObj);
        if (typeof entry.kid === "string" && entry.kid) {
          nextByKid.set(entry.kid, keyObj);
        }
      } catch {
        // Skip unsupported JWK entries while keeping valid signing keys usable.
      }
    }
    this.keysByKid = nextByKid;
    this.allKeys = nextAll;
    this.fetchedAtMs = nowMs;
  }
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function verifyAsymmetricJwt(
  token: string,
  jwks: JwksKeySource,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = DEFAULT_CLOCK_SKEW_SEC
): Promise<
  | { ok: true; header: Record<string, unknown>; payload: Record<string, unknown> }
  | { ok: false; reason: string }
> {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, reason: "malformed_jwt" };
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { ok: false, reason: "malformed_jwt" };
  }
  const alg = typeof header.alg === "string" ? header.alg : "";
  const algSpec = ALLOWED_ASYMMETRIC_ALGS[alg];
  if (!algSpec) {
    return { ok: false, reason: "disallowed_alg" };
  }
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  let candidates: KeyObject[];
  try {
    candidates = await jwks.getKey(kid);
  } catch {
    return { ok: false, reason: "jwks_unavailable" };
  }
  if (candidates.length === 0) {
    return { ok: false, reason: "unknown_kid" };
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const signature = Buffer.from(sigB64, "base64url");
  let signatureValid = false;
  for (const key of candidates) {
    try {
      const ok = algSpec.ieeeP1363
        ? verify(algSpec.digest, signingInput, { key, dsaEncoding: "ieee-p1363" }, signature)
        : verify(algSpec.digest, signingInput, key, signature);
      if (ok) {
        signatureValid = true;
        break;
      }
    } catch {
      // Try remaining key candidate when kid was omitted.
    }
  }
  if (!signatureValid) {
    return { ok: false, reason: "invalid_signature" };
  }

  if (typeof payload.exp !== "number" || payload.exp <= nowSec - clockSkewSec) {
    return { ok: false, reason: "token_expired" };
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > nowSec + clockSkewSec)) {
    return { ok: false, reason: "token_not_yet_valid" };
  }
  return { ok: true, header, payload };
}

export async function verifyGoogleIdToken(params: {
  idToken: string;
  expectedClientId: string;
  expectedNonce: string;
  jwks: JwksKeySource;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<
  | { ok: true; email: string; googleSub: string; emailVerified: true }
  | { ok: false; reason: string }
> {
  const verified = await verifyAsymmetricJwt(
    params.idToken,
    params.jwks,
    params.nowSec,
    params.clockSkewSec
  );
  if (!verified.ok) return verified;

  const { payload } = verified;
  if (payload.iss !== "https://accounts.google.com" && payload.iss !== "accounts.google.com") {
    return { ok: false, reason: "invalid_issuer" };
  }
  if (typeof payload.aud !== "string" || !constantTimeStringEqual(payload.aud, params.expectedClientId)) {
    return { ok: false, reason: "invalid_audience" };
  }
  if (typeof payload.nonce !== "string" || !constantTimeStringEqual(payload.nonce, params.expectedNonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (payload.email_verified !== true) {
    return { ok: false, reason: "email_unverified" };
  }
  if (typeof payload.sub !== "string" || payload.sub.trim().length === 0 || payload.sub.length > 255) {
    return { ok: false, reason: "invalid_sub" };
  }
  if (typeof payload.email !== "string") {
    return { ok: false, reason: "missing_email" };
  }
  let email: string;
  try {
    email = normalizeMiniEmail(payload.email);
  } catch {
    return { ok: false, reason: "invalid_email" };
  }
  return { ok: true, email, googleSub: payload.sub.trim(), emailVerified: true };
}

export async function verifyCloudflareAccessJwt(params: {
  token: string;
  teamDomain: string;
  expectedAud: string;
  jwks: JwksKeySource;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<{ ok: true; email: string; sub?: string } | { ok: false; reason: string }> {
  const verified = await verifyAsymmetricJwt(
    params.token,
    params.jwks,
    params.nowSec,
    params.clockSkewSec
  );
  if (!verified.ok) return verified;

  const { payload } = verified;
  const cleanTeam = params.teamDomain.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const expectedIss = `https://${cleanTeam}`;
  if (payload.iss !== expectedIss) {
    return { ok: false, reason: "invalid_issuer" };
  }
  const audMatches =
    (typeof payload.aud === "string" && constantTimeStringEqual(payload.aud, params.expectedAud)) ||
    (Array.isArray(payload.aud) &&
      payload.aud.some(
        item => typeof item === "string" && constantTimeStringEqual(item, params.expectedAud)
      ));
  if (!audMatches) {
    return { ok: false, reason: "invalid_audience" };
  }
  if (typeof payload.email !== "string") {
    return { ok: false, reason: "missing_email" };
  }
  let email: string;
  try {
    email = normalizeMiniEmail(payload.email);
  } catch {
    return { ok: false, reason: "invalid_email" };
  }
  const sub = typeof payload.sub === "string" && payload.sub.trim() ? payload.sub.trim() : undefined;
  return { ok: true, email, ...(sub ? { sub } : {}) };
}

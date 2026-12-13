import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject
} from "node:crypto";
import {
  MINI_ADMIN_RPC_HEADERS,
  MINI_ADMIN_RPC_MAX_BODY_BYTES,
  MINI_ADMIN_RPC_MAX_SKEW_MS,
  buildAdminRpcCanonicalRequest,
  buildAdminRpcCanonicalResponse
} from "./mini-contracts.js";

export const MINI_ADMIN_RPC_ACTOR_HEADER = "x-nomsod-admin-actor";
export const CF_ACCESS_CLIENT_ID_HEADER = "cf-access-client-id";
export const CF_ACCESS_CLIENT_SECRET_HEADER = "cf-access-client-secret";
export const MINI_ADMIN_RPC_MIN_NONCE_BYTES = 16;

const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22,128}$/;
const UNIX_MS_RE = /^[0-9]{12,16}$/;
const SIG_B64URL_RE = /^[A-Za-z0-9_-]{86,90}$/;

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface SignedAdminRpcResponseEnvelope {
  keyId: string;
  ts: string;
  reqNonce: string;
  payloadJson: string;
  sig: string;
}

export interface GeneratedAdminRpcKeyPair {
  publicKey: KeyObject;
  privateKey: KeyObject;
  publicKeyPem: string;
  privateKeyPem: string;
  publicKeyRawBase64Url: string;
  privateKeyRawBase64Url: string;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  const hashA = createHash("sha256").update(bufA).digest();
  const hashB = createHash("sha256").update(bufB).digest();
  const digestEq = timingSafeEqual(hashA, hashB);
  return digestEq && bufA.byteLength === bufB.byteLength;
}

export function readSingleHeader(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string
): string | null {
  const raw = headers[name.toLowerCase()];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePemInput(raw: string): string {
  return raw.trim().replace(/\\n/g, "\n");
}

export function importEd25519PrivateKey(raw: string): KeyObject {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Ed25519 private key is empty");
  }
  let key: KeyObject;
  if (trimmed.includes("BEGIN PRIVATE KEY")) {
    key = createPrivateKey({ key: normalizePemInput(trimmed), format: "pem" });
  } else {
    const seed = Buffer.from(trimmed, "base64url");
    if (seed.byteLength !== 32) {
      throw new Error("Raw Ed25519 private key must decode to 32 bytes");
    }
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
    key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected ed25519 private key, got ${key.asymmetricKeyType ?? "unknown"}`);
  }
  return key;
}

export function importEd25519PublicKey(raw: string): KeyObject {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Ed25519 public key is empty");
  }
  let key: KeyObject;
  if (trimmed.includes("BEGIN PUBLIC KEY")) {
    key = createPublicKey({ key: normalizePemInput(trimmed), format: "pem" });
  } else {
    const pub = Buffer.from(trimmed, "base64url");
    if (pub.byteLength !== 32) {
      throw new Error("Raw Ed25519 public key must decode to 32 bytes");
    }
    const der = Buffer.concat([ED25519_SPKI_PREFIX, pub]);
    key = createPublicKey({ key: der, format: "der", type: "spki" });
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected ed25519 public key, got ${key.asymmetricKeyType ?? "unknown"}`);
  }
  return key;
}

export function generateAdminRpcKeyPair(): GeneratedAdminRpcKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const pkcs8Der = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    publicKey,
    privateKey,
    publicKeyPem,
    privateKeyPem,
    publicKeyRawBase64Url: spkiDer.subarray(spkiDer.byteLength - 32).toString("base64url"),
    privateKeyRawBase64Url: pkcs8Der.subarray(pkcs8Der.byteLength - 32).toString("base64url")
  };
}

/**
 * Parses a multi-keyId Ed25519 public keyring encoded either as a JSON object
 * (`{"kid1":"<pem-or-b64url>"}`) or comma-separated `kid1=<b64url>,kid2=<b64url>`.
 */
export function parseAdminRpcPublicKeyring(raw: string): Map<string, KeyObject> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Admin RPC public keyring is empty");
  }
  const map = new Map<string, KeyObject>();
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Admin RPC public keyring JSON must be an object");
    }
    for (const [keyId, val] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = keyId.trim();
      if (!KEY_ID_RE.test(cleanId)) {
        throw new Error(`Invalid admin RPC keyId: "${keyId}"`);
      }
      if (typeof val !== "string") {
        throw new Error(`Admin RPC public key for "${cleanId}" must be a string`);
      }
      map.set(cleanId, importEd25519PublicKey(val));
    }
  } else {
    for (const item of trimmed.split(",")) {
      const pair = item.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        throw new Error("Admin RPC keyring entry must use keyId=publicKey format");
      }
      const cleanId = pair.slice(0, eq).trim();
      const rawKey = pair.slice(eq + 1).trim();
      if (!KEY_ID_RE.test(cleanId)) {
        throw new Error(`Invalid admin RPC keyId: "${cleanId}"`);
      }
      map.set(cleanId, importEd25519PublicKey(rawKey));
    }
  }
  if (map.size === 0) {
    throw new Error("Admin RPC public keyring contains no keys");
  }
  return map;
}

export function normalizeAdminRpcKeyring(
  input: ReadonlyMap<string, KeyObject | string> | Readonly<Record<string, KeyObject | string>>
): Map<string, KeyObject> {
  const out = new Map<string, KeyObject>();
  const entries = input instanceof Map ? Array.from(input.entries()) : Object.entries(input);
  for (const [rawId, keyOrStr] of entries) {
    const keyId = rawId.trim();
    if (!KEY_ID_RE.test(keyId)) {
      throw new Error(`Invalid admin RPC keyId: "${rawId}"`);
    }
    const key = typeof keyOrStr === "string" ? importEd25519PublicKey(keyOrStr) : keyOrStr;
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error(`Key "${keyId}" is not an Ed25519 key`);
    }
    out.set(keyId, key);
  }
  if (out.size === 0) {
    throw new Error("Admin RPC keyring must contain at least one key");
  }
  return out;
}

export function signAdminRpcRequest(params: {
  method: string;
  path: string;
  host: string;
  keyId: string;
  privateKey: KeyObject;
  rawBody: Buffer | string;
  tsMs?: number;
  nonce?: string;
  actorEmail?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}): { headers: Record<string, string>; ts: string; nonce: string; sig: string } {
  if (!KEY_ID_RE.test(params.keyId)) {
    throw new Error(`Invalid admin RPC keyId: "${params.keyId}"`);
  }
  const ts = String(Math.trunc(params.tsMs ?? Date.now()));
  const nonce = params.nonce ?? randomBytes(MINI_ADMIN_RPC_MIN_NONCE_BYTES).toString("base64url");
  if (!NONCE_RE.test(nonce)) {
    throw new Error("Admin RPC nonce must be at least 16 URL-safe random bytes");
  }
  const canonical = buildAdminRpcCanonicalRequest({
    method: params.method,
    path: params.path,
    host: params.host.trim().toLowerCase(),
    keyId: params.keyId,
    ts,
    nonce,
    rawBodySha256Hex: sha256Hex(params.rawBody)
  });
  const sig = cryptoSign(null, Buffer.from(canonical, "utf8"), params.privateKey).toString("base64url");
  const headers: Record<string, string> = {
    [MINI_ADMIN_RPC_HEADERS.KEY_ID]: params.keyId,
    [MINI_ADMIN_RPC_HEADERS.TIMESTAMP]: ts,
    [MINI_ADMIN_RPC_HEADERS.NONCE]: nonce,
    [MINI_ADMIN_RPC_HEADERS.SIGNATURE]: sig
  };
  if (params.actorEmail) {
    headers[MINI_ADMIN_RPC_ACTOR_HEADER] = params.actorEmail.trim().toLowerCase();
  }
  if (params.cfAccessClientId && params.cfAccessClientSecret) {
    headers[CF_ACCESS_CLIENT_ID_HEADER] = params.cfAccessClientId;
    headers[CF_ACCESS_CLIENT_SECRET_HEADER] = params.cfAccessClientSecret;
  }
  return { headers, ts, nonce, sig };
}

export type VerifyAdminRpcRequestResult =
  | { ok: true; keyId: string; ts: string; tsMs: number; nonce: string }
  | { ok: false; status: 401; code: string };

export function verifyAdminRpcRequestSignature(params: {
  method: string;
  path: string;
  host: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  rawBody: Buffer;
  keyring: ReadonlyMap<string, KeyObject>;
  nowMs: number;
  maxSkewMs?: number;
}): VerifyAdminRpcRequestResult {
  const keyId = readSingleHeader(params.headers, MINI_ADMIN_RPC_HEADERS.KEY_ID);
  const ts = readSingleHeader(params.headers, MINI_ADMIN_RPC_HEADERS.TIMESTAMP);
  const nonce = readSingleHeader(params.headers, MINI_ADMIN_RPC_HEADERS.NONCE);
  const sig = readSingleHeader(params.headers, MINI_ADMIN_RPC_HEADERS.SIGNATURE);

  if (!keyId || !ts || !nonce || !sig) {
    return { ok: false, status: 401, code: "missing_signature_headers" };
  }
  if (!KEY_ID_RE.test(keyId)) {
    return { ok: false, status: 401, code: "invalid_key_id" };
  }
  if (!UNIX_MS_RE.test(ts)) {
    return { ok: false, status: 401, code: "invalid_timestamp" };
  }
  const tsMs = Number(ts);
  const maxSkewMs = params.maxSkewMs ?? MINI_ADMIN_RPC_MAX_SKEW_MS;
  if (!Number.isSafeInteger(tsMs) || Math.abs(params.nowMs - tsMs) > maxSkewMs) {
    return { ok: false, status: 401, code: "timestamp_out_of_range" };
  }
  if (!NONCE_RE.test(nonce)) {
    return { ok: false, status: 401, code: "invalid_nonce" };
  }
  if (!SIG_B64URL_RE.test(sig)) {
    return { ok: false, status: 401, code: "invalid_signature_format" };
  }
  const publicKey = params.keyring.get(keyId);
  if (!publicKey) {
    return { ok: false, status: 401, code: "unknown_key_id" };
  }
  const sigBytes = Buffer.from(sig, "base64url");
  if (sigBytes.byteLength !== 64) {
    return { ok: false, status: 401, code: "invalid_signature_length" };
  }
  const canonical = buildAdminRpcCanonicalRequest({
    method: params.method,
    path: params.path,
    host: params.host.trim().toLowerCase(),
    keyId,
    ts,
    nonce,
    rawBodySha256Hex: sha256Hex(params.rawBody)
  });
  const valid = cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKey, sigBytes);
  if (!valid) {
    return { ok: false, status: 401, code: "signature_verification_failed" };
  }
  return { ok: true, keyId, ts, tsMs, nonce };
}

export function signAdminRpcResponse(params: {
  keyId: string;
  privateKey: KeyObject;
  reqNonce: string;
  payload: unknown;
  tsMs?: number;
  maxBytes?: number;
}): { envelope: SignedAdminRpcResponseEnvelope; serialized: string } {
  if (!KEY_ID_RE.test(params.keyId)) {
    throw new Error(`Invalid admin RPC server keyId: "${params.keyId}"`);
  }
  const ts = String(Math.trunc(params.tsMs ?? Date.now()));
  const payloadJson = JSON.stringify(params.payload);
  const canonical = buildAdminRpcCanonicalResponse({
    keyId: params.keyId,
    ts,
    reqNonce: params.reqNonce,
    payloadSha256Hex: sha256Hex(payloadJson)
  });
  const sig = cryptoSign(null, Buffer.from(canonical, "utf8"), params.privateKey).toString("base64url");
  const envelope: SignedAdminRpcResponseEnvelope = {
    keyId: params.keyId,
    ts,
    reqNonce: params.reqNonce,
    payloadJson,
    sig
  };
  const serialized = JSON.stringify(envelope);
  const maxBytes = params.maxBytes ?? MINI_ADMIN_RPC_MAX_BODY_BYTES;
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new Error("response_too_large");
  }
  return { envelope, serialized };
}

export type VerifyAdminRpcResponseResult =
  | { ok: true; keyId: string; tsMs: number; payload: unknown }
  | { ok: false; code: string };

export function verifyAdminRpcResponse(params: {
  rawResponse: Buffer | string;
  expectedReqNonce: string;
  keyring: ReadonlyMap<string, KeyObject>;
  nowMs: number;
  maxSkewMs?: number;
  maxBytes?: number;
}): VerifyAdminRpcResponseResult {
  const maxBytes = params.maxBytes ?? MINI_ADMIN_RPC_MAX_BODY_BYTES;
  const byteLen = Buffer.isBuffer(params.rawResponse)
    ? params.rawResponse.byteLength
    : Buffer.byteLength(params.rawResponse, "utf8");
  if (byteLen > maxBytes) {
    return { ok: false, code: "response_too_large" };
  }
  let parsed: unknown;
  try {
    const text = Buffer.isBuffer(params.rawResponse)
      ? params.rawResponse.toString("utf8")
      : params.rawResponse;
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: "invalid_response_envelope_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_response_envelope" };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 5) {
    return { ok: false, code: "invalid_response_envelope_fields" };
  }
  const { keyId, ts, reqNonce, payloadJson, sig } = obj;
  if (
    typeof keyId !== "string" ||
    typeof ts !== "string" ||
    typeof reqNonce !== "string" ||
    typeof payloadJson !== "string" ||
    typeof sig !== "string"
  ) {
    return { ok: false, code: "invalid_response_envelope_types" };
  }
  if (!KEY_ID_RE.test(keyId)) {
    return { ok: false, code: "invalid_server_key_id" };
  }
  if (!UNIX_MS_RE.test(ts)) {
    return { ok: false, code: "invalid_server_timestamp" };
  }
  const tsMs = Number(ts);
  const maxSkewMs = params.maxSkewMs ?? MINI_ADMIN_RPC_MAX_SKEW_MS;
  if (!Number.isSafeInteger(tsMs) || Math.abs(params.nowMs - tsMs) > maxSkewMs) {
    return { ok: false, code: "server_timestamp_out_of_range" };
  }
  if (!constantTimeEqualUtf8(reqNonce, params.expectedReqNonce)) {
    return { ok: false, code: "response_nonce_mismatch" };
  }
  if (!SIG_B64URL_RE.test(sig)) {
    return { ok: false, code: "invalid_server_signature_format" };
  }
  const publicKey = params.keyring.get(keyId);
  if (!publicKey) {
    return { ok: false, code: "unknown_server_key_id" };
  }
  const sigBytes = Buffer.from(sig, "base64url");
  if (sigBytes.byteLength !== 64) {
    return { ok: false, code: "invalid_server_signature_length" };
  }
  const canonical = buildAdminRpcCanonicalResponse({
    keyId,
    ts,
    reqNonce,
    payloadSha256Hex: sha256Hex(payloadJson)
  });
  if (!cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKey, sigBytes)) {
    return { ok: false, code: "server_signature_verification_failed" };
  }
  try {
    const payload: unknown = JSON.parse(payloadJson);
    return { ok: true, keyId, tsMs, payload };
  } catch {
    return { ok: false, code: "invalid_response_payload_json" };
  }
}

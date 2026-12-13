import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";

export const PEER_SYNC_TOKEN_PREFIX = "nps1";
export const PEER_SYNC_TOKEN_TTL_SECONDS = 120;
export const PEER_SYNC_MAX_FUTURE_SECONDS = 300;
export const PEER_SYNC_NONCE_CACHE_MS = PEER_SYNC_MAX_FUTURE_SECONDS * 1_000;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const HEALTH_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;

const WINDOWS_RESERVED_BASE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function sha256Utf8(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function decodeStrictUtf8Buffer(buf: Buffer): string {
  return strictUtf8Decoder.decode(buf);
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function isWindowsReservedSegment(segment: string): boolean {
  if (!segment) return true;
  if (segment.endsWith(".") || segment.endsWith(" ")) return true;
  const base = segment.split(".")[0];
  return WINDOWS_RESERVED_BASE_RE.test(base);
}

/** Surrogate-pair-safe string clipping. */
export function clipTextSafe(
  raw: string,
  maxChars: number,
  fieldName?: string,
  truncatedFields?: string[],
  truncationDetails?: Record<string, { originalLength: number; limit: number }>
): string {
  if (raw.length <= maxChars) return raw;
  if (fieldName && truncatedFields && !truncatedFields.includes(fieldName)) {
    truncatedFields.push(fieldName);
  }
  if (fieldName && truncationDetails) {
    const prev = truncationDetails[fieldName];
    if (!prev || raw.length > prev.originalLength) {
      truncationDetails[fieldName] = { originalLength: raw.length, limit: maxChars };
    }
  }
  let cut = Math.max(0, maxChars - 3);
  if (cut > 0) {
    const code = raw.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return raw.slice(0, cut) + "...";
}

/**
 * Strip <private>...</private> blocks in linear O(n) time before persisting or syncing.
 * Handles case-insensitive tags, nested <private> blocks, whitespace in </private >,
 * and unclosed <private> tags (redacted to EOF so secrets never leak).
 */
export function stripPrivateTags(raw: string): { text: string; strippedCount: number } {
  if (!raw || !raw.includes("<")) return { text: raw, strippedCount: 0 };
  const lower = raw.toLowerCase();
  const len = raw.length;
  let i = 0;
  let depth = 0;
  let strippedCount = 0;
  const out: string[] = [];

  while (i < len) {
    const nextLt = lower.indexOf("<", i);
    if (nextLt === -1) {
      if (depth === 0) out.push(raw.slice(i));
      break;
    }
    if (depth === 0 && nextLt > i) {
      out.push(raw.slice(i, nextLt));
    }

    // Check opening <private...>
    if (lower.startsWith("<private", nextLt)) {
      const afterName = nextLt + 8;
      const boundary = afterName < len ? lower[afterName] : "";
      if (boundary === ">" || boundary === " " || boundary === "\t" || boundary === "\r" || boundary === "\n" || boundary === "/") {
        const gt = lower.indexOf(">", afterName);
        if (gt !== -1) {
          if (depth === 0) strippedCount += 1;
          // Self-closing <private/> does not increase depth
          if (lower[gt - 1] !== "/") {
            depth += 1;
          }
          i = gt + 1;
          continue;
        }
        // Unclosed opening tag `<private ...` without `>`: redact to EOF
        if (depth === 0) strippedCount += 1;
        depth += 1;
        break;
      }
    }

    // Check closing </private ...>
    if (lower.startsWith("</private", nextLt)) {
      let j = nextLt + 9;
      while (j < len && (lower[j] === " " || lower[j] === "\t" || lower[j] === "\r" || lower[j] === "\n")) {
        j += 1;
      }
      if (j < len && lower[j] === ">") {
        if (depth > 0) depth -= 1;
        i = j + 1;
        continue;
      }
    }

    if (depth === 0) out.push("<");
    i = nextLt + 1;
  }

  if (strippedCount === 0) return { text: raw, strippedCount: 0 };
  const cleaned = out.join("").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, strippedCount };
}

/** Rough cross-script token estimate (~4 chars/token) for progressive-disclosure index hints. */
export function estimateTokens(text: string): number {
  const len = text.length;
  if (len <= 0) return 0;
  return Math.max(1, Math.ceil(len / 4));
}

export function nullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Constant-time, length-hiding comparison for UTF-8 strings via SHA-256 digest comparison. */
export function safeEqualString(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/** Constant-time comparison for 64-hex digests; never throws RangeError on non-ASCII input. */
export function safeEqualHex(a: string, b: string): boolean {
  if (!SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  return safeEqualString(a, b);
}

/** Normalize socket address + port into canonical host:port string. */
export function normalizeSocketHostPort(
  localAddress: string | undefined,
  localPort: number | undefined
): string {
  const addr = (localAddress || "").replace(/^::ffff:/i, "").trim();
  if (!addr || !localPort) return "";
  const formattedHost = addr.includes(":") ? `[${addr}]` : addr;
  return `${formattedHost}:${localPort}`;
}

/** Normalize a URL's authority into canonical host:port string matching normalizeSocketHostPort. */
export function normalizeUrlHostPort(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "").trim();
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : parsed.protocol === "http:"
          ? 80
          : 0;
    return normalizeSocketHostPort(rawHost, Number.isFinite(port) && port > 0 ? port : undefined);
  } catch {
    return "";
  }
}

/** Map control-plane store/validation errors to HTTP status codes with 400 validation prefixes first. */
export function mapControlErrorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/^(?:Invalid|Unsupported|Missing)\b/i.test(message)) return 400;
  if (/SHA-256 mismatch|Case-variant collision|is already done/i.test(message)) return 409;
  if (/exceeds maximum|too large|Maximum active sessions|exceeds maximum active entries/i.test(message)) return 413;
  if (/not found/i.test(message)) return 404;
  if (/\brequired\b|nested too deeply|\btoo long\b/i.test(message)) return 400;
  return 500;
}

/** Per-store FIFO async mutex (non-re-entrant; never call initialize() inside runExclusive). */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => {
      release = resolve;
    });
    return prev.then(fn).finally(() => {
      release();
    });
  }
}

export interface PeerSyncTokenPayload {
  clusterId: string;
  purpose: "peer-sync";
  method: "GET" | "POST";
  targetHost: string;
  requestTarget: string;
  reqNonce: string;
  expAt: number;
  bodySha256?: string;
}

/** Bounded short-lived replay cache for peer request nonces. */
const MAX_NONCE_CACHE = 8_192;
const seenReqNonces = new Map<string, number>();
let lastNonceSweepMs = 0;

function recordAndCheckReplay(nonce: string, nowMs: number): boolean {
  if (seenReqNonces.size > 1024 && nowMs - lastNonceSweepMs >= 10_000) {
    lastNonceSweepMs = nowMs;
    for (const [k, exp] of seenReqNonces.entries()) {
      if (exp <= nowMs) seenReqNonces.delete(k);
    }
  }
  const existing = seenReqNonces.get(nonce);
  if (existing !== undefined && existing > nowMs) {
    return false;
  }
  if (seenReqNonces.size >= MAX_NONCE_CACHE) {
    // Force one sweep; if still full, fail closed
    lastNonceSweepMs = nowMs;
    for (const [k, exp] of seenReqNonces.entries()) {
      if (exp <= nowMs) seenReqNonces.delete(k);
    }
    if (seenReqNonces.size >= MAX_NONCE_CACHE) return false;
  }
  seenReqNonces.set(nonce, nowMs + PEER_SYNC_NONCE_CACHE_MS);
  return true;
}

export function createPeerRequestAuth(
  clusterId: string,
  clusterKey: string,
  method: "GET" | "POST",
  baseUrl: string,
  requestTarget: string,
  body?: string | Buffer
): { headers: Record<string, string>; reqNonce: string } {
  const targetHost = normalizeUrlHostPort(baseUrl) || new URL(baseUrl).host;
  const reqNonce = randomBytes(12).toString("base64url");
  const ttlSeconds = PEER_SYNC_TOKEN_TTL_SECONDS;
  const bodySha256 = body !== undefined ? sha256Utf8(body) : undefined;
  const token = signClusterToken<PeerSyncTokenPayload>(
    PEER_SYNC_TOKEN_PREFIX,
    {
      clusterId,
      purpose: "peer-sync",
      method,
      targetHost,
      requestTarget,
      reqNonce,
      expAt: Math.floor(Date.now() / 1000) + ttlSeconds,
      ...(bodySha256 ? { bodySha256 } : {})
    },
    clusterKey,
    ttlSeconds
  );
  return {
    reqNonce,
    headers: {
      authorization: `Bearer ${token}`,
      "x-nomsod-req-nonce": reqNonce
    }
  };
}

/**
 * Pre-body header-only peer auth check (does NOT consume the replay nonce).
 * Use before buffering large POST request bodies to prevent unauthenticated memory DoS.
 */
export function verifyPeerAuthHeaders(
  req: IncomingMessage,
  requestTarget: string,
  clusterId: string | undefined,
  clusterKey: string | undefined
): { ok: true; reqNonce: string; payload: PeerSyncTokenPayload } | { ok: false } {
  if (!clusterKey || !clusterId) return { ok: false };
  const auth = String(req.headers.authorization || "");
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return { ok: false };
  const headerNonce = String(req.headers["x-nomsod-req-nonce"] || "").trim();
  if (!HEALTH_NONCE_RE.test(headerNonce)) return { ok: false };

  const expectedHost = normalizeSocketHostPort(req.socket?.localAddress, req.socket?.localPort);
  if (!expectedHost) return { ok: false };

  const payload = verifyClusterToken<PeerSyncTokenPayload>(
    match[1].trim(),
    PEER_SYNC_TOKEN_PREFIX,
    clusterKey
  );
  if (!payload) return { ok: false };
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload.clusterId !== clusterId ||
    payload.purpose !== "peer-sync" ||
    payload.method !== req.method ||
    payload.targetHost !== expectedHost ||
    payload.requestTarget !== requestTarget ||
    payload.reqNonce !== headerNonce ||
    typeof payload.expAt !== "number" ||
    !Number.isFinite(payload.expAt) ||
    payload.expAt <= nowSec ||
    payload.expAt > nowSec + PEER_SYNC_MAX_FUTURE_SECONDS
  ) {
    return { ok: false };
  }
  if (payload.bodySha256 !== undefined && !SHA256_HEX_RE.test(payload.bodySha256)) {
    return { ok: false };
  }
  const existing = seenReqNonces.get(headerNonce);
  if (existing !== undefined && existing > Date.now()) {
    return { ok: false };
  }
  return { ok: true, reqNonce: headerNonce, payload };
}

/** Fail-closed peer request verification bound to targetHost, method, requestTarget (path+query), bodySha256 (required on non-empty bodies), and replay-checked nonce. */
export function verifyPeerAuthRequest(
  req: IncomingMessage,
  requestTarget: string,
  clusterId: string | undefined,
  clusterKey: string | undefined,
  body?: string | Buffer
): { ok: true; reqNonce: string; bodySha256?: string } | { ok: false } {
  const headerCheck = verifyPeerAuthHeaders(req, requestTarget, clusterId, clusterKey);
  if (!headerCheck.ok) return { ok: false };
  const { reqNonce: headerNonce, payload } = headerCheck;
  const hasNonEmptyBody = body !== undefined && (typeof body === "string" ? body.length > 0 : body.byteLength > 0);
  if (hasNonEmptyBody && payload.bodySha256 === undefined) {
    return { ok: false };
  }
  if (payload.bodySha256 !== undefined) {
    if (!SHA256_HEX_RE.test(payload.bodySha256)) return { ok: false };
    if (body === undefined || !safeEqualHex(payload.bodySha256, sha256Utf8(body))) {
      return { ok: false };
    }
  }
  if (!recordAndCheckReplay(headerNonce, Date.now())) {
    return { ok: false };
  }
  return {
    ok: true,
    reqNonce: headerNonce,
    ...(payload.bodySha256 ? { bodySha256: payload.bodySha256 } : {})
  };
}

export function signPeerResponse(
  clusterId: string,
  clusterKey: string,
  reqNonce: string,
  status: number,
  body: string | Buffer
): string {
  const bodyHash = sha256Utf8(body);
  return createHmac("sha256", clusterKey)
    .update(`nps1-res\0${clusterId}\0${reqNonce}\0${status}\0${bodyHash}`)
    .digest("hex");
}

export function verifyPeerResponseSig(
  clusterId: string,
  clusterKey: string,
  reqNonce: string,
  status: number,
  body: Buffer,
  providedSig: string | undefined
): boolean {
  if (!clusterKey || !clusterId || !providedSig) return false;
  const expected = signPeerResponse(clusterId, clusterKey, reqNonce, status, body);
  return safeEqualHex(expected, providedSig.trim());
}

/** Responder-bound & body-bound health proof to prevent reflection oracle attacks (P0-1). */
export function signPeerHealthProof(
  clusterId: string,
  clusterKey: string,
  nonce: string,
  responderHostPort: string,
  body: string | Buffer
): string {
  const bodyHash = sha256Utf8(body);
  return createHmac("sha256", clusterKey)
    .update(`nps1-health\0${clusterId}\0${responderHostPort}\0${nonce}\0${bodyHash}`)
    .digest("hex");
}

export function verifyPeerHealthProof(
  clusterId: string,
  clusterKey: string,
  nonce: string,
  responderHostPort: string,
  body: string | Buffer,
  provided: string | undefined
): boolean {
  if (!clusterKey || !clusterId || !HEALTH_NONCE_RE.test(nonce) || !responderHostPort || !provided) {
    return false;
  }
  const expected = signPeerHealthProof(clusterId, clusterKey, nonce, responderHostPort, body);
  return safeEqualHex(expected, provided.trim());
}

export function isValidRemoteTimestamp(ts: unknown, nowMs: number): ts is number {
  return (
    typeof ts === "number" &&
    Number.isFinite(ts) &&
    ts >= 0 &&
    ts <= nowMs + MAX_FUTURE_SKEW_MS
  );
}

export interface HttpBufferResult {
  status: number;
  body: Buffer;
  headers: http.IncomingHttpHeaders;
}

/**
 * Bounded HTTP helper with wall-clock timeout, content-length pre-check,
 * immediate oversize abort, and clean error/close settlement.
 */
export function httpRequestBuffer(
  url: string,
  method: "GET" | "POST",
  maxBytes: number,
  timeoutMs = 3_000,
  headers?: Record<string, string>
): Promise<HttpBufferResult | null> {
  return new Promise(resolve => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const finish = (value: HttpBufferResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(value);
    };

    const wallTimer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finish(null);
    }, timeoutMs);
    wallTimer.unref();

    try {
      req = http.request(url, { method, timeout: timeoutMs, headers }, res => {
        const declaredLen = Number(res.headers["content-length"] || "");
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          req?.destroy();
          res.destroy();
          finish(null);
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;

        res.on("data", chunk => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > maxBytes) {
            req?.destroy();
            res.destroy();
            finish(null);
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          finish({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks),
            headers: res.headers
          });
        });

        res.on("error", () => finish(null));
        res.on("close", () => {
          if (!settled) finish(null);
        });
      });

      req.on("timeout", () => {
        req?.destroy();
        finish(null);
      });
      req.on("error", () => finish(null));
      req.end();
    } catch {
      finish(null);
    }
  });
}

/** Reject any symlink along rootDir itself or any segment inside rootDir. */
export async function assertNoSymlinkInside(targetPath: string, rootDir: string): Promise<void> {
  const base = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Path escapes root directory: ${targetPath}`);
  }

  try {
    const baseStat = await fs.lstat(base);
    if (baseStat.isSymbolicLink()) {
      throw new Error("Symlinks are not permitted as synced store root directory.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const rel = path.relative(base, resolved);
  if (!rel || rel === ".") return;

  let cursor = base;
  for (const segment of rel.split(path.sep)) {
    cursor = path.join(cursor, segment);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlinks are not permitted inside synced store: ${segment}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
  }
}

/** Bounded strict UTF-8 file read with symlink, regular-file, and size checks. */
export async function readBoundedUtf8File(
  absPath: string,
  rootDir: string,
  maxBytes: number
): Promise<string> {
  await assertNoSymlinkInside(absPath, rootDir);
  const stat = await fs.lstat(absPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Not a regular file: ${path.basename(absPath)}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
  }
  const buf = await fs.readFile(absPath);
  if (buf.length > maxBytes) {
    throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
  }
  return decodeStrictUtf8Buffer(buf);
}

/** Read at most prefixBytes of a UTF-8 file safely without splitting multi-byte chars. */
export async function readUtf8Prefix(
  absPath: string,
  rootDir: string,
  maxPrefixBytes: number
): Promise<string> {
  await assertNoSymlinkInside(absPath, rootDir);
  const stat = await fs.lstat(absPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Not a regular file: ${path.basename(absPath)}`);
  }
  const toRead = Math.min(stat.size, maxPrefixBytes);
  const handle = await fs.open(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    const decoder = new StringDecoder("utf8");
    return decoder.write(buf.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/**
 * Windows-safe atomic UTF-8 write:
 * - Uses dot-prefixed temp file so directory scanners never index it
 * - Sets dir mode 0o700 and file mode 0o600
 * - Retries rename briefly on Windows EPERM/EBUSY/EACCES
 * - Cleans up temp file on any failure
 */
export async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.${base}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);

  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.rename(tempPath, targetPath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        lastError = error;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 3) {
          await new Promise(r => setTimeout(r, 30 * (attempt + 1)));
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  } catch (error) {
    await safeUnlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function safeUnlink(targetPath: string): Promise<void> {
  try {
    await fs.unlink(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function pruneEmptyDirs(dir: string, stopAt: string): Promise<void> {
  let current = path.resolve(dir);
  const boundary = path.resolve(stopAt);
  while (current !== boundary && current.startsWith(boundary + path.sep)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) break;
      await fs.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

export async function isConfirmedMissing(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export interface SyncManifestComparable {
  updatedAtMs: number;
  originNode: string;
  sha256: string;
  deleted?: boolean;
}

/** Deterministic LWW tie-breaker shared across cluster stores (timestamp > deleted > originNode > sha256). */
export function isRemoteManifestEntryNewer(
  local: SyncManifestComparable | undefined,
  remote: SyncManifestComparable
): boolean {
  if (!local) return true;
  if (local.sha256 === remote.sha256 && Boolean(local.deleted) === Boolean(remote.deleted)) {
    return false;
  }
  if (remote.updatedAtMs !== local.updatedAtMs) {
    return remote.updatedAtMs > local.updatedAtMs;
  }
  if (Boolean(remote.deleted) !== Boolean(local.deleted)) {
    return Boolean(remote.deleted);
  }
  if (remote.originNode !== local.originNode) {
    return remote.originNode > local.originNode;
  }
  return remote.sha256 > local.sha256;
}

export function normalizeOptionalEmail(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function normalizeOptionalHttpsUrl(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().slice(0, 512);
  } catch {
    return undefined;
  }
}

/** Shared Nomsod internal-port SSRF guard across relay & upstream MCP HTTP clients. */
export function getBlockedNomsodInternalPorts(): Set<number> {
  const ports = new Set<number>([
    3219, 3220, 3221, 3222, 3223, 3224, 3225, 3232,
    34100, 34101, 34102, 34103, 34104, 34105, 34106, 34120, 34121, 34122
  ]);
  for (const key of [
    "NOMSOD_GATEWAY_PORT",
    "NOMSOD_INTERNAL_PORT",
    "NOMSOD_CONTROL_PORT",
    "NOMSOD_PEER_PORT",
    "NOMSOD_AGENT_PORT",
    "NOMSOD_RUNTIME_PORT_A",
    "NOMSOD_RUNTIME_PORT_B",
    "NOMSOD_AGENT_WORKER_PORT",
    "NOMSOD_AGENT_WORKER_PORT_A",
    "NOMSOD_AGENT_WORKER_PORT_B",
    "NOMSOD_CLOUDFLARED_METRICS_PORT",
    "NOMSOD_AGENT_GUARDIAN_HEALTH_PORT"
  ]) {
    const val = Number(process.env[key]);
    if (Number.isInteger(val) && val > 0 && val <= 65535) {
      ports.add(val);
      if (key === "NOMSOD_GATEWAY_PORT") {
        for (const offset of [1, 2, 3, 5]) {
          if (val + offset <= 65535) {
            ports.add(val + offset);
          }
        }
      }
    }
  }
  return ports;
}


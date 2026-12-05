import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import path from "node:path";
import { signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";

export const PEER_SYNC_TOKEN_PREFIX = "nps1";
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const WINDOWS_RESERVED_BASE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sha256Utf8(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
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
  fieldName: string,
  truncatedFields: string[]
): string {
  if (raw.length <= maxChars) return raw;
  if (!truncatedFields.includes(fieldName)) truncatedFields.push(fieldName);
  let cut = Math.max(0, maxChars - 3);
  if (cut > 0) {
    const code = raw.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return raw.slice(0, cut) + "...";
}

export function nullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Per-store FIFO async mutex to serialize disk RMW and sync commits. */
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
}

export function createPeerAuthHeaders(
  clusterId: string | undefined,
  clusterKey: string | undefined
): Record<string, string> {
  if (!clusterKey || !clusterId) return {};
  const token = signClusterToken<PeerSyncTokenPayload>(
    PEER_SYNC_TOKEN_PREFIX,
    { clusterId, purpose: "peer-sync" },
    clusterKey,
    60
  );
  return { authorization: `Bearer ${token}` };
}

export function verifyPeerAuthRequest(
  req: IncomingMessage,
  clusterId: string | undefined,
  clusterKey: string | undefined
): boolean {
  if (!clusterKey || !clusterId) return true;
  const auth = String(req.headers.authorization || "");
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const payload = verifyClusterToken<PeerSyncTokenPayload>(
    match[1].trim(),
    PEER_SYNC_TOKEN_PREFIX,
    clusterKey
  );
  return Boolean(
    payload && payload.clusterId === clusterId && payload.purpose === "peer-sync"
  );
}

/**
 * Bounded HTTP helper with wall-clock timeout, immediate oversize abort,
 * and clean error/close settlement.
 */
export function httpRequestBuffer(
  url: string,
  method: "GET" | "POST",
  maxBytes: number,
  timeoutMs = 3_000,
  headers?: Record<string, string>
): Promise<{ status: number; body: Buffer } | null> {
  return new Promise(resolve => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const finish = (value: { status: number; body: Buffer } | null) => {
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
          finish({ status: res.statusCode || 0, body: Buffer.concat(chunks) });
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

/** Reject any symlink along the path inside rootDir. */
export async function assertNoSymlinkInside(targetPath: string, rootDir: string): Promise<void> {
  const base = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Path escapes root directory: ${targetPath}`);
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
        // Non-existent tail is safe to create
        return;
      }
      throw error;
    }
  }
}

/**
 * Windows-safe atomic UTF-8 write:
 * - Uses dot-prefixed temp file so directory scanners never index it
 * - Sets mode 0o600
 * - Retries rename briefly on Windows EPERM/EBUSY/EACCES
 * - Cleans up temp file on any failure
 */
export async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  await fs.mkdir(dir, { recursive: true });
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

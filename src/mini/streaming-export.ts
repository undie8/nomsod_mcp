import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { MINI_CLUSTER_ID_HEX_RE } from "../shared/mini-types.js";
import { redactMiniValue } from "./audit-log.js";
import { constantTimeStringEqual } from "./mini-policy.js";
import { assertNoSymlinkEscape, resolveContainedTenantPath } from "./storage-quota.js";
import type { TenantManager } from "./tenant-manager.js";
import { sha256Hex } from "./tenant-registry-store.js";

const TAR_BLOCK_BYTES = 512;
const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_SCRUBBED_CONFIG_BYTES = 256 * 1024;
const DEFAULT_TICKET_TTL_MS = 90_000;
const MIN_TICKET_TTL_MS = 30_000;
const MAX_TICKET_TTL_MS = 120_000;
const MAX_PENDING_TICKETS = 64;

export const DEFAULT_EXPORT_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_EXPORT_TOTAL_TIMEOUT_MS = 15 * 60_000;

const EXCLUDED_EXACT_BASENAMES = new Set([
  "oauth-state.json",
  "cluster-secrets.json",
  "cluster-secrets.enc.json",
  "secrets.json",
  "credentials.json",
  "device-tokens.json",
  "enroll-tokens.json",
  "admin-rpc-nonces.json",
  "registry.lock"
]);

const EXCLUDED_DIRS = new Set(["secrets", "credentials", "tokens", "private"]);
const SCRUBBED_CONFIG_DIRS = new Set(["relays", "upstreams", "upstream-mcp"]);
const ZERO_BLOCK = Buffer.alloc(TAR_BLOCK_BYTES, 0);

export class MiniExportError extends Error {
  readonly code: string;
  readonly httpStatus: 400 | 403 | 404 | 410 | 429 | 500;

  constructor(code: string, message: string, httpStatus: 400 | 403 | 404 | 410 | 429 | 500) {
    super(message);
    this.name = "MiniExportError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ExportTicketRecord {
  tokenHash: string;
  clusterId: string;
  claimedActorEmail: string;
  keyId?: string;
  surface: "admin-rpc" | "mini-admin" | "mini-portal";
  filename: string;
  expiresAtMs: number;
}

export function formatExportFilename(clusterId: string, nowMs: number): string {
  const iso = new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${clusterId}-${iso}.tar.gz`;
}

/**
 * Single-use CSPRNG ticket store for two-step streaming cluster exports.
 * Tickets are stored strictly as SHA-256 hex digests and bound to actor + cluster + surface (+ keyId).
 */
export class ExportTicketStore {
  private readonly tickets = new Map<string, ExportTicketRecord>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  issue(params: {
    clusterId: string;
    claimedActorEmail: string;
    surface: "admin-rpc" | "mini-admin" | "mini-portal";
    keyId?: string;
    ttlMs?: number;
  }): { ticketId: string; filename: string; expiresAtMs: number } {
    if (!MINI_CLUSTER_ID_HEX_RE.test(params.clusterId)) {
      throw new MiniExportError("invalid_cluster_id", "Invalid clusterId", 400);
    }
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    if (this.tickets.size >= MAX_PENDING_TICKETS) {
      throw new MiniExportError("export_ticket_limit", "Too many pending export tickets", 429);
    }
    const ttlMs = Math.min(
      Math.max(Math.trunc(params.ttlMs ?? DEFAULT_TICKET_TTL_MS), MIN_TICKET_TTL_MS),
      MAX_TICKET_TTL_MS
    );
    const ticketId = `nmx_${randomBytes(32).toString("base64url")}`;
    const tokenHash = sha256Hex(ticketId);
    const filename = formatExportFilename(params.clusterId, nowMs);
    const expiresAtMs = nowMs + ttlMs;
    this.tickets.set(tokenHash, {
      tokenHash,
      clusterId: params.clusterId,
      claimedActorEmail: params.claimedActorEmail.trim().toLowerCase(),
      ...(params.keyId ? { keyId: params.keyId } : {}),
      surface: params.surface,
      filename,
      expiresAtMs
    });
    return { ticketId, filename, expiresAtMs };
  }

  consume(params: {
    ticketId: string;
    claimedActorEmail: string;
    surface: "admin-rpc" | "mini-admin" | "mini-portal";
    keyId?: string;
  }): ExportTicketRecord {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    if (!params.ticketId.startsWith("nmx_")) {
      throw new MiniExportError("invalid_export_ticket", "Export ticket not found or expired", 404);
    }
    const presentedHash = sha256Hex(params.ticketId);
    let matchedKey: string | undefined;
    let matched: ExportTicketRecord | undefined;
    for (const [key, record] of this.tickets.entries()) {
      if (constantTimeStringEqual(key, presentedHash)) {
        matchedKey = key;
        matched = record;
        break;
      }
    }
    if (!matchedKey || !matched) {
      throw new MiniExportError("invalid_export_ticket", "Export ticket not found or expired", 404);
    }
    if (nowMs > matched.expiresAtMs) {
      this.tickets.delete(matchedKey);
      throw new MiniExportError("export_ticket_expired", "Export ticket expired", 410);
    }
    const emailNorm = params.claimedActorEmail.trim().toLowerCase();
    if (
      matched.surface !== params.surface ||
      !constantTimeStringEqual(matched.claimedActorEmail, emailNorm) ||
      (matched.keyId ?? "") !== (params.keyId ?? "")
    ) {
      throw new MiniExportError("export_ticket_forbidden", "Export ticket principal mismatch", 403);
    }
    this.tickets.delete(matchedKey);
    return matched;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, record] of this.tickets.entries()) {
      if (nowMs > record.expiresAtMs) {
        this.tickets.delete(key);
      }
    }
  }
}

export function isExcludedFromClusterExport(relativePosixPath: string): boolean {
  const parts = relativePosixPath.split("/").filter(Boolean);
  if (parts.length === 0) return true;
  const base = parts[parts.length - 1]!.toLowerCase();
  if (
    base.endsWith(".tmp") ||
    base.includes(".tmp.") ||
    base.endsWith(".lock") ||
    base.endsWith(".key") ||
    base.endsWith(".pem") ||
    EXCLUDED_EXACT_BASENAMES.has(base)
  ) {
    return true;
  }
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (EXCLUDED_DIRS.has(parts[i]!.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function shouldScrubJsonConfig(relativePosixPath: string): boolean {
  const parts = relativePosixPath.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  return (
    SCRUBBED_CONFIG_DIRS.has(parts[0]!.toLowerCase()) &&
    parts[parts.length - 1]!.toLowerCase().endsWith(".json")
  );
}

function writeOctal(buf: Buffer, value: number, offset: number, length: number): void {
  const maxVal = Math.pow(8, length - 1) - 1;
  if (!Number.isFinite(value) || value < 0 || value > maxVal) {
    throw new MiniExportError("tar_field_overflow", "File exceeds POSIX ustar field limit", 500);
  }
  const encoded = Math.trunc(value).toString(8).padStart(length - 1, "0");
  buf.write(`${encoded}\0`, offset, length, "ascii");
}

function splitUstarName(posixPath: string): { name: string; prefix: string } {
  const bytes = Buffer.byteLength(posixPath, "utf8");
  if (bytes <= 100) {
    return { name: posixPath, prefix: "" };
  }
  const slashIdx = posixPath.indexOf("/", Math.max(0, posixPath.length - 101));
  if (slashIdx > 0) {
    const prefix = posixPath.slice(0, slashIdx);
    const name = posixPath.slice(slashIdx + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  throw new MiniExportError("tar_path_too_long", `Export path exceeds ustar limit: ${posixPath}`, 500);
}

export function buildUstarHeader(posixPath: string, size: number, mtimeSec: number): Buffer {
  const { name, prefix } = splitUstarName(posixPath);
  const header = Buffer.alloc(TAR_BLOCK_BYTES, 0);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 0o600, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, size, 124, 12);
  writeOctal(header, Math.max(0, Math.floor(mtimeSec)), 136, 12);
  header.fill(0x20, 148, 156); // placeholder spaces for checksum
  header.write("0", 156, 1, "ascii"); // regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    header.write(prefix, 345, 155, "utf8");
  }
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    checksum += header[i]!;
  }
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(`${chkStr}\0 `, 148, 8, "ascii");
  return header;
}

interface ExportFileEntry {
  fullPath: string;
  relativePosix: string;
  size: number;
  mtimeSec: number;
}

async function collectTenantExportFiles(
  tenantsRoot: string,
  clusterId: string
): Promise<ExportFileEntry[]> {
  const clusterRoot = resolveContainedTenantPath(tenantsRoot, clusterId);
  await assertNoSymlinkEscape(tenantsRoot, clusterRoot);
  const results: ExportFileEntry[] = [];

  let rootStat;
  try {
    rootStat = await fs.lstat(clusterRoot);
  } catch {
    return results;
  }
  if (!rootStat.isDirectory()) return results;

  const walk = async (dir: string): Promise<void> => {
    const names = (await fs.readdir(dir)).sort();
    for (const name of names) {
      const fullPath = path.join(dir, name);
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        throw new MiniExportError("symlink_forbidden", "Symlinks cannot be exported", 403);
      }
      const relPosix = path.relative(clusterRoot, fullPath).split(path.sep).join("/");
      if (isExcludedFromClusterExport(relPosix)) continue;
      if (stat.isDirectory()) {
        await walk(fullPath);
      } else if (stat.isFile()) {
        results.push({
          fullPath,
          relativePosix: relPosix,
          size: stat.size,
          mtimeSec: Math.floor(stat.mtimeMs / 1000)
        });
      }
    }
  };

  await walk(clusterRoot);
  return results;
}

async function* generateTenantTarChunks(params: {
  tenantsRoot: string;
  clusterId: string;
  nowMs: number;
  signal?: AbortSignal;
  beforeFileRead?: (relativePosix: string) => Promise<void> | void;
}): AsyncGenerator<Buffer> {
  const files = await collectTenantExportFiles(params.tenantsRoot, params.clusterId);
  const manifestEntries: Array<{ path: string; size: number; sha256: string }> = [];
  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

  for (const file of files) {
    if (params.signal?.aborted) {
      throw new MiniExportError("export_aborted", "Export stream aborted", 500);
    }
    await params.beforeFileRead?.(file.relativePosix);

    if (shouldScrubJsonConfig(file.relativePosix) && file.size <= MAX_SCRUBBED_CONFIG_BYTES) {
      let handle: FileHandle | undefined;
      try {
        handle = await fs.open(file.fullPath, openFlags);
        const raw = await handle.readFile("utf8");
        const parsed: unknown = JSON.parse(raw);
        const scrubbed = Buffer.from(`${JSON.stringify(redactMiniValue(parsed), null, 2)}\n`, "utf8");
        const digest = createHash("sha256").update(scrubbed).digest("hex");
        yield buildUstarHeader(file.relativePosix, scrubbed.byteLength, file.mtimeSec);
        yield scrubbed;
        const pad = (TAR_BLOCK_BYTES - (scrubbed.byteLength % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
        if (pad > 0) yield ZERO_BLOCK.subarray(0, pad);
        manifestEntries.push({ path: file.relativePosix, size: scrubbed.byteLength, sha256: digest });
      } finally {
        await handle?.close().catch(() => undefined);
      }
      continue;
    }

    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(file.fullPath, openFlags);
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new MiniExportError("invalid_export_entry", "Non-regular file encountered during export", 403);
      }
      const expectedSize = stat.size;
      yield buildUstarHeader(file.relativePosix, expectedSize, Math.floor(stat.mtimeMs / 1000));
      const hash = createHash("sha256");
      const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let remaining = expectedSize;
      while (remaining > 0) {
        if (params.signal?.aborted) {
          throw new MiniExportError("export_aborted", "Export stream aborted", 500);
        }
        const toRead = Math.min(STREAM_CHUNK_BYTES, remaining);
        const { bytesRead } = await handle.read(readBuf, 0, toRead, null);
        if (bytesRead <= 0) {
          throw new MiniExportError("file_truncated", `File shrank during export: ${file.relativePosix}`, 500);
        }
        const chunk = Buffer.from(readBuf.subarray(0, bytesRead));
        hash.update(chunk);
        yield chunk;
        remaining -= bytesRead;
      }
      const pad = (TAR_BLOCK_BYTES - (expectedSize % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
      if (pad > 0) yield ZERO_BLOCK.subarray(0, pad);
      manifestEntries.push({
        path: file.relativePosix,
        size: expectedSize,
        sha256: hash.digest("hex")
      });
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  const manifestBuf = Buffer.from(
    `${JSON.stringify(
      {
        schemaVersion: 1,
        clusterId: params.clusterId,
        exportedAtIso: new Date(params.nowMs).toISOString(),
        entries: manifestEntries
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  yield buildUstarHeader("manifest.json", manifestBuf.byteLength, Math.floor(params.nowMs / 1000));
  yield manifestBuf;
  const manifestPad = (TAR_BLOCK_BYTES - (manifestBuf.byteLength % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
  if (manifestPad > 0) yield ZERO_BLOCK.subarray(0, manifestPad);
  yield ZERO_BLOCK;
  yield ZERO_BLOCK;
}

/**
 * Streams a pure-TS POSIX ustar archive compressed with gzip into `destination` while holding
 * a pinned `TenantManager` export slot. Destroys `destination` on mid-stream errors so clients
 * never accept a silently truncated gzip stream.
 */
export async function streamClusterTarGz<TBundle>(params: {
  tenantsRoot: string;
  clusterId: string;
  tenantManager: TenantManager<TBundle>;
  destination: Writable;
  nowMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  beforeFileRead?: (relativePosix: string) => Promise<void> | void;
  onHeadersReady?: () => void;
}): Promise<void> {
  const slot = await params.tenantManager.acquireExportSlot(params.clusterId);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(params.signal?.reason ?? new Error("client_disconnected"));
  if (params.signal) {
    if (params.signal.aborted) {
      slot.release();
      throw new MiniExportError("export_aborted", "Client disconnected before export start", 500);
    }
    params.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const totalMs = params.totalTimeoutMs ?? DEFAULT_EXPORT_TOTAL_TIMEOUT_MS;
  const idleMs = params.idleTimeoutMs ?? DEFAULT_EXPORT_IDLE_TIMEOUT_MS;
  const totalTimer = setTimeout(() => controller.abort(new Error("export_total_timeout")), totalMs);
  totalTimer.unref();
  let idleTimer = setTimeout(() => controller.abort(new Error("export_idle_timeout")), idleMs);
  idleTimer.unref();
  const bumpIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("export_idle_timeout")), idleMs);
    idleTimer.unref();
  };

  try {
    params.onHeadersReady?.();
    const tarStream = Readable.from(
      generateTenantTarChunks({
        tenantsRoot: params.tenantsRoot,
        clusterId: params.clusterId,
        nowMs: params.nowMs ?? Date.now(),
        signal: controller.signal,
        beforeFileRead: params.beforeFileRead
      })
    );
    tarStream.on("data", bumpIdle);
    const gzip = createGzip({ level: 6 });
    await pipeline(tarStream, gzip, params.destination, { signal: controller.signal });
  } catch (err) {
    if (!params.destination.destroyed) {
      params.destination.destroy();
    }
    throw err;
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    params.signal?.removeEventListener("abort", onExternalAbort);
    slot.release();
  }
}

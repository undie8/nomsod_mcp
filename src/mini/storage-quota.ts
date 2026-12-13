import { promises as fs } from "node:fs";
import path from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import {
  MINI_CLUSTER_ID_HEX_RE,
  MINI_STORAGE_BLOCK_BYTES,
  type MiniClusterQuotas
} from "../shared/mini-types.js";

export type MiniStorageLimits = Pick<MiniClusterQuotas, "maxStorageBytes" | "maxFiles">;

export interface ClusterStorageUsage {
  usedBytes: number;
  reservedBytes: number;
  fileCount: number;
  reservedFiles: number;
}

export interface StorageReservationLease {
  commit(actualBytes: number, actualNewFiles: number): void;
  release(): void;
}

export class MiniStorageError extends Error {
  readonly code: string;
  readonly httpStatus: 400 | 403 | 413;

  constructor(code: string, message: string, httpStatus: 400 | 403 | 413) {
    super(message);
    this.name = "MiniStorageError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function roundUpToStorageBlock(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new MiniStorageError("invalid_byte_count", "Byte count must be non-negative", 400);
  }
  if (bytes === 0) return 0;
  return Math.ceil(bytes / MINI_STORAGE_BLOCK_BYTES) * MINI_STORAGE_BLOCK_BYTES;
}

export function resolveContainedTenantPath(
  tenantsRoot: string,
  clusterId: string,
  relativePath?: string
): string {
  if (!MINI_CLUSTER_ID_HEX_RE.test(clusterId)) {
    throw new MiniStorageError("invalid_cluster_id", `Invalid clusterId: ${clusterId}`, 400);
  }
  const resolvedRoot = path.resolve(tenantsRoot);
  const clusterRoot = path.resolve(resolvedRoot, clusterId);
  if (!clusterRoot.startsWith(resolvedRoot + path.sep)) {
    throw new MiniStorageError("path_traversal", "Cluster directory escapes tenants root", 403);
  }
  if (relativePath === undefined || relativePath === "") {
    return clusterRoot;
  }
  if (relativePath.includes("\0")) {
    throw new MiniStorageError("invalid_path", "Path contains null byte", 400);
  }
  if (path.isAbsolute(relativePath)) {
    throw new MiniStorageError("path_traversal", "Absolute tenant path is forbidden", 403);
  }
  const candidate = path.resolve(clusterRoot, relativePath);
  if (candidate !== clusterRoot && !candidate.startsWith(clusterRoot + path.sep)) {
    throw new MiniStorageError("path_traversal", "Target path escapes tenant root", 403);
  }
  return candidate;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Walks every existing path segment from `baseDir` to `targetPath` using `lstat`
 * and rejects any symbolic link, then confirms `realpath` containment.
 */
export async function assertNoSymlinkEscape(baseDir: string, targetPath: string): Promise<void> {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new MiniStorageError("path_traversal", "Target path escapes base directory", 403);
  }

  let baseStat;
  try {
    baseStat = await fs.lstat(resolvedBase);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (baseStat.isSymbolicLink()) {
    throw new MiniStorageError("symlink_forbidden", "Tenant root cannot be a symlink", 403);
  }
  const realBase = await fs.realpath(resolvedBase);

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel) return;
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedBase;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (err) {
      if (isEnoent(err)) {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new MiniStorageError("symlink_forbidden", "Symbolic links are forbidden in tenant storage", 403);
    }
    const realCursor = await fs.realpath(cursor);
    if (realCursor !== realBase && !realCursor.startsWith(realBase + path.sep)) {
      throw new MiniStorageError("symlink_forbidden", "Resolved path escapes tenant root", 403);
    }
  }
}

export class StorageQuotaLedger {
  private readonly tenantsRoot: string;
  private readonly entries = new Map<string, ClusterStorageUsage>();

  constructor(tenantsRoot: string) {
    this.tenantsRoot = path.resolve(tenantsRoot);
  }

  async hydrateCluster(
    clusterId: string,
    options?: { cleanupOrphanTmp?: boolean }
  ): Promise<ClusterStorageUsage> {
    const clusterRoot = resolveContainedTenantPath(this.tenantsRoot, clusterId);
    await assertNoSymlinkEscape(this.tenantsRoot, clusterRoot);

    let usedBytes = 0;
    let fileCount = 0;
    const stack: string[] = [];

    try {
      const rootStat = await fs.lstat(clusterRoot);
      if (rootStat.isDirectory()) {
        stack.push(clusterRoot);
      }
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }

    while (stack.length > 0) {
      const dir = stack.pop();
      if (!dir) break;
      const dirents = await fs.readdir(dir, { withFileTypes: true });
      for (const dirent of dirents) {
        const fullPath = path.join(dir, dirent.name);
        const stat = await fs.lstat(fullPath);
        if (stat.isSymbolicLink()) {
          throw new MiniStorageError(
            "symlink_forbidden",
            `Symbolic link rejected inside tenant ${clusterId}`,
            403
          );
        }
        if (stat.isDirectory()) {
          stack.push(fullPath);
        } else if (stat.isFile()) {
          if (options?.cleanupOrphanTmp && dirent.name.endsWith(".tmp")) {
            await fs.unlink(fullPath).catch(() => undefined);
            continue;
          }
          usedBytes += roundUpToStorageBlock(stat.size);
          fileCount += 1;
        }
      }
    }

    const existing = this.entries.get(clusterId);
    const updated: ClusterStorageUsage = {
      usedBytes,
      reservedBytes: existing?.reservedBytes ?? 0,
      fileCount,
      reservedFiles: existing?.reservedFiles ?? 0
    };
    this.entries.set(clusterId, updated);
    return { ...updated };
  }

  getUsage(clusterId: string): ClusterStorageUsage | null {
    const entry = this.entries.get(clusterId);
    return entry ? { ...entry } : null;
  }

  invalidate(clusterId: string): void {
    this.entries.delete(clusterId);
  }

  recordDeletion(clusterId: string, logicalBytes: number, removedFiles = 1): void {
    const entry = this.entries.get(clusterId);
    if (!entry) return;
    entry.usedBytes = Math.max(0, entry.usedBytes - roundUpToStorageBlock(logicalBytes));
    entry.fileCount = Math.max(0, entry.fileCount - Math.max(0, removedFiles));
  }

  private getOrInitEntry(clusterId: string): ClusterStorageUsage {
    let entry = this.entries.get(clusterId);
    if (!entry) {
      entry = { usedBytes: 0, reservedBytes: 0, fileCount: 0, reservedFiles: 0 };
      this.entries.set(clusterId, entry);
    }
    return entry;
  }

  reserve(
    clusterId: string,
    expectedLogicalBytes: number,
    expectedNewFiles: number,
    limits: MiniStorageLimits
  ): StorageReservationLease {
    resolveContainedTenantPath(this.tenantsRoot, clusterId);
    const roundedExpected = roundUpToStorageBlock(expectedLogicalBytes);
    const newFiles = Math.max(0, Math.trunc(expectedNewFiles));
    const entry = this.getOrInitEntry(clusterId);

    if (entry.usedBytes + entry.reservedBytes + roundedExpected > limits.maxStorageBytes) {
      throw new MiniStorageError(
        "storage_quota_exceeded",
        `Cluster ${clusterId} exceeds maxStorageBytes (${limits.maxStorageBytes})`,
        413
      );
    }
    if (entry.fileCount + entry.reservedFiles + newFiles > limits.maxFiles) {
      throw new MiniStorageError(
        "file_count_quota_exceeded",
        `Cluster ${clusterId} exceeds maxFiles (${limits.maxFiles})`,
        413
      );
    }

    entry.reservedBytes += roundedExpected;
    entry.reservedFiles += newFiles;
    let settled = false;

    return {
      commit(actualLogicalBytes: number, actualNewFiles: number): void {
        if (settled) return;
        const actualRounded = roundUpToStorageBlock(actualLogicalBytes);
        const committedFiles = Math.max(0, Math.trunc(actualNewFiles));
        const nextUsedBytes = entry.usedBytes + actualRounded;
        const nextFiles = entry.fileCount + committedFiles;
        const otherReservedBytes = Math.max(0, entry.reservedBytes - roundedExpected);
        const otherReservedFiles = Math.max(0, entry.reservedFiles - newFiles);
        if (nextUsedBytes + otherReservedBytes > limits.maxStorageBytes) {
          entry.reservedBytes = otherReservedBytes;
          entry.reservedFiles = otherReservedFiles;
          settled = true;
          throw new MiniStorageError(
            "storage_quota_exceeded",
            `Cluster ${clusterId} actual write exceeds maxStorageBytes`,
            413
          );
        }
        if (nextFiles + otherReservedFiles > limits.maxFiles) {
          entry.reservedBytes = otherReservedBytes;
          entry.reservedFiles = otherReservedFiles;
          settled = true;
          throw new MiniStorageError(
            "file_count_quota_exceeded",
            `Cluster ${clusterId} actual write exceeds maxFiles`,
            413
          );
        }
        entry.reservedBytes = otherReservedBytes;
        entry.reservedFiles = otherReservedFiles;
        entry.usedBytes = nextUsedBytes;
        entry.fileCount = nextFiles;
        settled = true;
      },
      release(): void {
        if (settled) return;
        entry.reservedBytes = Math.max(0, entry.reservedBytes - roundedExpected);
        entry.reservedFiles = Math.max(0, entry.reservedFiles - newFiles);
        settled = true;
      }
    };
  }

  /**
   * Reserves quota for creating or overwriting a file using exact block-aligned deltas:
   * charges `0` new files when `existingLogicalBytes !== null`, reserves only positive
   * block growth (`max(0, roundUp(new) - roundUp(old))`), and on commit applies the
   * signed block delta so shrinking an existing file releases reclaimed blocks.
   */
  reserveOverwrite(
    clusterId: string,
    existingLogicalBytes: number | null,
    expectedNewLogicalBytes: number,
    limits: MiniStorageLimits
  ): StorageReservationLease {
    resolveContainedTenantPath(this.tenantsRoot, clusterId);
    const existed = existingLogicalBytes !== null;
    const oldRounded = existed ? roundUpToStorageBlock(existingLogicalBytes) : 0;
    const expectedNewRounded = roundUpToStorageBlock(expectedNewLogicalBytes);
    const expectedPositiveDelta = Math.max(0, expectedNewRounded - oldRounded);
    const expectedNewFiles = existed ? 0 : 1;
    const entry = this.getOrInitEntry(clusterId);

    if (
      expectedPositiveDelta > 0 &&
      entry.usedBytes + entry.reservedBytes + expectedPositiveDelta > limits.maxStorageBytes
    ) {
      throw new MiniStorageError(
        "storage_quota_exceeded",
        `Cluster ${clusterId} exceeds maxStorageBytes (${limits.maxStorageBytes})`,
        413
      );
    }
    if (
      expectedNewFiles > 0 &&
      entry.fileCount + entry.reservedFiles + expectedNewFiles > limits.maxFiles
    ) {
      throw new MiniStorageError(
        "file_count_quota_exceeded",
        `Cluster ${clusterId} exceeds maxFiles (${limits.maxFiles})`,
        413
      );
    }

    entry.reservedBytes += expectedPositiveDelta;
    entry.reservedFiles += expectedNewFiles;
    let settled = false;

    return {
      commit(actualNewLogicalBytes: number, actualNewFiles = expectedNewFiles): void {
        if (settled) return;
        const actualNewRounded = roundUpToStorageBlock(actualNewLogicalBytes);
        const signedBlockDelta = actualNewRounded - oldRounded;
        const committedFiles = Math.max(0, Math.trunc(actualNewFiles));
        const nextUsedBytes = Math.max(0, entry.usedBytes + signedBlockDelta);
        const nextFiles = entry.fileCount + committedFiles;
        const otherReservedBytes = Math.max(0, entry.reservedBytes - expectedPositiveDelta);
        const otherReservedFiles = Math.max(0, entry.reservedFiles - expectedNewFiles);
        if (signedBlockDelta > 0 && nextUsedBytes + otherReservedBytes > limits.maxStorageBytes) {
          entry.reservedBytes = otherReservedBytes;
          entry.reservedFiles = otherReservedFiles;
          settled = true;
          throw new MiniStorageError(
            "storage_quota_exceeded",
            `Cluster ${clusterId} actual write exceeds maxStorageBytes`,
            413
          );
        }
        if (committedFiles > 0 && nextFiles + otherReservedFiles > limits.maxFiles) {
          entry.reservedBytes = otherReservedBytes;
          entry.reservedFiles = otherReservedFiles;
          settled = true;
          throw new MiniStorageError(
            "file_count_quota_exceeded",
            `Cluster ${clusterId} actual write exceeds maxFiles`,
            413
          );
        }
        entry.reservedBytes = otherReservedBytes;
        entry.reservedFiles = otherReservedFiles;
        entry.usedBytes = nextUsedBytes;
        entry.fileCount = nextFiles;
        settled = true;
      },
      release(): void {
        if (settled) return;
        entry.reservedBytes = Math.max(0, entry.reservedBytes - expectedPositiveDelta);
        entry.reservedFiles = Math.max(0, entry.reservedFiles - expectedNewFiles);
        settled = true;
      }
    };
  }

  /**
   * Byte-counting stream transform for chunked writes lacking trusted `Content-Length`.
   * Destroys the stream with `MiniStorageError("storage_quota_exceeded")` immediately on overflow.
   */
  createByteLimitTransform(
    clusterId: string,
    limits: MiniStorageLimits,
    newFiles = 1,
    perStreamCapBytes?: number
  ): { transform: Transform; getBytesWritten: () => number; commit: () => void; release: () => void } {
    resolveContainedTenantPath(this.tenantsRoot, clusterId);
    const entry = this.getOrInitEntry(clusterId);
    const fileDelta = Math.max(0, Math.trunc(newFiles));
    if (entry.fileCount + entry.reservedFiles + fileDelta > limits.maxFiles) {
      throw new MiniStorageError(
        "file_count_quota_exceeded",
        `Cluster ${clusterId} exceeds maxFiles (${limits.maxFiles})`,
        413
      );
    }

    entry.reservedFiles += fileDelta;
    let totalBytes = 0;
    let reservedSoFar = 0;
    let settled = false;

    const release = (): void => {
      if (settled) return;
      entry.reservedBytes = Math.max(0, entry.reservedBytes - reservedSoFar);
      entry.reservedFiles = Math.max(0, entry.reservedFiles - fileDelta);
      settled = true;
    };

    const commit = (): void => {
      if (settled) return;
      entry.reservedBytes = Math.max(0, entry.reservedBytes - reservedSoFar);
      entry.reservedFiles = Math.max(0, entry.reservedFiles - fileDelta);
      entry.usedBytes += roundUpToStorageBlock(totalBytes);
      entry.fileCount += fileDelta;
      settled = true;
    };

    const transform = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        totalBytes += chunk.length;
        if (perStreamCapBytes !== undefined && totalBytes > perStreamCapBytes) {
          release();
          callback(
            new MiniStorageError(
              "stream_limit_exceeded",
              `Write stream exceeds ${perStreamCapBytes} bytes`,
              413
            )
          );
          return;
        }
        const neededRounded = roundUpToStorageBlock(totalBytes);
        const delta = neededRounded - reservedSoFar;
        if (delta > 0) {
          if (entry.usedBytes + entry.reservedBytes + delta > limits.maxStorageBytes) {
            release();
            callback(
              new MiniStorageError(
                "storage_quota_exceeded",
                `Cluster ${clusterId} exceeds maxStorageBytes (${limits.maxStorageBytes})`,
                413
              )
            );
            return;
          }
          entry.reservedBytes += delta;
          reservedSoFar = neededRounded;
        }
        callback(null, chunk);
      }
    });

    return {
      transform,
      getBytesWritten: () => totalBytes,
      commit,
      release
    };
  }
}

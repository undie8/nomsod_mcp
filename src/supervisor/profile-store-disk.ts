import { promises as fs } from "node:fs";
import path from "node:path";
import type { ProfileManifest } from "../shared/profile-types.js";
import {
  assertNoSymlinkInside,
  atomicWriteUtf8,
  decodeStrictUtf8Buffer,
  isConfirmedMissing,
  pruneEmptyDirs,
  safeUnlink,
  sha256Utf8
} from "./cluster-sync-utils.js";
import {
  MANIFEST_FILENAME,
  MAX_MANIFEST_BYTES,
  MAX_PROFILE_FILE_BYTES,
  MAX_TOMBSTONES,
  resolveSafeProfilePath,
  validateProfileRelativePath
} from "./profile-store-helpers.js";

export interface ProfileFileHashCacheEntry {
  sha256: string;
  bytes: number;
  mtimeMs: number;
  size: number;
}

export interface ProfileDiskContext {
  profileDir: string;
  nodeName: string;
  tombstoneRetentionDays: number;
  manifest: ProfileManifest;
  fileHashCache: Map<string, ProfileFileHashCacheEntry>;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
}

export function profileManifestPath(profileDir: string): string {
  return path.join(profileDir, MANIFEST_FILENAME);
}

export function pruneExcessProfileTombstones(manifest: ProfileManifest): void {
  const tombstones = Object.values(manifest.entries).filter(e => e.deleted);
  if (tombstones.length <= MAX_TOMBSTONES) return;
  tombstones.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  const removeCount = tombstones.length - MAX_TOMBSTONES;
  for (let i = 0; i < removeCount; i++) {
    delete manifest.entries[tombstones[i].relativePath];
  }
}

export async function saveProfileManifestToDisk(
  profileDir: string,
  nodeName: string,
  manifest: ProfileManifest
): Promise<void> {
  manifest.nodeName = nodeName;
  pruneExcessProfileTombstones(manifest);
  const target = profileManifestPath(profileDir);
  await assertNoSymlinkInside(target, profileDir);
  let json = JSON.stringify(manifest, null, 2) + "\n";
  if (Buffer.byteLength(json, "utf8") > MAX_MANIFEST_BYTES) {
    const tombstones = Object.values(manifest.entries)
      .filter(e => e.deleted)
      .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    for (const tombstone of tombstones) {
      delete manifest.entries[tombstone.relativePath];
      json = JSON.stringify(manifest, null, 2) + "\n";
      if (Buffer.byteLength(json, "utf8") <= MAX_MANIFEST_BYTES) break;
    }
    if (Buffer.byteLength(json, "utf8") > MAX_MANIFEST_BYTES) {
      json = JSON.stringify(manifest);
    }
  }
  await atomicWriteUtf8(target, json);
}

export async function scanProfileDiskFiles(
  ctx: Pick<ProfileDiskContext, "profileDir" | "fileHashCache" | "log">
): Promise<{
  files: Map<string, { sha256: string; bytes: number; mtimeMs: number }>;
  presentPaths: Set<string>;
}> {
  const files = new Map<string, { sha256: string; bytes: number; mtimeMs: number }>();
  const presentPaths = new Set<string>();

  const inspectFile = async (relPath: string, absPath: string) => {
    try {
      await assertNoSymlinkInside(absPath, ctx.profileDir);
      const lstat = await fs.lstat(absPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      presentPaths.add(relPath);
      if (lstat.size > MAX_PROFILE_FILE_BYTES) {
        ctx.fileHashCache.delete(relPath);
        ctx.log("warn", `[profile-sync] skipping oversize file (${lstat.size} bytes): ${relPath}`);
        return;
      }
      const cached = ctx.fileHashCache.get(relPath);
      if (cached && cached.mtimeMs === lstat.mtimeMs && cached.size === lstat.size) {
        files.set(relPath, {
          sha256: cached.sha256,
          bytes: cached.bytes,
          mtimeMs: Math.round(lstat.mtimeMs)
        });
        return;
      }
      const buf = await fs.readFile(absPath);
      if (buf.length > MAX_PROFILE_FILE_BYTES) {
        ctx.fileHashCache.delete(relPath);
        return;
      }
      const content = decodeStrictUtf8Buffer(buf);
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > MAX_PROFILE_FILE_BYTES) {
        ctx.fileHashCache.delete(relPath);
        return;
      }
      const sha256 = sha256Utf8(content);
      ctx.fileHashCache.set(relPath, {
        sha256,
        bytes,
        mtimeMs: lstat.mtimeMs,
        size: lstat.size
      });
      files.set(relPath, {
        sha256,
        bytes,
        mtimeMs: Math.round(lstat.mtimeMs)
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        presentPaths.add(relPath);
      }
    }
  };

  await inspectFile("AGENTS.md", path.join(ctx.profileDir, "AGENTS.md"));

  const skillsRoot = path.join(ctx.profileDir, "skills");
  try {
    await assertNoSymlinkInside(skillsRoot, ctx.profileDir);
  } catch {
    return { files, presentPaths };
  }

  const walkSkills = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.toLowerCase().endsWith(".tmp")) continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walkSkills(abs, rel, depth + 1);
      } else if (entry.isFile()) {
        const valid = validateProfileRelativePath(rel);
        if (valid && valid === rel) {
          await inspectFile(valid, abs);
        }
      }
    }
  };

  await walkSkills(skillsRoot, "skills", 1);
  return { files, presentPaths };
}

export async function reconcileProfileLocalDisk(
  ctx: ProfileDiskContext
): Promise<{ changed: boolean; nowMs: number }> {
  const { files: onDisk, presentPaths } = await scanProfileDiskFiles(ctx);
  let changed = false;
  const nowMs = ctx.now();

  for (const [relPath, file] of onDisk.entries()) {
    const existing = Object.hasOwn(ctx.manifest.entries, relPath)
      ? ctx.manifest.entries[relPath]
      : undefined;
    if (!existing) {
      const clampedMtime = Math.max(0, Math.min(file.mtimeMs, nowMs));
      ctx.manifest.entries[relPath] = {
        relativePath: relPath,
        sha256: file.sha256,
        bytes: file.bytes,
        updatedAtMs: clampedMtime,
        originNode: ctx.nodeName
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, clampedMtime);
      changed = true;
    } else if (existing.deleted) {
      if (file.mtimeMs <= existing.updatedAtMs) {
        const abs = resolveSafeProfilePath(ctx.profileDir, relPath);
        try {
          await assertNoSymlinkInside(abs, ctx.profileDir);
          await safeUnlink(abs);
          await pruneEmptyDirs(path.dirname(abs), ctx.profileDir);
        } catch {}
        ctx.fileHashCache.delete(relPath);
        continue;
      }
      const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
      ctx.manifest.entries[relPath] = {
        relativePath: relPath,
        sha256: file.sha256,
        bytes: file.bytes,
        updatedAtMs,
        originNode: ctx.nodeName
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, updatedAtMs);
      changed = true;
    } else if (existing.sha256 !== file.sha256) {
      const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
      ctx.manifest.entries[relPath] = {
        relativePath: relPath,
        sha256: file.sha256,
        bytes: file.bytes,
        updatedAtMs,
        originNode: ctx.nodeName
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, updatedAtMs);
      changed = true;
    }
  }

  for (const [relPath, existing] of Object.entries(ctx.manifest.entries)) {
    if (!existing.deleted && !presentPaths.has(relPath)) {
      const abs = resolveSafeProfilePath(ctx.profileDir, relPath);
      if (!(await isConfirmedMissing(abs))) continue;
      ctx.fileHashCache.delete(relPath);
      const updatedAtMs = Math.max(nowMs, existing.updatedAtMs + 1);
      ctx.manifest.entries[relPath] = {
        relativePath: relPath,
        sha256: "",
        bytes: 0,
        updatedAtMs,
        originNode: ctx.nodeName,
        deleted: true
      };
      ctx.manifest.updatedAtMs = Math.max(ctx.manifest.updatedAtMs, updatedAtMs);
      changed = true;
    }
  }

  const tombstoneCutoff = nowMs - ctx.tombstoneRetentionDays * 24 * 60 * 60 * 1000;
  for (const [relPath, existing] of Object.entries(ctx.manifest.entries)) {
    if (existing.deleted && existing.updatedAtMs < tombstoneCutoff) {
      delete ctx.manifest.entries[relPath];
      changed = true;
    }
  }

  if (changed) {
    await saveProfileManifestToDisk(ctx.profileDir, ctx.nodeName, ctx.manifest);
  }
  return { changed, nowMs };
}

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { assertSafeSystemWritePath } from "./file-safety-and-lint.js";
import { isEphemeralSupportMode } from "./temp-dir.js";

export interface FileBackupEntry {
  backupId: string;
  path: string;
  sha256: string;
  bytes: number;
  reason: "fs.patch" | "fs.write" | "fs.restore" | "fs.transfer";
  createdAtMs: number;
}

interface FileBackupIndex {
  version: 1;
  entries: FileBackupEntry[];
}

const BACKUP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;
const DEFAULT_MAX_BACKUPS = 30;
const DEFAULT_MAX_BACKUP_BYTES = 2 * 1024 * 1024;
const dirIndexChains = new Map<string, Promise<void>>();

async function withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir).toLowerCase();
  const prev = dirIndexChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const chained = prev.catch(() => {}).then(() => current);
  dirIndexChains.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (dirIndexChains.get(key) === chained) {
      dirIndexChains.delete(key);
    }
  }
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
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
}

function resolveBackupDir(overrideDir?: string): string {
  if (overrideDir) return path.resolve(overrideDir);
  if (process.env.NOMSOD_FILE_BACKUPS_DIR?.trim()) {
    return path.resolve(process.env.NOMSOD_FILE_BACKUPS_DIR.trim());
  }
  return path.resolve(process.cwd(), "data", "file-backups");
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function indexPath(dir: string): string {
  return path.join(dir, "index.json");
}

function backupFilePath(dir: string, backupId: string): string {
  if (!BACKUP_ID_RE.test(backupId)) {
    throw new Error(`Invalid backupId: ${backupId}`);
  }
  return path.join(dir, `${backupId}.bak`);
}

async function readIndex(dir: string): Promise<FileBackupIndex> {
  try {
    const raw = await fs.readFile(indexPath(dir), "utf8");
    const parsed = JSON.parse(raw) as Partial<FileBackupIndex>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) {
      return {
        version: 1,
        entries: parsed.entries.filter(
          (e): e is FileBackupEntry =>
            Boolean(
              e &&
                typeof e.backupId === "string" &&
                BACKUP_ID_RE.test(e.backupId) &&
                typeof e.path === "string" &&
                typeof e.sha256 === "string"
            )
        )
      };
    }
  } catch {
    // Fresh or missing index
  }
  return { version: 1, entries: [] };
}

async function writeIndexAtomic(dir: string, index: FileBackupIndex): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = indexPath(dir);
  const tmp = path.join(dir, `.index.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(index, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await renameWithRetry(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export async function captureFileBackup(
  targetPath: string,
  reason: FileBackupEntry["reason"],
  options?: { backupDir?: string; maxBackups?: number; maxBytes?: number }
): Promise<FileBackupEntry | null> {
  if (isEphemeralSupportMode()) {
    return null;
  }
  const resolvedTarget = path.resolve(targetPath);
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BACKUP_BYTES;
  const maxBackups = options?.maxBackups ?? DEFAULT_MAX_BACKUPS;
  const dir = resolveBackupDir(options?.backupDir);

  let stat: import("node:fs").Stats;
  try {
    stat = await fs.lstat(resolvedTarget);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) {
    return null;
  }

  try {
    const buf = await fs.readFile(resolvedTarget);
    if (buf.length > maxBytes) return null;
    const sha256 = sha256Buffer(buf);
    const nowMs = Date.now();
    const baseSlug = path
      .basename(resolvedTarget)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    const backupId = `${nowMs}-${baseSlug || "file"}-${randomBytes(4).toString("hex")}`;

    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const backupFile = backupFilePath(dir, backupId);
    await fs.writeFile(backupFile, buf, { mode: 0o600 });

    const entry: FileBackupEntry = {
      backupId,
      path: resolvedTarget,
      sha256,
      bytes: buf.length,
      reason,
      createdAtMs: nowMs
    };

    try {
      await withDirLock(dir, async () => {
        const index = await readIndex(dir);
        index.entries.unshift(entry);

        // Prune excess backups
        if (index.entries.length > maxBackups) {
          const removed = index.entries.splice(maxBackups);
          for (const old of removed) {
            await fs.unlink(backupFilePath(dir, old.backupId)).catch(() => undefined);
          }
        }

        await writeIndexAtomic(dir, index);
      });
    } catch (err) {
      await fs.unlink(backupFile).catch(() => undefined);
      throw err;
    }
    return entry;
  } catch {
    return null;
  }
}

export async function listFileBackups(options?: {
  path?: string;
  limit?: number;
  backupDir?: string;
}): Promise<{ backupDir: string; total: number; backups: FileBackupEntry[] }> {
  if (isEphemeralSupportMode()) {
    return { backupDir: "", total: 0, backups: [] };
  }
  const dir = resolveBackupDir(options?.backupDir);
  const index = await readIndex(dir);
  const filterNorm = options?.path ? path.resolve(options.path).toLowerCase() : "";
  const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 20), 1), 100);

  const filtered = filterNorm
    ? index.entries.filter(e => path.resolve(e.path).toLowerCase() === filterNorm)
    : index.entries;

  return {
    backupDir: dir,
    total: filtered.length,
    backups: filtered.slice(0, limit)
  };
}

export async function restoreFileBackup(
  backupId: string,
  options?: { targetPath?: string; backupDir?: string }
): Promise<{
  ok: true;
  backupId: string;
  restoredPath: string;
  sha256: string;
  bytes: number;
  preRestoreBackupId: string | null;
}> {
  if (isEphemeralSupportMode()) {
    throw new Error("File backups are disabled in ephemeral support mode.");
  }
  if (!BACKUP_ID_RE.test(backupId)) {
    throw new Error(`Invalid backupId "${backupId}".`);
  }
  const dir = resolveBackupDir(options?.backupDir);
  const index = await readIndex(dir);
  const entry = index.entries.find(e => e.backupId === backupId);
  if (!entry) {
    throw new Error(`Backup not found: ${backupId}`);
  }

  const bakPath = backupFilePath(dir, backupId);
  const buf = await fs.readFile(bakPath);
  const actualSha = sha256Buffer(buf);
  if (actualSha !== entry.sha256) {
    throw new Error(
      `Backup integrity check failed for ${backupId}: expected ${entry.sha256}, got ${actualSha}.`
    );
  }

  const rawDestPath = options?.targetPath || entry.path;
  assertSafeSystemWritePath(rawDestPath);
  const destPath = path.resolve(rawDestPath);

  let prevStat: import("node:fs").Stats | null = null;
  try {
    prevStat = await fs.lstat(destPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  if (prevStat) {
    if (prevStat.isSymbolicLink() || prevStat.isDirectory()) {
      throw new Error(`Refusing to restore backup to symlink or directory: ${destPath}`);
    }
    if (!prevStat.isFile()) {
      throw new Error(`Refusing to restore backup to non-regular file: ${destPath}`);
    }
  }
  const prevMode = prevStat ? (prevStat.mode & 0o777) : undefined;
  const preRestore = await captureFileBackup(destPath, "fs.restore", { backupDir: dir });

  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const tmpDest = path.join(
    path.dirname(destPath),
    `.nomsod-restore-${process.pid}-${randomBytes(4).toString("hex")}.tmp`
  );
  try {
    await fs.writeFile(tmpDest, buf, prevMode !== undefined ? { mode: prevMode } : undefined);
    if (prevMode !== undefined && process.platform !== "win32") {
      await fs.chmod(tmpDest, prevMode).catch(() => undefined);
    }
    await renameWithRetry(tmpDest, destPath);
  } catch (err) {
    await fs.unlink(tmpDest).catch(() => undefined);
    throw err;
  }

  return {
    ok: true,
    backupId,
    restoredPath: destPath,
    sha256: actualSha,
    bytes: buf.length,
    preRestoreBackupId: preRestore?.backupId || null
  };
}

import crypto from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserProfileInfo } from "../shared/browser-types.js";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
]);

export interface ProfileLockMetadata {
  pid: number;
  browserPid?: number;
  port?: number;
  headless: boolean;
  startedAt: string;
  lockToken?: string;
}

export interface ProfileLockHandle {
  profileName: string;
  profileDir: string;
  lockPath: string;
  lockToken: string;
  update(patch: Partial<ProfileLockMetadata>): Promise<void>;
  release(): Promise<void>;
}

export function getProfilesBaseDir(): string {
  const override = process.env.NOMSOD_BROWSER_PROFILES_DIR?.trim();
  if (override) return path.resolve(override);

  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "Nomsod MCP", "browser-profiles");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Nomsod MCP", "browser-profiles");
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdgData, "nomsod-mcp", "browser-profiles");
}

export function validateProfileName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid browser profile name "${raw}". Use 1-48 lowercase letters, digits, hyphens, or underscores starting with a letter or digit.`
    );
  }
  if (WINDOWS_RESERVED_NAMES.has(name)) {
    throw new Error(`Browser profile name "${name}" is a reserved Windows device name and cannot be used.`);
  }
  return name;
}

export function resolveProfileDir(rawName: string): { name: string; dir: string; baseDir: string } {
  const name = validateProfileName(rawName);
  const baseDir = path.resolve(getProfilesBaseDir());
  const dir = path.resolve(baseDir, name);
  const expectedPrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!dir.startsWith(expectedPrefix) || path.basename(dir) !== name) {
    throw new Error(`Resolved profile path escapes browser profiles directory: ${name}`);
  }
  return { name, dir, baseDir };
}

export function assertProfileEnvironmentAllowed(options: { headed: boolean }): void {
  if (process.env.NOMSOD_ALLOW_SYSTEM_BROWSER === "1") return;
  if (process.platform === "win32") {
    const user = (process.env.USERNAME || "").toUpperCase();
    const domain = (process.env.USERDOMAIN || "").toUpperCase();
    if (user === "SYSTEM" || user.endsWith("$") || domain === "NT AUTHORITY") {
      throw new Error(
        "Persistent or headed browser profiles cannot run under Windows SYSTEM / Session 0. Sign in to an interactive desktop user session first."
      );
    }
  }
  if (options.headed && process.platform === "linux") {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new Error(
        "Headed browser mode requires DISPLAY or WAYLAND_DISPLAY on Linux (none detected)."
      );
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function normalizePathForComparison(p: string): string {
  const normalized = path.normalize(p);
  if (process.platform === "darwin" && (normalized.startsWith("/private/var/") || normalized.startsWith("/private/tmp/"))) {
    return normalized.slice("/private".length);
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function assertNotSymlinkDir(targetPath: string, label: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(targetPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`${label} must be a regular directory (symlinks and junctions are rejected): ${targetPath}`);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

async function assertDirResolvesInsideBase(baseDir: string, dir: string, profileName: string): Promise<void> {
  const baseReal = await fsp.realpath(baseDir);
  const dirReal = await fsp.realpath(dir);
  const normBase = normalizePathForComparison(baseReal);
  const normDir = normalizePathForComparison(dirReal);
  const expectedPrefix = normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`;
  const expectedBaseName = process.platform === "win32" ? profileName.toLowerCase() : profileName;
  if (!normDir.startsWith(expectedPrefix) || path.basename(normDir) !== expectedBaseName) {
    throw new Error(`Resolved profile path escapes browser profiles directory: ${profileName}`);
  }
}

async function readLockFile(lockPath: string): Promise<ProfileLockMetadata | null> {
  try {
    const raw = await fsp.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ProfileLockMetadata>;
    if (typeof parsed.pid === "number") {
      return {
        pid: parsed.pid,
        browserPid: typeof parsed.browserPid === "number" ? parsed.browserPid : undefined,
        port: typeof parsed.port === "number" ? parsed.port : undefined,
        headless: parsed.headless !== false,
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        lockToken: typeof parsed.lockToken === "string" ? parsed.lockToken : undefined
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isLockLive(meta: ProfileLockMetadata | null): boolean {
  if (!meta) return false;
  if (meta.browserPid && isProcessAlive(meta.browserPid)) return true;
  if (meta.pid && isProcessAlive(meta.pid)) return true;
  return false;
}

export async function acquireProfileLock(
  rawName: string,
  initial: { headless: boolean }
): Promise<ProfileLockHandle> {
  const { name, dir, baseDir } = resolveProfileDir(rawName);
  await assertNotSymlinkDir(baseDir, "Browser profiles base directory");
  await fsp.mkdir(baseDir, { recursive: true, mode: 0o700 });
  await assertNotSymlinkDir(baseDir, "Browser profiles base directory");

  await assertNotSymlinkDir(dir, `Browser profile directory "${name}"`);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNotSymlinkDir(dir, `Browser profile directory "${name}"`);
  await assertDirResolvesInsideBase(baseDir, dir, name);

  const lockPath = path.join(dir, ".nomsod-lock.json");
  const lockToken = crypto.randomUUID();
  let currentMeta: ProfileLockMetadata = {
    pid: process.pid,
    headless: initial.headless,
    startedAt: new Date().toISOString(),
    lockToken
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const tmpPath = path.join(dir, `.nomsod-lock.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      const fh = await fsp.open(tmpPath, "wx", 0o600);
      try {
        await fh.writeFile(JSON.stringify(currentMeta, null, 2), "utf8");
      } finally {
        await fh.close();
      }
      await fsp.link(tmpPath, lockPath);
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      const existing = await readLockFile(lockPath);
      if (isLockLive(existing)) {
        throw new Error(
          `Browser profile "${name}" is already in use by PID ${existing?.browserPid ?? existing?.pid}. Close it first before opening again.`
        );
      }
      if (!existing) {
        try {
          const st = await fsp.stat(lockPath);
          if (Date.now() - st.mtimeMs < 5000) {
            throw new Error(
              `Browser profile "${name}" lock is currently contended. Close the other session or retry shortly.`
            );
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw statErr;
          }
        }
      }
      // Stale lock from a crashed process — remove and retry once.
      await fsp.unlink(lockPath).catch(() => {});
      continue;
    } finally {
      await fsp.unlink(tmpPath).catch(() => {});
    }

    // Safe to remove any stale DevToolsActivePort now that we exclusively hold the profile lock.
    await fsp.unlink(path.join(dir, "DevToolsActivePort")).catch(() => {});
    let released = false;
    return {
      profileName: name,
      profileDir: dir,
      lockPath,
      lockToken,
      async update(patch) {
        if (released) return;
        const onDisk = await readLockFile(lockPath);
        if (onDisk?.lockToken !== lockToken) return;
        currentMeta = { ...currentMeta, ...patch, lockToken };
        const updateTmp = path.join(dir, `.nomsod-lock.${process.pid}.${crypto.randomUUID()}.tmp`);
        try {
          const fh = await fsp.open(updateTmp, "wx", 0o600);
          try {
            await fh.writeFile(JSON.stringify(currentMeta, null, 2), "utf8");
          } finally {
            await fh.close();
          }
          await fsp.rename(updateTmp, lockPath);
        } catch {
          await fsp.unlink(updateTmp).catch(() => {});
        }
      },
      async release() {
        if (released) return;
        released = true;
        const onDisk = await readLockFile(lockPath);
        if (onDisk?.lockToken === lockToken) {
          await fsp.unlink(lockPath).catch(() => {});
        }
      }
    };
  }

  throw new Error(`Failed to acquire exclusive lock for browser profile "${name}".`);
}

export async function listBrowserProfiles(activeProfile: string | null): Promise<BrowserProfileInfo[]> {
  const baseDir = path.resolve(getProfilesBaseDir());
  let entries;
  try {
    entries = await fsp.readdir(baseDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }

  const out: BrowserProfileInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!PROFILE_NAME_RE.test(entry.name)) continue;
    const dir = path.join(baseDir, entry.name);
    let lastUsedAt: string | undefined;
    try {
      const stat = await fsp.stat(dir);
      lastUsedAt = stat.mtime.toISOString();
    } catch {}
    const lock = await readLockFile(path.join(dir, ".nomsod-lock.json"));
    out.push({
      name: entry.name,
      active: activeProfile === entry.name,
      locked: isLockLive(lock),
      headless: lock ? lock.headless : undefined,
      lastUsedAt
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export async function deleteBrowserProfile(
  rawName: string,
  activeProfile: string | null
): Promise<{ ok: boolean; name: string; deleted: boolean }> {
  const { name, dir, baseDir } = resolveProfileDir(rawName);
  if (activeProfile === name) {
    throw new Error(`Browser profile "${name}" is currently active. Call browser_close first before deleting it.`);
  }
  const baseExists = await assertNotSymlinkDir(baseDir, "Browser profiles base directory");
  if (!baseExists) {
    return { ok: true, name, deleted: false };
  }
  const dirExists = await assertNotSymlinkDir(dir, `Browser profile directory "${name}"`);
  if (!dirExists) {
    return { ok: true, name, deleted: false };
  }
  await assertDirResolvesInsideBase(baseDir, dir, name);

  const lock = await acquireProfileLock(name, { headless: true });
  const stagedDir = path.join(baseDir, `.deleting-${name}-${crypto.randomUUID()}`);
  try {
    await assertNotSymlinkDir(dir, `Browser profile directory "${name}"`);
    await assertDirResolvesInsideBase(baseDir, dir, name);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fsp.rename(dir, stagedDir);
        break;
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException)?.code;
        if (attempt < 4 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
          await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
          continue;
        }
        throw renameErr;
      }
    }
  } catch (err) {
    await lock.release().catch(() => {});
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, name, deleted: false };
    }
    throw err;
  }

  // Lock file moved into stagedDir; mark handle released and remove staged directory.
  await lock.release().catch(() => {});
  await fsp.rm(stagedDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  return { ok: true, name, deleted: true };
}

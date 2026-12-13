import { createHash, randomBytes } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAX_REVOKED_DEVICES_PER_CLUSTER,
  MiniPresenceSnapshotSchema,
  MiniRegistrySnapshotSchema,
  createEmptyRegistrySnapshot,
  validateRegistryInvariants,
  type MiniPresenceSnapshot,
  type MiniRegistrySnapshot,
  type MiniRevocationEvent
} from "../shared/mini-types.js";

export const REGISTRY_FILENAME = "registry.json";
export const REGISTRY_PREV_FILENAME = "registry.json.prev";
export const REGISTRY_LOCK_FILENAME = "registry.lock";
export const PRESENCE_FILENAME = "presence.json";

const MAX_ID_GEN_ATTEMPTS = 64;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const IGNORABLE_DIR_FSYNC_CODES = new Set(["EISDIR", "EPERM", "EINVAL", "EBADF"]);
const RETRYABLE_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const LOCK_STALE_UNPARSEABLE_MS = 5_000;

interface RegistryLockMetadata {
  pid: number;
  host?: string;
  bootId?: string | null;
  startedAtMs?: number;
  nonce?: string;
}

const activeProcessLocks = new Map<string, string>();
let cachedBootId: string | null | undefined;

function getProcessBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  if (process.platform !== "linux") {
    cachedBootId = null;
    return cachedBootId;
  }
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    cachedBootId = raw.length > 0 ? raw : null;
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
}

function parseLockMetadata(raw: string): RegistryLockMetadata | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<RegistryLockMetadata>;
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        return {
          pid: parsed.pid,
          host: typeof parsed.host === "string" ? parsed.host : undefined,
          bootId: typeof parsed.bootId === "string" || parsed.bootId === null ? parsed.bootId : undefined,
          startedAtMs: typeof parsed.startedAtMs === "number" ? parsed.startedAtMs : undefined,
          nonce: typeof parsed.nonce === "string" ? parsed.nonce : undefined
        };
      }
      return null;
    } catch {
      return null;
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const pid = Number.parseInt(trimmed, 10);
    if (Number.isInteger(pid) && pid > 0) {
      return { pid };
    }
  }
  return null;
}

async function renameWithWindowsRetry(srcPath: string, dstPath: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.rename(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = getErrCode(err);
      if (attempt + 1 < maxAttempts && code && RETRYABLE_RENAME_CODES.has(code)) {
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export interface RegistryMutationOutcome<T> {
  result: T;
  skipPersist?: boolean;
  revocationEvent?: MiniRevocationEvent;
}

export class MiniRegistryError extends Error {
  readonly code: string;
  readonly httpStatus: 400 | 403 | 404 | 409 | 500;

  constructor(code: string, message: string, httpStatus: 400 | 403 | 404 | 409 | 500) {
    super(message);
    this.name = "MiniRegistryError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class AsyncFifoMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

export function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function getErrCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return getErrCode(err) === "EPERM";
  }
}

export async function fsyncDirectory(dirPath: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(dirPath, "r");
    await handle.sync();
  } catch (err) {
    const code = getErrCode(err);
    if (!code || !IGNORABLE_DIR_FSYNC_CODES.has(code)) {
      throw err;
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function generateUniqueId(prefix: "usr_" | "mini_", existing: ReadonlySet<string>): string {
  for (let i = 0; i < MAX_ID_GEN_ATTEMPTS; i += 1) {
    const candidate = `${prefix}${randomBytes(6).toString("hex")}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  throw new MiniRegistryError("id_generation_failed", `Failed to allocate unique ${prefix} ID`, 500);
}

export function generateOpaqueSecret(prefix: "nme_" | "nmd_"): {
  plaintext: string;
  tokenHash: string;
} {
  const plaintext = `${prefix}${randomBytes(32).toString("base64url")}`;
  return { plaintext, tokenHash: sha256Hex(plaintext) };
}

export function wrapInputError<T>(fn: () => T, code = "invalid_input"): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof MiniRegistryError) throw err;
    const message = err instanceof Error ? err.message : "Invalid input";
    throw new MiniRegistryError(code, message, 400);
  }
}

export function sanitizeOptionalReason(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (cleaned.length > 240) {
    throw new MiniRegistryError("invalid_reason", "statusReason must be at most 240 characters", 400);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function cloneSnapshot(snapshot: MiniRegistrySnapshot): MiniRegistrySnapshot {
  return structuredClone(snapshot);
}

export async function acquireLockfile(lockPath: string): Promise<void> {
  const resolvedLockPath = path.resolve(lockPath);
  const currentHost = os.hostname();
  const currentBootId = getProcessBootId();
  const nonce = randomBytes(8).toString("hex");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      const meta: RegistryLockMetadata = {
        pid: process.pid,
        host: currentHost,
        bootId: currentBootId,
        startedAtMs: Date.now(),
        nonce
      };
      await handle.writeFile(`${JSON.stringify(meta)}\n`, "utf8");
      await handle.sync();
      activeProcessLocks.set(resolvedLockPath, nonce);
      return;
    } catch (err) {
      if (getErrCode(err) !== "EEXIST") throw err;
      if (attempt === 0 && !activeProcessLocks.has(resolvedLockPath)) {
        const [raw, stat] = await Promise.all([
          fs.readFile(lockPath, "utf8").catch(() => ""),
          fs.stat(lockPath).catch(() => null)
        ]);
        const meta = parseLockMetadata(raw);
        let stale = false;
        if (!meta) {
          // Recover 0-byte or corrupted lockfiles left by a sudden crash/power loss.
          if (stat && Date.now() - stat.mtimeMs >= LOCK_STALE_UNPARSEABLE_MS) {
            stale = true;
          }
        } else if (meta.bootId && currentBootId && meta.bootId !== currentBootId) {
          stale = true;
        } else if (meta.host && meta.host !== currentHost) {
          stale = true;
        } else if (meta.pid === process.pid) {
          // Same PID (e.g. Docker PID 1 after container restart): if the lock carries a nonce
          // that is not owned by this live process, it belongs to a dead prior incarnation.
          if (meta.nonce && meta.nonce !== activeProcessLocks.get(resolvedLockPath)) {
            stale = true;
          }
        } else if (!isProcessAlive(meta.pid)) {
          stale = true;
        }
        if (stale) {
          await fs.unlink(lockPath).catch(() => undefined);
          continue;
        }
      }
      throw new MiniRegistryError("registry_locked", `Registry lockfile is held at ${lockPath}`, 409);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

export async function releaseLockfile(lockPath: string): Promise<void> {
  activeProcessLocks.delete(path.resolve(lockPath));
  await fs.unlink(lockPath).catch(() => undefined);
}

export async function cleanupOrphanRegistryTemps(dataDir: string): Promise<void> {
  const names = await fs.readdir(dataDir);
  for (const name of names) {
    if (name.startsWith(`${REGISTRY_FILENAME}.tmp.`)) {
      await fs.unlink(path.join(dataDir, name)).catch(() => undefined);
    }
  }
}

export async function loadRegistryFromDisk(dataDir: string): Promise<{
  snapshot: MiniRegistrySnapshot;
  presence: MiniPresenceSnapshot;
  needsInitialPersist: boolean;
}> {
  const registryPath = path.join(dataDir, REGISTRY_FILENAME);
  let snapshot: MiniRegistrySnapshot;
  let needsInitialPersist = false;

  try {
    const raw = await fs.readFile(registryPath, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (parseErr) {
      throw new MiniRegistryError(
        "registry_corrupt",
        `Failed to parse registry.json: ${parseErr instanceof Error ? parseErr.message : "invalid JSON"}`,
        500
      );
    }
    const parsed = MiniRegistrySnapshotSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new MiniRegistryError(
        "registry_corrupt",
        `registry.json failed schema validation: ${parsed.error.issues[0]?.message ?? "unknown"}`,
        500
      );
    }
    const violations = validateRegistryInvariants(parsed.data);
    if (violations.length > 0) {
      throw new MiniRegistryError(
        "registry_corrupt",
        `registry.json invariant violation: ${violations[0]}`,
        500
      );
    }
    snapshot = parsed.data;
  } catch (err) {
    if (getErrCode(err) !== "ENOENT") throw err;
    snapshot = createEmptyRegistrySnapshot();
    needsInitialPersist = true;
  }

  const presencePath = path.join(dataDir, PRESENCE_FILENAME);
  let presence: MiniPresenceSnapshot = { deviceLastSeenAtMs: {}, userLastLoginAtMs: {} };
  try {
    const rawPresence = await fs.readFile(presencePath, "utf8");
    const parsedPresence = MiniPresenceSnapshotSchema.safeParse(JSON.parse(rawPresence));
    if (parsedPresence.success) {
      presence = parsedPresence.data;
    }
  } catch {
    // Presence is volatile telemetry; start fresh if absent or partially written.
  }

  return { snapshot, presence, needsInitialPersist };
}

export async function persistRegistryToDisk(
  dataDir: string,
  registryPath: string,
  prevPath: string,
  snapshot: MiniRegistrySnapshot
): Promise<void> {
  const tmpPath = path.join(dataDir, `${REGISTRY_FILENAME}.tmp.${process.pid}.${snapshot.revision}`);
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, "w", 0o600);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;

    await fs.copyFile(registryPath, prevPath).catch(err => {
      if (getErrCode(err) !== "ENOENT") throw err;
    });
    await renameWithWindowsRetry(tmpPath, registryPath);
    await fsyncDirectory(dataDir);
  } catch (err) {
    await handle?.close().catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function persistPresenceToDisk(
  presencePath: string,
  presence: MiniPresenceSnapshot
): Promise<void> {
  const payload = JSON.stringify(presence);
  const tmp = `${presencePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
  await renameWithWindowsRetry(tmp, presencePath).catch(async () => {
    await fs.unlink(tmp).catch(() => undefined);
  });
}

export function pruneRevokedDevicesForCluster(
  snapshot: MiniRegistrySnapshot,
  clusterId: string
): void {
  const revoked = snapshot.devices
    .filter(d => d.clusterId === clusterId && d.status === "revoked")
    .sort((a, b) => (a.revokedAtMs ?? 0) - (b.revokedAtMs ?? 0));
  const excess = revoked.length - MAX_REVOKED_DEVICES_PER_CLUSTER;
  if (excess <= 0) return;
  const dropHashes = new Set(revoked.slice(0, excess).map(d => d.tokenHash));
  snapshot.devices = snapshot.devices.filter(d => !dropHashes.has(d.tokenHash));
}

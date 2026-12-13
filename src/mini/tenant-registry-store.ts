import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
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
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      await handle.sync();
      return;
    } catch (err) {
      if (getErrCode(err) !== "EEXIST") throw err;
      const raw = await fs.readFile(lockPath, "utf8").catch(() => "");
      const pid = Number.parseInt(raw.trim(), 10);
      if (
        attempt === 0 &&
        Number.isInteger(pid) &&
        pid > 0 &&
        pid !== process.pid &&
        !isProcessAlive(pid)
      ) {
        await fs.unlink(lockPath).catch(() => undefined);
        continue;
      }
      throw new MiniRegistryError("registry_locked", `Registry lockfile is held at ${lockPath}`, 409);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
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
    await fs.rename(tmpPath, registryPath);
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
  const tmp = `${presencePath}.tmp.${process.pid}`;
  await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
  await fs.rename(tmp, presencePath).catch(() => undefined);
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

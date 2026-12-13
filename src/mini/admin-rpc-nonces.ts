import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MINI_ADMIN_RPC_NONCE_TTL_MS } from "../shared/mini-contracts.js";
import { AsyncFifoMutex, getErrCode } from "./tenant-registry-store.js";

const DEFAULT_MAX_ENTRIES = 10_000;

interface PersistedNonceFile {
  schemaVersion: 1;
  entries: Record<string, number>;
}

export class AdminRpcNonceCapacityError extends Error {
  constructor() {
    super("Admin RPC replay store reached maximum active nonce capacity");
    this.name = "AdminRpcNonceCapacityError";
  }
}

/**
 * Durable `(keyId, nonce)` replay-protection cache stored under `<dataDir>/admin-rpc-nonces.json`.
 * All mutations are serialized through an in-process FIFO mutex and written atomically (tmp + rename)
 * so replays remain blocked across `nomsod-mini` restarts.
 */
export class AdminRpcNonceStore {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly mutex = new AsyncFifoMutex();
  private readonly entries = new Map<string, number>();
  private loaded = false;

  constructor(options: { filePath: string; ttlMs?: number; maxEntries?: number }) {
    this.filePath = options.filePath;
    this.ttlMs = options.ttlMs ?? MINI_ADMIN_RPC_NONCE_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  /**
   * Returns `true` when `(keyId, nonce)` has not been consumed within the replay window and
   * persists it durably before returning. Returns `false` if it is a replay.
   */
  async checkAndConsume(keyId: string, nonce: string, tsMs: number, nowMs: number): Promise<boolean> {
    return this.mutex.run(async () => {
      await this.ensureLoaded(nowMs);
      this.pruneExpired(nowMs);
      const compositeKey = `${keyId}:${nonce}`;
      const existingExpiry = this.entries.get(compositeKey);
      if (existingExpiry !== undefined && existingExpiry > nowMs) {
        return false;
      }
      if (this.entries.size >= this.maxEntries) {
        throw new AdminRpcNonceCapacityError();
      }
      const expiresAtMs = Math.max(nowMs, tsMs) + this.ttlMs;
      this.entries.set(compositeKey, expiresAtMs);
      await this.persist();
      return true;
    });
  }

  async size(nowMs = Date.now()): Promise<number> {
    return this.mutex.run(async () => {
      await this.ensureLoaded(nowMs);
      this.pruneExpired(nowMs);
      return this.entries.size;
    });
  }

  private async ensureLoaded(nowMs: number): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as { schemaVersion?: unknown }).schemaVersion === 1
      ) {
        const record = (parsed as { entries?: unknown }).entries;
        if (record && typeof record === "object" && !Array.isArray(record)) {
          for (const [key, exp] of Object.entries(record as Record<string, unknown>)) {
            if (typeof exp === "number" && Number.isFinite(exp) && exp > nowMs) {
              this.entries.set(key, exp);
            }
          }
        }
      }
    } catch (err) {
      if (getErrCode(err) !== "ENOENT") {
        throw err;
      }
    }
    this.loaded = true;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, exp] of this.entries.entries()) {
      if (exp <= nowMs) {
        this.entries.delete(key);
      }
    }
  }

  private async persist(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const obj: Record<string, number> = {};
    for (const [key, exp] of this.entries.entries()) {
      obj[key] = exp;
    }
    const payload: PersistedNonceFile = { schemaVersion: 1, entries: obj };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(tmpPath, "w", 0o600);
      await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(tmpPath, this.filePath);
    } catch (err) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}

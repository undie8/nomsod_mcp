import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { URL } from "node:url";
import { readDotEnvFile } from "../bootstrap/env.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  assertNoSymlinkInside,
  atomicWriteUtf8,
  createPeerRequestAuth,
  decodeStrictUtf8Buffer,
  httpRequestBuffer,
  isConfirmedMissing,
  isValidRemoteTimestamp,
  isWindowsReservedSegment,
  nullProtoRecord,
  readBoundedUtf8File,
  safeUnlink,
  sha256Utf8,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";

export type ClusterSecretsPeerProvider = () => Promise<string[]>;

export interface ClusterSecretsStoreOptions {
  rootDir: string;
  nodeName: string;
  clusterId?: string;
  clusterKey?: string;
  storeDir?: string;
  resolvePeers?: ClusterSecretsPeerProvider;
  syncIntervalMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
  onChange?: () => void | Promise<void>;
}

export interface ClusterSecretEnvelope {
  version: 1;
  key: string;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAtMs: number;
  originNode: string;
}

export interface ClusterSecretSummary {
  key: string;
  updatedAtMs: number;
  originNode: string;
}

export interface ClusterSecretsManifestEntry {
  key: string;
  sha256: string;
  bytes: number;
  updatedAtMs: number;
  originNode: string;
  deleted?: boolean;
}

export interface ClusterSecretsManifest {
  version: 1;
  updatedAtMs: number;
  entries: Record<string, ClusterSecretsManifestEntry>;
}

export interface ClusterSecretsSyncStatus {
  nodeName: string;
  storeDir: string;
  encryptionReady: boolean;
  totalSecrets: number;
  keys: string[];
  lastSyncAt: string | null;
  lastSyncPeersReached: number;
  lastSyncApplied: number;
  lastSyncError: string | null;
}

const MANIFEST_FILENAME = ".cluster-secrets-manifest.json";
const MAX_FILE_BYTES = 32 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_SECRETS = 200;
const MAX_MANIFEST_ENTRIES = 1_000;
const MAX_SECRET_VALUE_BYTES = 16 * 1024;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const RESERVED_NODE_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "COMSPEC",
  "SHELL",
  "PWD",
  "NODE_ENV",
  "PORT",
  "HOST"
]);

export const CLUSTER_SHARED_NOMSOD_KEYS = new Set([
  "NOMSOD_GOOGLE_AUTH_CLIENT_ID",
  "NOMSOD_GOOGLE_AUTH_CLIENT_SECRET",
  "NOMSOD_OWNER_EMAILS"
]);

export function isAllowedClusterSecretKey(key: string): boolean {
  if (!KEY_RE.test(key) || isWindowsReservedSegment(key)) return false;
  if (RESERVED_NODE_KEYS.has(key)) return false;
  if (key.startsWith("NOMSOD_") && !CLUSTER_SHARED_NOMSOD_KEYS.has(key)) return false;
  return true;
}

export function validateClusterSecretKey(raw: string): string {
  const key = String(raw || "").trim();
  if (!KEY_RE.test(key) || isWindowsReservedSegment(key)) {
    throw new Error(
      `Invalid cluster secret key "${key}": must match /^[A-Z][A-Z0-9_]{1,63}$/.`
    );
  }
  if ((key.startsWith("NOMSOD_") && !CLUSTER_SHARED_NOMSOD_KEYS.has(key)) || RESERVED_NODE_KEYS.has(key)) {
    throw new Error(
      `Secret key "${key}" is node-specific and cannot be synced across the cluster. Keep NOMSOD_* and OS variables in local .env.`
    );
  }
  return key;
}

export function deriveSecretAesKey(clusterKey: string): Buffer {
  const trimmed = (clusterKey || "").trim();
  if (!trimmed) {
    throw new Error("Cluster key is required to encrypt or decrypt cluster secrets.");
  }
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(trimmed, "utf8"),
      Buffer.from("nomsod-cluster-secrets-v1", "utf8"),
      Buffer.from("aes-256-gcm", "utf8"),
      32
    )
  );
}

export function encryptClusterSecret(
  key: string,
  plaintext: string,
  clusterKey: string,
  meta: { updatedAtMs: number; originNode: string }
): ClusterSecretEnvelope {
  const validKey = validateClusterSecretKey(key);
  const aesKey = deriveSecretAesKey(clusterKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  cipher.setAAD(Buffer.from(`nomsod-secret:${validKey}`, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    key: validKey,
    alg: "aes-256-gcm",
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    ciphertext: encrypted.toString("base64url"),
    updatedAtMs: meta.updatedAtMs,
    originNode: meta.originNode
  };
}

export function decryptClusterSecret(
  envelope: ClusterSecretEnvelope,
  clusterKey: string
): string {
  if (!envelope || envelope.version !== 1 || envelope.alg !== "aes-256-gcm") {
    throw new Error("Unsupported cluster secret envelope format.");
  }
  const validKey = validateClusterSecretKey(envelope.key);
  const aesKey = deriveSecretAesKey(clusterKey);
  const iv = Buffer.from(envelope.iv, "base64url");
  const tag = Buffer.from(envelope.tag, "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid cluster secret AES-GCM IV or authentication tag length.");
  }
  const ciphertext = Buffer.from(envelope.ciphertext, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`nomsod-secret:${validKey}`, "utf8"));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

function isValidEnvelope(v: unknown, expectedKey: string): v is ClusterSecretEnvelope {
  if (!v || typeof v !== "object") return false;
  const r = v as Partial<ClusterSecretEnvelope>;
  return (
    r.version === 1 &&
    r.key === expectedKey &&
    r.alg === "aes-256-gcm" &&
    typeof r.iv === "string" &&
    r.iv.length > 0 &&
    typeof r.tag === "string" &&
    r.tag.length > 0 &&
    typeof r.ciphertext === "string" &&
    typeof r.updatedAtMs === "number" &&
    typeof r.originNode === "string"
  );
}

function isRemoteNewer(
  local: ClusterSecretsManifestEntry | undefined,
  remote: ClusterSecretsManifestEntry
): boolean {
  if (!local) return true;
  if (remote.updatedAtMs !== local.updatedAtMs) return remote.updatedAtMs > local.updatedAtMs;
  if (Boolean(remote.deleted) !== Boolean(local.deleted)) return Boolean(remote.deleted);
  if (remote.originNode !== local.originNode) return remote.originNode > local.originNode;
  if (remote.sha256 !== local.sha256) return remote.sha256 > local.sha256;
  return false;
}

export class ClusterSecretsStore {
  private readonly storeDir: string;
  private readonly nodeName: string;
  private readonly clusterId?: string;
  private readonly clusterKey?: string;
  private readonly resolvePeers?: ClusterSecretsPeerProvider;
  private readonly syncIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn", message: string) => void;
  private readonly mutex = new AsyncMutex();
  private readonly onChange?: () => void | Promise<void>;

  private initialized = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<{ peersReached: number; applied: number }> | null = null;
  private manifest: ClusterSecretsManifest = {
    version: 1,
    updatedAtMs: 0,
    entries: nullProtoRecord<ClusterSecretsManifestEntry>()
  };
  private envelopes = new Map<string, ClusterSecretEnvelope>();
  private lastSyncAt: string | null = null;
  private lastSyncPeersReached = 0;
  private lastSyncApplied = 0;
  private lastSyncError: string | null = null;

  constructor(options: ClusterSecretsStoreOptions) {
    this.storeDir = path.resolve(
      options.storeDir || path.join(options.rootDir, "data", "cluster-secrets")
    );
    this.nodeName = options.nodeName;
    this.clusterId = options.clusterId?.trim() || undefined;
    this.clusterKey = options.clusterKey?.trim() || undefined;
    this.resolvePeers = options.resolvePeers;
    this.syncIntervalMs = Math.max(5_000, options.syncIntervalMs ?? 30_000);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.onChange = options.onChange;
  }

  private async emitChange(): Promise<void> {
    if (!this.onChange) return;
    try {
      await this.onChange();
    } catch (err) {
      this.log("warn", `cluster-secrets onChange hook failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private manifestPath(): string {
    return path.join(this.storeDir, MANIFEST_FILENAME);
  }

  private recordPath(key: string): string {
    return path.join(this.storeDir, `${key}.enc.json`);
  }

  private pruneExpiredTombstonesLocked(nowMs = this.now()): boolean {
    let pruned = false;
    for (const [k, entry] of Object.entries(this.manifest.entries)) {
      if (entry.deleted && nowMs - entry.updatedAtMs > TOMBSTONE_RETENTION_MS) {
        delete this.manifest.entries[k];
        pruned = true;
      }
    }
    return pruned;
  }

  private async saveManifestLocked(): Promise<void> {
    this.pruneExpiredTombstonesLocked();
    await assertNoSymlinkInside(this.manifestPath(), this.storeDir);
    await atomicWriteUtf8(this.manifestPath(), JSON.stringify(this.manifest, null, 2) + "\n");
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      await fs.mkdir(this.storeDir, { recursive: true });
      await assertNoSymlinkInside(this.storeDir, this.storeDir);

      try {
        const raw = await readBoundedUtf8File(this.manifestPath(), this.storeDir, MAX_MANIFEST_BYTES);
        const parsed = JSON.parse(raw) as ClusterSecretsManifest;
        if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
          const entries = nullProtoRecord<ClusterSecretsManifestEntry>();
          for (const [k, v] of Object.entries(parsed.entries)) {
            if (!isAllowedClusterSecretKey(k)) continue;
            if (v && typeof v === "object") entries[k] = { ...v, key: k };
          }
          this.manifest = {
            version: 1,
            updatedAtMs: typeof parsed.updatedAtMs === "number" ? parsed.updatedAtMs : 0,
            entries
          };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" && !(await isConfirmedMissing(this.manifestPath()))) {
          this.log("warn", `Cluster secrets manifest unreadable; rebuilding: ${String(err)}`);
        }
      }

      const dirEntries = await fs.readdir(this.storeDir, { withFileTypes: true }).catch(() => []);
      let manifestChanged = false;
      for (const de of dirEntries) {
        if (!de.isFile() || !de.name.endsWith(".enc.json") || de.name === MANIFEST_FILENAME) continue;
        const key = de.name.slice(0, -".enc.json".length);
        if (!isAllowedClusterSecretKey(key)) continue;
        try {
          const raw = await readBoundedUtf8File(this.recordPath(key), this.storeDir, MAX_FILE_BYTES);
          const parsed = JSON.parse(raw);
          if (!isValidEnvelope(parsed, key)) continue;
          const sha = sha256Utf8(raw);
          const existing = this.manifest.entries[key];
          if (existing?.deleted && existing.updatedAtMs >= parsed.updatedAtMs) {
            await safeUnlink(this.recordPath(key)).catch(() => undefined);
            continue;
          }
          this.envelopes.set(key, parsed);
          if (!existing || existing.deleted) {
            this.manifest.entries[key] = {
              key,
              sha256: sha,
              bytes: Buffer.byteLength(raw, "utf8"),
              updatedAtMs: parsed.updatedAtMs,
              originNode: parsed.originNode
            };
            this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, parsed.updatedAtMs);
            manifestChanged = true;
          } else if (existing.sha256 !== sha) {
            const nextUpdatedAtMs =
              existing.updatedAtMs <= parsed.updatedAtMs
                ? Math.max(parsed.updatedAtMs, existing.updatedAtMs + 1)
                : parsed.updatedAtMs;
            this.manifest.entries[key] = {
              key,
              sha256: sha,
              bytes: Buffer.byteLength(raw, "utf8"),
              updatedAtMs: nextUpdatedAtMs,
              originNode: parsed.originNode
            };
            this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, nextUpdatedAtMs);
            manifestChanged = true;
          }
        } catch (err) {
          this.log("warn", `Skipping corrupt cluster secret ${de.name}: ${String(err)}`);
        }
      }

      const nowMs = this.now();
      for (const [k, entry] of Object.entries(this.manifest.entries)) {
        if (!entry.deleted && !this.envelopes.has(k)) {
          delete this.manifest.entries[k];
          manifestChanged = true;
        } else if (entry.deleted && nowMs - entry.updatedAtMs > TOMBSTONE_RETENTION_MS) {
          delete this.manifest.entries[k];
          manifestChanged = true;
        }
      }

      if (manifestChanged) {
        await this.saveManifestLocked();
      }
      this.initialized = true;
    });
  }

  start(): void {
    if (this.stopped || this.timer) return;
    if (!this.resolvePeers || !this.clusterId || !this.clusterKey) return;
    void this.syncWithPeers().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.syncWithPeers().catch(() => undefined);
    }, this.syncIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => undefined);
    }
  }

  status(): ClusterSecretsSyncStatus {
    const keys = [...this.envelopes.keys()].sort();
    return {
      nodeName: this.nodeName,
      storeDir: this.storeDir,
      encryptionReady: Boolean(this.clusterKey),
      totalSecrets: keys.length,
      keys,
      lastSyncAt: this.lastSyncAt,
      lastSyncPeersReached: this.lastSyncPeersReached,
      lastSyncApplied: this.lastSyncApplied,
      lastSyncError: this.lastSyncError
    };
  }

  async list(): Promise<ClusterSecretSummary[]> {
    if (!this.initialized) await this.initialize();
    return [...this.envelopes.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(env => ({
        key: env.key,
        updatedAtMs: env.updatedAtMs,
        originNode: env.originNode
      }));
  }

  async has(key: string): Promise<boolean> {
    if (!this.initialized) await this.initialize();
    return this.envelopes.has(key);
  }

  async set(
    rawKey: string,
    value: string
  ): Promise<{ ok: true; key: string; updatedAtMs: number; syncedPeers: number }> {
    if (!this.initialized) await this.initialize();
    if (!this.clusterKey) {
      throw new Error("NOMSOD_CLUSTER_KEY is required before storing cluster secrets.");
    }
    const key = validateClusterSecretKey(rawKey);
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`Secret value for "${key}" cannot be empty.`);
    }
    if (Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
      throw new Error(`Secret value for "${key}" exceeds ${MAX_SECRET_VALUE_BYTES} bytes.`);
    }

    const updatedAtMs = await this.mutex.runExclusive(async () => {
      if (!this.envelopes.has(key) && this.envelopes.size >= MAX_SECRETS) {
        throw new Error(`Cluster secrets limit reached (max ${MAX_SECRETS}).`);
      }
      const existing = Object.hasOwn(this.manifest.entries, key) ? this.manifest.entries[key] : undefined;
      const nextUpdatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
      const envelope = encryptClusterSecret(key, value, this.clusterKey!, {
        updatedAtMs: nextUpdatedAtMs,
        originNode: this.nodeName
      });
      const content = JSON.stringify(envelope, null, 2) + "\n";
      await assertNoSymlinkInside(this.recordPath(key), this.storeDir);
      await atomicWriteUtf8(this.recordPath(key), content);
      this.envelopes.set(key, envelope);
      this.manifest.entries[key] = {
        key,
        sha256: sha256Utf8(content),
        bytes: Buffer.byteLength(content, "utf8"),
        updatedAtMs: nextUpdatedAtMs,
        originNode: this.nodeName
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, nextUpdatedAtMs);
      await this.saveManifestLocked();
      return nextUpdatedAtMs;
    });

    await this.emitChange();
    const syncedPeers = await this.notifyPeers();
    return { ok: true, key, updatedAtMs, syncedPeers };
  }

  async delete(
    rawKey: string
  ): Promise<{ ok: true; deleted: boolean; key: string; syncedPeers: number }> {
    if (!this.initialized) await this.initialize();
    const key = validateClusterSecretKey(rawKey);
    const deleted = await this.mutex.runExclusive(async () => {
      const existed = this.envelopes.delete(key);
      await assertNoSymlinkInside(this.recordPath(key), this.storeDir);
      await safeUnlink(this.recordPath(key));
      const existing = Object.hasOwn(this.manifest.entries, key) ? this.manifest.entries[key] : undefined;
      if (!existed && (!existing || existing.deleted)) return false;
      const updatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
      this.manifest.entries[key] = {
        key,
        sha256: "",
        bytes: 0,
        updatedAtMs,
        originNode: this.nodeName,
        deleted: true
      };
      this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
      await this.saveManifestLocked();
      return true;
    });
    if (deleted) {
      await this.emitChange();
    }
    const syncedPeers = deleted ? await this.notifyPeers() : 0;
    return { ok: true, deleted, key, syncedPeers };
  }

  /**
   * Imports shared secret keys directly from the local .env file on disk into
   * the encrypted cluster store without ever exposing secret values to callers.
   */
  async importFromDotEnv(
    onlyKeys?: string[],
    dotEnvPath?: string
  ): Promise<{ ok: true; importedKeys: string[]; skippedKeys: string[]; syncedPeers: number }> {
    if (!this.initialized) await this.initialize();
    if (!this.clusterKey) {
      throw new Error("NOMSOD_CLUSTER_KEY is required before importing cluster secrets.");
    }
    const dotEnv = await readDotEnvFile(dotEnvPath);
    const filter = Array.isArray(onlyKeys) && onlyKeys.length > 0 ? new Set(onlyKeys.map(k => k.trim())) : null;
    const importedKeys: string[] = [];
    const skippedKeys: string[] = [];

    const candidates = Object.entries(dotEnv?.values || {}).filter(([k]) => !filter || filter.has(k));
    await this.mutex.runExclusive(async () => {
      for (const [rawKey, rawVal] of candidates) {
        if (!rawVal || Buffer.byteLength(rawVal, "utf8") > MAX_SECRET_VALUE_BYTES) {
          skippedKeys.push(rawKey);
          continue;
        }
        let validKey: string;
        try {
          validKey = validateClusterSecretKey(rawKey);
        } catch {
          skippedKeys.push(rawKey);
          continue;
        }
        if (!this.envelopes.has(validKey) && this.envelopes.size >= MAX_SECRETS) {
          skippedKeys.push(validKey);
          continue;
        }
        const existing = Object.hasOwn(this.manifest.entries, validKey) ? this.manifest.entries[validKey] : undefined;
        const updatedAtMs = Math.max(this.now(), (existing?.updatedAtMs ?? 0) + 1);
        const envelope = encryptClusterSecret(validKey, rawVal, this.clusterKey!, {
          updatedAtMs,
          originNode: this.nodeName
        });
        const content = JSON.stringify(envelope, null, 2) + "\n";
        await assertNoSymlinkInside(this.recordPath(validKey), this.storeDir);
        await atomicWriteUtf8(this.recordPath(validKey), content);
        this.envelopes.set(validKey, envelope);
        this.manifest.entries[validKey] = {
          key: validKey,
          sha256: sha256Utf8(content),
          bytes: Buffer.byteLength(content, "utf8"),
          updatedAtMs,
          originNode: this.nodeName
        };
        this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, updatedAtMs);
        importedKeys.push(validKey);
      }
      if (importedKeys.length > 0) {
        await this.saveManifestLocked();
      }
    });

    if (importedKeys.length > 0) {
      await this.emitChange();
    }
    const syncedPeers = importedKeys.length > 0 ? await this.notifyPeers() : 0;
    return { ok: true, importedKeys: importedKeys.sort(), skippedKeys: skippedKeys.sort(), syncedPeers };
  }

  /**
   * Internal-only helper for resolving ${ENV_VAR} placeholders during Upstream MCP calls.
   * Never expose the returned map directly over HTTP or MCP tool responses.
   */
  async getDecryptedMap(): Promise<Record<string, string>> {
    if (!this.initialized) await this.initialize();
    const out: Record<string, string> = {};
    if (!this.clusterKey) return out;
    for (const [key, envelope] of this.envelopes.entries()) {
      try {
        out[key] = decryptClusterSecret(envelope, this.clusterKey);
      } catch (err) {
        this.log("warn", `Failed to decrypt cluster secret "${key}": ${String(err)}`);
      }
    }
    return out;
  }

  async notifyPeers(): Promise<number> {
    if (this.stopped || !this.resolvePeers || !this.clusterId || !this.clusterKey) return 0;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return 0;
    }
    const results = await Promise.all(
      peers.map(async base => {
        try {
          const clean = base.replace(/\/$/, "");
          const target = "/internal/cluster-secrets/notify";
          const { headers, reqNonce } = createPeerRequestAuth(this.clusterId!, this.clusterKey!, "POST", clean, target);
          const res = await httpRequestBuffer(clean + target, "POST", 16 * 1024, 2_500, headers);
          if (!res || res.status < 200 || res.status >= 300) return false;
          const sig = String(res.headers["x-nomsod-peer-sig"] || "");
          return verifyPeerResponseSig(this.clusterId!, this.clusterKey!, reqNonce, res.status, res.body, sig);
        } catch {
          return false;
        }
      })
    );
    return results.filter(Boolean).length;
  }

  private syncPending = false;

  async syncWithPeers(): Promise<{ peersReached: number; applied: number }> {
    if (this.syncInFlight) {
      this.syncPending = true;
      return this.syncInFlight;
    }
    const run = (async () => {
      let last = { peersReached: 0, applied: 0 };
      do {
        this.syncPending = false;
        last = await this.syncWithPeersInternal();
      } while (this.syncPending && !this.stopped);
      return last;
    })().finally(() => {
      if (this.syncInFlight === run) this.syncInFlight = null;
    });
    this.syncInFlight = run;
    return run;
  }

  private async syncWithPeersInternal(): Promise<{ peersReached: number; applied: number }> {
    if (this.stopped) return { peersReached: 0, applied: 0 };
    if (!this.initialized) await this.initialize();
    if (!this.resolvePeers || !this.clusterId || !this.clusterKey) {
      return { peersReached: 0, applied: 0 };
    }
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch (err) {
      this.lastSyncError = err instanceof Error ? err.message : String(err);
      return { peersReached: 0, applied: 0 };
    }

    let peersReached = 0;
    let applied = 0;
    let lastErr: string | null = null;
    const nowMs = this.now();

    await this.mutex.runExclusive(async () => {
      if (this.pruneExpiredTombstonesLocked(nowMs)) {
        await this.saveManifestLocked();
      }
    });

    for (const base of peers) {
      if (this.stopped) break;
      const clean = base.replace(/\/$/, "");
      try {
        const target = "/internal/cluster-secrets/manifest";
        const auth = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", clean, target);
        const res = await httpRequestBuffer(clean + target, "GET", MAX_MANIFEST_BYTES, 3_000, auth.headers);
        if (!res || res.status !== 200) continue;
        const sig = String(res.headers["x-nomsod-peer-sig"] || "");
        if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, auth.reqNonce, res.status, res.body, sig)) continue;
        const remote = JSON.parse(decodeStrictUtf8Buffer(res.body)) as ClusterSecretsManifest;
        if (!remote || remote.version !== 1 || !remote.entries || typeof remote.entries !== "object") continue;
        peersReached += 1;

        const remoteEntries = Object.entries(remote.entries).slice(0, MAX_MANIFEST_ENTRIES);
        for (const [key, remoteEntry] of remoteEntries) {
          if (this.stopped) break;
          if (!isAllowedClusterSecretKey(key) || !remoteEntry || typeof remoteEntry !== "object") continue;
          if (!isValidRemoteTimestamp(remoteEntry.updatedAtMs, nowMs)) continue;
          const safeOriginNode = typeof remoteEntry.originNode === "string" ? remoteEntry.originNode.slice(0, 128) : "";
          const local = this.manifest.entries[key];
          if (!isRemoteNewer(local, remoteEntry)) continue;

          if (remoteEntry.deleted) {
            const hasActiveLocal = Boolean(local && !local.deleted);
            if (!hasActiveLocal && nowMs - remoteEntry.updatedAtMs > TOMBSTONE_RETENTION_MS) {
              continue;
            }
            const didApply = await this.mutex.runExclusive(async () => {
              const cur = Object.hasOwn(this.manifest.entries, key)
                ? this.manifest.entries[key]
                : undefined;
              if (!isRemoteNewer(cur, remoteEntry)) return false;
              const curActive = Boolean(cur && !cur.deleted);
              if (!curActive && nowMs - remoteEntry.updatedAtMs > TOMBSTONE_RETENTION_MS) {
                return false;
              }
              await assertNoSymlinkInside(this.recordPath(key), this.storeDir);
              await safeUnlink(this.recordPath(key));
              this.envelopes.delete(key);
              this.manifest.entries[key] = {
                key,
                sha256: "",
                bytes: 0,
                updatedAtMs: remoteEntry.updatedAtMs,
                originNode: safeOriginNode,
                deleted: true
              };
              this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, remoteEntry.updatedAtMs);
              await this.saveManifestLocked();
              return true;
            });
            if (didApply) applied += 1;
            continue;
          }

          if (!SHA256_HEX_RE.test(remoteEntry.sha256)) continue;

          if (local && !local.deleted && local.sha256 === remoteEntry.sha256 && this.envelopes.has(key)) {
            const didBump = await this.mutex.runExclusive(async () => {
              const cur = this.manifest.entries[key];
              if (!cur || cur.deleted || cur.sha256 !== remoteEntry.sha256) return false;
              if (!isRemoteNewer(cur, remoteEntry)) return false;
              this.manifest.entries[key] = {
                key,
                sha256: cur.sha256,
                bytes: cur.bytes,
                updatedAtMs: remoteEntry.updatedAtMs,
                originNode: safeOriginNode
              };
              this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, remoteEntry.updatedAtMs);
              await this.saveManifestLocked();
              return true;
            });
            if (didBump) applied += 1;
            continue;
          }

          try {
            const fTarget = `/internal/cluster-secrets/file?key=${encodeURIComponent(key)}`;
            const fAuth = createPeerRequestAuth(this.clusterId, this.clusterKey, "GET", clean, fTarget);
            const fRes = await httpRequestBuffer(clean + fTarget, "GET", MAX_FILE_BYTES, 3_000, fAuth.headers);
            if (!fRes || fRes.status !== 200) continue;
            const fSig = String(fRes.headers["x-nomsod-peer-sig"] || "");
            if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, fAuth.reqNonce, fRes.status, fRes.body, fSig)) continue;
            const content = decodeStrictUtf8Buffer(fRes.body);
            if (sha256Utf8(content) !== remoteEntry.sha256) continue;
            const parsed = JSON.parse(content);
            if (!isValidEnvelope(parsed, key)) continue;

            // Verify ciphertext authenticates with our clusterKey before accepting
            try {
              decryptClusterSecret(parsed, this.clusterKey);
            } catch {
              continue;
            }

            const didApply = await this.mutex.runExclusive(async () => {
              if (!isRemoteNewer(this.manifest.entries[key], remoteEntry)) return false;
              const localExisting = this.manifest.entries[key];
              const isNewActive = !localExisting || Boolean(localExisting.deleted);
              if (isNewActive && this.envelopes.size >= MAX_SECRETS) {
                return false;
              }
              await assertNoSymlinkInside(this.recordPath(key), this.storeDir);
              await atomicWriteUtf8(this.recordPath(key), content);
              this.envelopes.set(key, parsed);
              this.manifest.entries[key] = {
                key,
                sha256: remoteEntry.sha256,
                bytes: Buffer.byteLength(content, "utf8"),
                updatedAtMs: remoteEntry.updatedAtMs,
                originNode: safeOriginNode
              };
              this.manifest.updatedAtMs = Math.max(this.manifest.updatedAtMs, remoteEntry.updatedAtMs);
              await this.saveManifestLocked();
              return true;
            });
            if (didApply) applied += 1;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    this.lastSyncAt = new Date(this.now()).toISOString();
    this.lastSyncPeersReached = peersReached;
    this.lastSyncApplied = applied;
    this.lastSyncError = lastErr;
    if (applied > 0) {
      await this.emitChange();
    }
    return { peersReached, applied };
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/internal/cluster-secrets/")) return false;
    const auth = verifyPeerAuthRequest(req, url.pathname + url.search, this.clusterId, this.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "unauthorized_peer" }));
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/cluster-secrets/manifest") {
      if (!this.initialized) await this.initialize();
      const body = JSON.stringify(this.manifest);
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/internal/cluster-secrets/file") {
      if (!this.initialized) await this.initialize();
      const key = (url.searchParams.get("key") || "").trim();
      if (!isAllowedClusterSecretKey(key)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "invalid_key" }));
        return true;
      }
      try {
        const content = await readBoundedUtf8File(this.recordPath(key), this.storeDir, MAX_FILE_BYTES);
        const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, content);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-nomsod-peer-sig": sig
        });
        res.end(content);
      } catch {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "not_found" }));
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/internal/cluster-secrets/notify") {
      let synced = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        const syncPromise = this.syncWithPeers().then(() => true).catch(() => false);
        const timeoutPromise = new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), 1_500);
          timer.unref?.();
        });
        synced = await Promise.race([syncPromise, timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      const body = JSON.stringify({ ok: true, synced });
      const sig = signPeerResponse(this.clusterId!, this.clusterKey!, auth.reqNonce, 200, body);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    }

    return false;
  }
}

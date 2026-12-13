import { promises as fs } from "node:fs";
import path from "node:path";
import type { MiniActorId, MiniAuthChannel } from "../shared/mini-types.js";
import { assertNoSymlinkEscape, resolveContainedTenantPath } from "./storage-quota.js";
import { AsyncFifoMutex, getErrCode, sha256Hex } from "./tenant-registry-store.js";

export const AUDIT_GENESIS_HASH = "0".repeat(64);
const MAX_LINE_VALUE_DEPTH = 6;
const MAX_STRING_LENGTH = 2_048;

const SECRET_TOKEN_RE = /\b(?:nme|nmd|nma|nmr|nmc|nms|nmx|nmdc|nmcs)_[A-Za-z0-9_-]{8,}\b/g;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const HOST_COOKIE_RE = /(__Host-nomsod_(?:mini|admin)_[a-z0-9_]+=)[^;\s,]+/gi;
const SENSITIVE_KEY_RE =
  /auth|token|secret|password|passwd|cookie|signature|^sig$|private[-_]?key|api[-_]?key|client[-_]?secret/i;

export interface MiniAuditEntryInput {
  event: string;
  outcome: "ok" | "denied" | "error";
  tsMs?: number;
  authChannel?: MiniAuthChannel;
  keyId?: string;
  actorId?: MiniActorId;
  claimedActorEmail?: string;
  targetUserId?: string;
  targetOwnerId?: string;
  clusterId?: string;
  innerDeviceId?: string;
  reason?: string;
  detail?: Record<string, unknown>;
}

export interface MiniAuditRecord {
  seq: number;
  tsMs: number;
  event: string;
  outcome: "ok" | "denied" | "error";
  authChannel?: MiniAuthChannel;
  keyId?: string;
  actorId?: MiniActorId;
  claimedActorEmail?: string;
  targetUserId?: string;
  targetOwnerId?: string;
  clusterId?: string;
  innerDeviceId?: string;
  reason?: string;
  detail?: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export function redactMiniSecrets(input: string, extraSecrets?: Iterable<string>): string {
  let out = input
    .replace(SECRET_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(JWT_TOKEN_RE, "[REDACTED_JWT]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(HOST_COOKIE_RE, "$1[REDACTED]");

  if (extraSecrets) {
    const sorted = Array.from(new Set(extraSecrets))
      .filter(s => typeof s === "string" && s.length >= 6)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function redactMiniValue(
  value: unknown,
  extraSecrets?: Iterable<string>,
  depth = 0
): unknown {
  if (depth >= MAX_LINE_VALUE_DEPTH) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const clipped = value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}...` : value;
    return redactMiniSecrets(clipped, extraSecrets);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 64).map(item => redactMiniValue(item, extraSecrets, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactMiniValue(val, extraSecrets, depth + 1);
      }
    }
    return out;
  }
  return redactMiniSecrets(String(value), extraSecrets);
}

function computeEntryHash(unsigned: Omit<MiniAuditRecord, "entryHash">): string {
  return sha256Hex(JSON.stringify(unsigned));
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Append-only, hash-chained JSONL audit log with FIFO serialization and automatic
 * secret redaction (`nme_*`, `nmd_*`, bearer headers, `__Host-` cookies, sensitive keys).
 */
export class HashChainedAuditLog {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly mutex = new AsyncFifoMutex();
  private hydrated = false;
  private lastSeq = 0;
  private lastHash = AUDIT_GENESIS_HASH;

  constructor(filePath: string, now: () => number = () => Date.now()) {
    this.filePath = path.resolve(filePath);
    this.now = now;
  }

  get path(): string {
    return this.filePath;
  }

  async append(
    input: MiniAuditEntryInput,
    extraSecrets?: Iterable<string>
  ): Promise<MiniAuditRecord> {
    return this.mutex.run(async () => {
      await this.ensureHydrated();
      const unsigned: Omit<MiniAuditRecord, "entryHash"> = {
        seq: this.lastSeq + 1,
        tsMs: Math.trunc(input.tsMs ?? this.now()),
        event: redactMiniSecrets(input.event, extraSecrets),
        outcome: input.outcome,
        ...(input.authChannel ? { authChannel: input.authChannel } : {}),
        ...(input.keyId ? { keyId: redactMiniSecrets(input.keyId, extraSecrets) } : {}),
        ...(input.actorId ? { actorId: input.actorId } : {}),
        ...(input.claimedActorEmail
          ? { claimedActorEmail: redactMiniSecrets(input.claimedActorEmail, extraSecrets) }
          : {}),
        ...(input.targetUserId ? { targetUserId: input.targetUserId } : {}),
        ...(input.targetOwnerId ? { targetOwnerId: input.targetOwnerId } : {}),
        ...(input.clusterId ? { clusterId: input.clusterId } : {}),
        ...(input.innerDeviceId ? { innerDeviceId: input.innerDeviceId } : {}),
        ...(input.reason ? { reason: redactMiniSecrets(input.reason, extraSecrets) } : {}),
        ...(input.detail
          ? { detail: redactMiniValue(input.detail, extraSecrets) as Record<string, unknown> }
          : {}),
        prevHash: this.lastHash
      };
      const record: MiniAuditRecord = {
        ...unsigned,
        entryHash: computeEntryHash(unsigned)
      };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      await fs.appendFile(this.filePath, `${JSON.stringify(record)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      this.lastSeq = record.seq;
      this.lastHash = record.entryHash;
      return record;
    });
  }

  async readRecent(limit = 50): Promise<MiniAuditRecord[]> {
    const cap = Math.max(1, Math.min(500, Math.trunc(limit)));
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if (getErrCode(err) === "ENOENT") return [];
      throw err;
    }
    const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
    const slice = lines.slice(-cap);
    const out: MiniAuditRecord[] = [];
    for (const line of slice) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecordObject(parsed) && typeof parsed.entryHash === "string") {
          out.push(parsed as unknown as MiniAuditRecord);
        }
      } catch {
        // Ignore unparseable line during bounded display read; verifyFile flags corruption strictly.
      }
    }
    return out;
  }

  static async verifyFile(filePath: string): Promise<{
    ok: boolean;
    count: number;
    headHash: string;
    errorLine?: number;
    reason?: string;
  }> {
    let raw: string;
    try {
      raw = await fs.readFile(path.resolve(filePath), "utf8");
    } catch (err) {
      if (getErrCode(err) === "ENOENT") {
        return { ok: true, count: 0, headHash: AUDIT_GENESIS_HASH };
      }
      throw err;
    }
    const lines = raw.split(/\r?\n/).filter(line => line.length > 0);
    let expectedSeq = 1;
    let expectedPrev = AUDIT_GENESIS_HASH;
    for (let i = 0; i < lines.length; i += 1) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[i]!);
      } catch {
        return { ok: false, count: i, headHash: expectedPrev, errorLine: i + 1, reason: "invalid_json" };
      }
      if (!isRecordObject(parsed)) {
        return { ok: false, count: i, headHash: expectedPrev, errorLine: i + 1, reason: "not_object" };
      }
      const { entryHash, ...rest } = parsed;
      if (typeof entryHash !== "string" || rest.seq !== expectedSeq || rest.prevHash !== expectedPrev) {
        return { ok: false, count: i, headHash: expectedPrev, errorLine: i + 1, reason: "chain_broken" };
      }
      const recomputed = computeEntryHash(rest as Omit<MiniAuditRecord, "entryHash">);
      if (recomputed !== entryHash) {
        return { ok: false, count: i, headHash: expectedPrev, errorLine: i + 1, reason: "hash_mismatch" };
      }
      expectedSeq += 1;
      expectedPrev = entryHash;
    }
    return { ok: true, count: lines.length, headHash: expectedPrev };
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if (getErrCode(err) === "ENOENT") return;
      throw err;
    }
    const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
    const tail = lines.at(-1);
    if (!tail) return;
    const parsed: unknown = JSON.parse(tail);
    if (
      !isRecordObject(parsed) ||
      typeof parsed.seq !== "number" ||
      typeof parsed.entryHash !== "string"
    ) {
      throw new Error(`Corrupt tail entry in audit log ${this.filePath}`);
    }
    this.lastSeq = parsed.seq;
    this.lastHash = parsed.entryHash;
  }
}

export class MiniAuditHub {
  readonly adminActions: HashChainedAuditLog;
  readonly adminRpc: HashChainedAuditLog;
  readonly authEvents: HashChainedAuditLog;
  private readonly tenantsRoot: string;
  private readonly now: () => number;
  private readonly tenantLogs = new Map<string, HashChainedAuditLog>();

  constructor(dataDir: string, now: () => number = () => Date.now()) {
    const root = path.resolve(dataDir);
    this.tenantsRoot = path.join(root, "tenants");
    this.now = now;
    this.adminActions = new HashChainedAuditLog(path.join(root, "audit", "admin-actions.jsonl"), now);
    this.adminRpc = new HashChainedAuditLog(path.join(root, "audit", "admin-rpc.jsonl"), now);
    this.authEvents = new HashChainedAuditLog(path.join(root, "audit", "auth-events.jsonl"), now);
  }

  async appendTenantOwnerVisibleEvent(
    clusterId: string,
    input: MiniAuditEntryInput,
    extraSecrets?: Iterable<string>
  ): Promise<MiniAuditRecord> {
    const targetPath = resolveContainedTenantPath(
      this.tenantsRoot,
      clusterId,
      path.join("audit", "owner-visible.jsonl")
    );
    await assertNoSymlinkEscape(this.tenantsRoot, targetPath);
    let log = this.tenantLogs.get(clusterId);
    if (!log) {
      if (this.tenantLogs.size >= 64) {
        const oldest = this.tenantLogs.keys().next().value;
        if (oldest) this.tenantLogs.delete(oldest);
      }
      log = new HashChainedAuditLog(targetPath, this.now);
      this.tenantLogs.set(clusterId, log);
    }
    return log.append({ ...input, clusterId }, extraSecrets);
  }

  async readTenantOwnerVisibleEvents(clusterId: string, limit = 50): Promise<MiniAuditRecord[]> {
    const targetPath = resolveContainedTenantPath(
      this.tenantsRoot,
      clusterId,
      path.join("audit", "owner-visible.jsonl")
    );
    await assertNoSymlinkEscape(this.tenantsRoot, targetPath);
    const existing = this.tenantLogs.get(clusterId);
    const log = existing ?? new HashChainedAuditLog(targetPath, this.now);
    return log.readRecent(limit);
  }
}

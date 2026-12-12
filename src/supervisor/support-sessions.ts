import { randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  SupportRedeemResult,
  SupportSessionCreateParams,
  SupportSessionPublicView,
  SupportSessionRecord,
  SupportSessionStatus,
  SupportVerifyResult
} from "../shared/support-types.js";
import {
  AsyncMutex,
  SHA256_HEX_RE,
  atomicWriteUtf8,
  safeEqualHex,
  sha256Utf8
} from "./cluster-sync-utils.js";

const REDEEM_TTL_MS = 15 * 60_000;
const REVOKED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_LABEL_CHARS = 120;
const MAX_RECORDS = 5_000;

export interface SupportSessionStoreOptions {
  rootDir: string;
  nodeName?: string;
  filePath?: string;
  now?: () => number;
}

export interface MergeSupportRecordsResult {
  changed: boolean;
  applied: number;
  newlyRevokedDeviceIds: string[];
}

export function sanitizeSupportLabelInput(raw?: string): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, MAX_LABEL_CHARS);
}

function sanitizeLabel(raw?: string): string {
  return sanitizeSupportLabelInput(raw) || "Support Guest";
}

function isValidStatus(value: unknown): value is SupportSessionStatus {
  return value === "pending" || value === "active" || value === "revoked";
}

function isValidHashOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && SHA256_HEX_RE.test(value));
}

function normalizeRecord(raw: unknown): SupportSessionRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== "string" || !/^sup_[A-Za-z0-9_-]{8,128}$/.test(r.sessionId)) return undefined;
  if (typeof r.deviceId !== "string" || !/^support_[a-f0-9]{8,32}$/.test(r.deviceId)) return undefined;
  if (!isValidStatus(r.status)) return undefined;
  if (typeof r.persistent !== "boolean") return undefined;
  if (!isValidHashOrNull(r.redeemTokenHash)) return undefined;
  if (!isValidHashOrNull(r.supportTokenHash)) return undefined;
  if (typeof r.redeemExpiresAtMs !== "number" || !Number.isFinite(r.redeemExpiresAtMs)) return undefined;
  if (r.expiresAtMs !== null && (typeof r.expiresAtMs !== "number" || !Number.isFinite(r.expiresAtMs))) {
    return undefined;
  }
  if (typeof r.createdAtMs !== "number" || !Number.isFinite(r.createdAtMs)) return undefined;
  if (typeof r.updatedAtMs !== "number" || !Number.isFinite(r.updatedAtMs)) return undefined;
  if (r.revokedAtMs !== undefined && (typeof r.revokedAtMs !== "number" || !Number.isFinite(r.revokedAtMs))) {
    return undefined;
  }
  if (typeof r.originNode !== "string" || !r.originNode.trim() || r.originNode.length > 160) return undefined;

  return {
    sessionId: r.sessionId,
    deviceId: r.deviceId,
    label: sanitizeLabel(typeof r.label === "string" ? r.label : undefined),
    persistent: r.persistent,
    redeemTokenHash: r.status === "pending" ? r.redeemTokenHash : null,
    redeemExpiresAtMs: r.redeemExpiresAtMs,
    supportTokenHash: r.supportTokenHash,
    expiresAtMs: r.expiresAtMs,
    status: r.status,
    createdAtMs: r.createdAtMs,
    updatedAtMs: r.updatedAtMs,
    ...(r.revokedAtMs !== undefined ? { revokedAtMs: r.revokedAtMs } : {}),
    originNode: r.originNode.trim()
  };
}

export function toPublicSupportSessionView(
  record: SupportSessionRecord,
  live?: { online?: boolean; hostNode?: string; sessionType?: "interactive" | "service_session0" }
): SupportSessionPublicView {
  return {
    sessionId: record.sessionId,
    deviceId: record.deviceId,
    label: record.label,
    persistent: record.persistent,
    supportMode: record.persistent ? "persistent" : "ephemeral",
    status: record.status,
    createdAt: new Date(record.createdAtMs).toISOString(),
    updatedAt: new Date(record.updatedAtMs).toISOString(),
    redeemExpiresAt: new Date(record.redeemExpiresAtMs).toISOString(),
    expiresAt: record.expiresAtMs !== null ? new Date(record.expiresAtMs).toISOString() : null,
    ...(record.revokedAtMs !== undefined ? { revokedAt: new Date(record.revokedAtMs).toISOString() } : {}),
    originNode: record.originNode,
    ...(live?.online !== undefined ? { online: live.online } : {}),
    ...(live?.hostNode ? { hostNode: live.hostNode } : {}),
    ...(live?.sessionType ? { sessionType: live.sessionType } : {})
  };
}

export class SupportSessionStore {
  private readonly filePath: string;
  private readonly nodeName: string;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();
  private readonly sessions = new Map<string, SupportSessionRecord>();
  private initialized = false;

  constructor(options: SupportSessionStoreOptions) {
    this.filePath =
      options.filePath || path.resolve(options.rootDir, "data", "support-sessions.json");
    this.nodeName = (options.nodeName || process.env.NOMSOD_NODE_NAME || os.hostname()).trim() || "unknown";
    this.now = options.now || (() => Date.now());
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.mutex.runExclusive(async () => {
      if (this.initialized) return;
      try {
        const raw = await fs.readFile(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as { records?: unknown }).records)
            ? (parsed as { records: unknown[] }).records
            : [];
        for (const item of list) {
          const rec = normalizeRecord(item);
          if (rec) {
            this.sessions.set(rec.sessionId, rec);
          }
        }
        const pruned = this.pruneExpiredLocked();
        if (pruned > 0) {
          await this.persistLocked();
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          // Fresh store
        } else if (err instanceof SyntaxError) {
          const quarantinePath = `${this.filePath}.corrupt-${this.now()}`;
          console.warn(
            `[support-sessions] Corrupt support-sessions.json (${err.message}); quarantining to ${path.basename(quarantinePath)}.`
          );
          try {
            await fs.rename(this.filePath, quarantinePath);
          } catch {}
        } else {
          throw err;
        }
      }
      this.initialized = true;
    });
  }

  private pruneExpiredLocked(): number {
    const cutoff = this.now() - REVOKED_RETENTION_MS;
    let removed = 0;
    for (const [id, rec] of this.sessions) {
      if (rec.status === "revoked") {
        const revokedAt = rec.revokedAtMs ?? rec.updatedAtMs;
        if (revokedAt < cutoff) {
          this.sessions.delete(id);
          removed += 1;
        }
      }
    }
    return removed;
  }

  private async persistLocked(): Promise<void> {
    const payload = {
      version: 1,
      updatedAtMs: this.now(),
      records: [...this.sessions.values()]
    };
    await atomicWriteUtf8(this.filePath, JSON.stringify(payload, null, 2) + "\n");
  }

  private generateDeviceIdLocked(): string {
    const used = new Set<string>();
    for (const rec of this.sessions.values()) {
      used.add(rec.deviceId);
    }
    for (let i = 0; i < 16; i += 1) {
      const candidate = "support_" + randomBytes(4).toString("hex");
      if (!used.has(candidate)) return candidate;
    }
    return "support_" + randomBytes(6).toString("hex");
  }

  async createSession(
    params?: SupportSessionCreateParams
  ): Promise<{ session: SupportSessionRecord; redeemToken: string }> {
    return this.mutex.runExclusive(async () => {
      this.pruneExpiredLocked();
      if (this.sessions.size >= MAX_RECORDS) {
        throw new Error(`Maximum support session records (${MAX_RECORDS}) reached.`);
      }

      const now = this.now();
      const persistent = params?.persistent !== undefined ? Boolean(params.persistent) : true;
      let expiresAtMs: number | null = null;
      if (params?.ttlMinutes !== undefined && params.ttlMinutes !== null) {
        if (typeof params.ttlMinutes !== "number" || !Number.isFinite(params.ttlMinutes) || params.ttlMinutes <= 0) {
          throw new Error("Invalid ttlMinutes: must be a positive number or null.");
        }
        expiresAtMs = now + Math.trunc(params.ttlMinutes * 60_000);
      }

      const redeemToken = "sup_rdm_" + randomBytes(24).toString("base64url");
      const record: SupportSessionRecord = {
        sessionId: "sup_" + randomUUID(),
        deviceId: this.generateDeviceIdLocked(),
        label: sanitizeLabel(params?.label),
        persistent,
        redeemTokenHash: sha256Utf8(redeemToken),
        redeemExpiresAtMs: now + REDEEM_TTL_MS,
        supportTokenHash: null,
        expiresAtMs,
        status: "pending",
        createdAtMs: now,
        updatedAtMs: now,
        originNode: this.nodeName
      };

      this.sessions.set(record.sessionId, record);
      await this.persistLocked();
      return { session: { ...record }, redeemToken };
    });
  }

  findByRedeemToken(rawToken: string): SupportSessionRecord | undefined {
    if (typeof rawToken !== "string" || !rawToken || rawToken.length > 512) return undefined;
    const hash = sha256Utf8(rawToken);
    for (const rec of this.sessions.values()) {
      if (rec.redeemTokenHash && safeEqualHex(rec.redeemTokenHash, hash)) {
        return { ...rec };
      }
    }
    return undefined;
  }

  findPendingByRedeemToken(rawToken: string): SupportSessionRecord | undefined {
    if (typeof rawToken !== "string" || !rawToken || rawToken.length > 512) return undefined;
    const hash = sha256Utf8(rawToken);
    const now = this.now();
    for (const rec of this.sessions.values()) {
      if (rec.status !== "pending" || !rec.redeemTokenHash) continue;
      if (!safeEqualHex(rec.redeemTokenHash, hash)) continue;
      if (rec.redeemExpiresAtMs <= now) return undefined;
      if (rec.expiresAtMs !== null && rec.expiresAtMs <= now) return undefined;
      return { ...rec };
    }
    return undefined;
  }

  async redeemSession(rawToken: string): Promise<SupportRedeemResult> {
    if (typeof rawToken !== "string" || !rawToken || rawToken.length > 512) {
      return { ok: false, reason: "invalid" };
    }
    const hash = sha256Utf8(rawToken);
    return this.mutex.runExclusive(async () => {
      const now = this.now();
      let matched: SupportSessionRecord | undefined;
      for (const rec of this.sessions.values()) {
        if (rec.redeemTokenHash && safeEqualHex(rec.redeemTokenHash, hash)) {
          matched = rec;
          break;
        }
      }

      if (!matched) {
        return { ok: false, reason: "invalid" };
      }
      if (matched.status === "revoked") {
        return { ok: false, reason: "revoked" };
      }
      if (matched.status !== "pending") {
        return { ok: false, reason: "already_redeemed" };
      }
      if (matched.redeemExpiresAtMs <= now || (matched.expiresAtMs !== null && matched.expiresAtMs <= now)) {
        return { ok: false, reason: "expired" };
      }

      const supportToken = "gst_" + randomBytes(32).toString("hex");
      matched.redeemTokenHash = null;
      matched.supportTokenHash = sha256Utf8(supportToken);
      matched.status = "active";
      matched.updatedAtMs = now;

      await this.persistLocked();
      return {
        ok: true,
        session: { ...matched },
        supportToken
      };
    });
  }

  verifySupportToken(rawToken: string): SupportVerifyResult {
    if (typeof rawToken !== "string" || !rawToken || rawToken.length > 512) {
      return { ok: false, reason: "invalid" };
    }
    const hash = sha256Utf8(rawToken);
    const now = this.now();
    for (const rec of this.sessions.values()) {
      if (!rec.supportTokenHash) continue;
      if (!safeEqualHex(rec.supportTokenHash, hash)) continue;
      if (rec.status === "revoked") {
        return { ok: false, reason: "revoked" };
      }
      if (rec.expiresAtMs !== null && rec.expiresAtMs <= now) {
        return { ok: false, reason: "expired" };
      }
      if (rec.status !== "active") {
        return { ok: false, reason: "invalid" };
      }
      return { ok: true, session: { ...rec } };
    }
    return { ok: false, reason: "invalid" };
  }

  async revokeSession(sessionIdOrDeviceId: string): Promise<SupportSessionRecord | null> {
    const id = (sessionIdOrDeviceId || "").trim();
    if (!id) return null;
    return this.mutex.runExclusive(async () => {
      let target: SupportSessionRecord | undefined = this.sessions.get(id);
      if (!target) {
        for (const rec of this.sessions.values()) {
          if (rec.deviceId === id) {
            target = rec;
            break;
          }
        }
      }
      if (!target) return null;

      const now = this.now();
      target.status = "revoked";
      target.redeemTokenHash = null;
      target.revokedAtMs = target.revokedAtMs ?? now;
      target.updatedAtMs = Math.max(target.updatedAtMs + 1, now);
      await this.persistLocked();
      return { ...target };
    });
  }

  async renameSession(sessionIdOrDeviceId: string, label: string): Promise<SupportSessionRecord | null> {
    const id = (sessionIdOrDeviceId || "").trim();
    const nextLabel = sanitizeSupportLabelInput(label);
    if (!id || !nextLabel) return null;
    return this.mutex.runExclusive(async () => {
      let target: SupportSessionRecord | undefined = this.sessions.get(id);
      if (!target) {
        for (const rec of this.sessions.values()) {
          if (rec.deviceId === id) {
            target = rec;
            break;
          }
        }
      }
      if (!target || target.status === "revoked") return null;

      const now = this.now();
      target.label = nextLabel;
      target.updatedAtMs = Math.max(target.updatedAtMs + 1, now);
      await this.persistLocked();
      return { ...target };
    });
  }

  getSession(sessionIdOrDeviceId: string): SupportSessionRecord | undefined {
    const id = (sessionIdOrDeviceId || "").trim();
    if (!id) return undefined;
    const direct = this.sessions.get(id);
    if (direct) return { ...direct };
    for (const rec of this.sessions.values()) {
      if (rec.deviceId === id) return { ...rec };
    }
    return undefined;
  }

  listSessions(): SupportSessionRecord[] {
    return [...this.sessions.values()]
      .map(r => ({ ...r }))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  exportRecords(): SupportSessionRecord[] {
    return [...this.sessions.values()].map(r => ({ ...r }));
  }

  async mergePeerRecords(rawRecords: unknown): Promise<MergeSupportRecordsResult> {
    if (!Array.isArray(rawRecords)) {
      return { changed: false, applied: 0, newlyRevokedDeviceIds: [] };
    }
    return this.mutex.runExclusive(async () => {
      const cutoff = this.now() - REVOKED_RETENTION_MS;
      let changed = false;
      let applied = 0;
      const newlyRevokedDeviceIds: string[] = [];

      for (const raw of rawRecords) {
        const remote = normalizeRecord(raw);
        if (!remote) continue;

        if (remote.status === "revoked" && (remote.revokedAtMs ?? remote.updatedAtMs) < cutoff) {
          continue;
        }

        const local = this.sessions.get(remote.sessionId);
        if (!local) {
          if (this.sessions.size >= MAX_RECORDS) continue;
          this.sessions.set(remote.sessionId, remote);
          changed = true;
          applied += 1;
          if (remote.status === "revoked") {
            newlyRevokedDeviceIds.push(remote.deviceId);
          }
          continue;
        }

        // Revoked always wins over pending/active
        if (local.status === "revoked" && remote.status !== "revoked") {
          continue;
        }
        if (remote.status === "revoked" && local.status !== "revoked") {
          const merged: SupportSessionRecord = {
            ...remote,
            redeemTokenHash: null,
            supportTokenHash: remote.supportTokenHash ?? local.supportTokenHash,
            revokedAtMs: remote.revokedAtMs ?? remote.updatedAtMs,
            updatedAtMs: Math.max(local.updatedAtMs, remote.updatedAtMs)
          };
          this.sessions.set(remote.sessionId, merged);
          changed = true;
          applied += 1;
          newlyRevokedDeviceIds.push(merged.deviceId);
          continue;
        }
        if (local.status === "revoked" && remote.status === "revoked") {
          const mergedHash = local.supportTokenHash ?? remote.supportTokenHash;
          const nextUpdated = Math.max(local.updatedAtMs, remote.updatedAtMs);
          const nextRevokedAt = Math.min(
            local.revokedAtMs ?? local.updatedAtMs,
            remote.revokedAtMs ?? remote.updatedAtMs
          );
          if (
            mergedHash !== local.supportTokenHash ||
            nextUpdated !== local.updatedAtMs ||
            nextRevokedAt !== local.revokedAtMs
          ) {
            this.sessions.set(remote.sessionId, {
              ...local,
              redeemTokenHash: null,
              supportTokenHash: mergedHash,
              revokedAtMs: nextRevokedAt,
              updatedAtMs: nextUpdated
            });
            changed = true;
            applied += 1;
          }
          continue;
        }

        // Neither is revoked: active always wins over pending, but preserve newer label
        if (local.status === "active" && remote.status === "pending") {
          if (remote.updatedAtMs > local.updatedAtMs && remote.label !== local.label) {
            this.sessions.set(remote.sessionId, {
              ...local,
              label: remote.label,
              updatedAtMs: remote.updatedAtMs
            });
            changed = true;
            applied += 1;
          }
          continue;
        }
        if (remote.status === "active" && local.status === "pending") {
          const keepLocalLabel = local.updatedAtMs > remote.updatedAtMs;
          this.sessions.set(remote.sessionId, {
            ...remote,
            redeemTokenHash: null,
            label: keepLocalLabel ? local.label : remote.label,
            updatedAtMs: Math.max(local.updatedAtMs, remote.updatedAtMs)
          });
          changed = true;
          applied += 1;
          continue;
        }

        // Same non-revoked status: newer updatedAtMs wins
        if (
          remote.updatedAtMs > local.updatedAtMs ||
          (remote.updatedAtMs === local.updatedAtMs && remote.originNode > local.originNode)
        ) {
          this.sessions.set(remote.sessionId, remote);
          changed = true;
          applied += 1;
        }
      }

      if (this.pruneExpiredLocked() > 0) {
        changed = true;
      }

      if (changed) {
        await this.persistLocked();
      }
      return { changed, applied, newlyRevokedDeviceIds };
    });
  }
}

export class SupportRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweepMs = 0;

  constructor(
    private readonly maxRequests = 30,
    private readonly windowMs = 60_000,
    private readonly maxKeys = 4_096
  ) {}

  allow(ip: string, nowMs = Date.now()): boolean {
    const key = (ip || "unknown").trim() || "unknown";
    const cutoff = nowMs - this.windowMs;

    if (this.buckets.size > 512 && nowMs - this.lastSweepMs >= this.windowMs) {
      this.lastSweepMs = nowMs;
      for (const [k, stamps] of this.buckets) {
        const recent = stamps.filter(t => t > cutoff);
        if (recent.length === 0) this.buckets.delete(k);
        else this.buckets.set(k, recent);
      }
    }

    const existing = this.buckets.get(key);
    const recent = existing ? existing.filter(t => t > cutoff) : [];
    if (recent.length >= this.maxRequests) {
      this.buckets.set(key, recent);
      return false;
    }

    if (!existing && this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) this.buckets.delete(oldestKey);
    }

    recent.push(nowMs);
    this.buckets.set(key, recent);
    return true;
  }
}

export function extractClientIp(req: IncomingMessage): string {
  const remote = (req.socket?.remoteAddress || "").replace(/^::ffff:/i, "").trim();
  const isTrustedProxy = remote === "127.0.0.1" || remote === "::1";
  if (isTrustedProxy) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      // Use the rightmost entry appended by the trusted local reverse proxy (matches oauth-helpers.ts)
      const parts = xff.split(",").map(s => s.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
  }
  return remote || "unknown";
}

import { promises as fs } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MINI_USER_QUOTAS,
  DEFAULT_REBIND_TTL_MS,
  MAX_REBIND_TTL_MS,
  MINI_WS_CLOSE_CODES,
  MiniRegistrySnapshotSchema,
  MiniUserQuotasSchema,
  canonicalizeGmailForDuplicateHint,
  isUserRebindExpired,
  normalizeMiniEmail,
  normalizeMiniSlug,
  sanitizeMiniDisplayName,
  validateRegistryInvariants,
  type MiniAccessMode,
  type MiniActorId,
  type MiniClusterQuotas,
  type MiniClusterRecord,
  type MiniDeviceRecord,
  type MiniEnrollTokenRecord,
  type MiniMembershipRecord,
  type MiniPresenceSnapshot,
  type MiniRegistrySnapshot,
  type MiniRevocationEvent,
  type MiniUserQuotas,
  type MiniUserRecord
} from "../shared/mini-types.js";
import { constantTimeStringEqual, type MiniAccessModeCallerKind } from "./mini-policy.js";
import {
  mutateCreateCluster,
  mutateCreateEnrollToken,
  mutateRedeemEnrollToken,
  mutateRevokeDevice,
  mutateSetClusterAccessMode,
  mutateSetClusterQuotas,
  mutateSetClusterStatus,
  mutateSetDefaultCluster
} from "./tenant-registry-clusters.js";
import {
  AsyncFifoMutex,
  MiniRegistryError,
  PRESENCE_FILENAME,
  REGISTRY_FILENAME,
  REGISTRY_LOCK_FILENAME,
  REGISTRY_PREV_FILENAME,
  acquireLockfile,
  cleanupOrphanRegistryTemps,
  cloneSnapshot,
  generateUniqueId,
  loadRegistryFromDisk,
  persistPresenceToDisk,
  persistRegistryToDisk,
  pruneRevokedDevicesForCluster,
  sanitizeOptionalReason,
  sha256Hex,
  wrapInputError,
  type RegistryMutationOutcome
} from "./tenant-registry-store.js";

export { MiniRegistryError };

const DEFAULT_PRESENCE_FLUSH_MS = 60_000;
const MIN_REBIND_TTL_MS = 60_000;

export interface TenantRegistryOptions {
  dataDir: string;
  blockedEmails?: Iterable<string>;
  now?: () => number;
  onRevocation?: (event: MiniRevocationEvent) => void;
  presenceFlushMs?: number;
}

/**
 * Atomic, crash-safe JSON registry for Nomsod Mini's 3-level hierarchy
 * (`User -> Cluster -> Device`) with single-process lockfile, FIFO mutation serialization,
 * monotonic `revocationSeq`, and decoupled volatile `presence.json` writes.
 */
export class TenantRegistry {
  private readonly dataDir: string;
  private readonly registryPath: string;
  private readonly prevPath: string;
  private readonly lockPath: string;
  private readonly presencePath: string;
  private readonly blockedEmails: Set<string>;
  private readonly now: () => number;
  private readonly onRevocation?: (event: MiniRevocationEvent) => void;
  private readonly presenceFlushMs: number;
  private readonly mutex = new AsyncFifoMutex();

  private snapshot: MiniRegistrySnapshot;
  private presence: MiniPresenceSnapshot;
  private presenceDirty = false;
  private presenceTimer: NodeJS.Timeout | undefined;
  private closed = false;

  private constructor(
    options: TenantRegistryOptions,
    snapshot: MiniRegistrySnapshot,
    presence: MiniPresenceSnapshot
  ) {
    this.dataDir = path.resolve(options.dataDir);
    this.registryPath = path.join(this.dataDir, REGISTRY_FILENAME);
    this.prevPath = path.join(this.dataDir, REGISTRY_PREV_FILENAME);
    this.lockPath = path.join(this.dataDir, REGISTRY_LOCK_FILENAME);
    this.presencePath = path.join(this.dataDir, PRESENCE_FILENAME);
    this.blockedEmails = new Set<string>();
    for (const raw of options.blockedEmails ?? []) {
      const trimmed = raw.trim().toLowerCase();
      if (trimmed) this.blockedEmails.add(trimmed);
    }
    this.now = options.now ?? (() => Date.now());
    this.onRevocation = options.onRevocation;
    this.presenceFlushMs = Math.max(0, options.presenceFlushMs ?? DEFAULT_PRESENCE_FLUSH_MS);
    this.snapshot = snapshot;
    this.presence = presence;
  }

  static async open(options: TenantRegistryOptions): Promise<TenantRegistry> {
    const dataDir = path.resolve(options.dataDir);
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(dataDir, REGISTRY_LOCK_FILENAME);
    await acquireLockfile(lockPath);

    try {
      await cleanupOrphanRegistryTemps(dataDir);
      const { snapshot, presence, needsInitialPersist } = await loadRegistryFromDisk(dataDir);
      const instance = new TenantRegistry(options, snapshot, presence);
      if (needsInitialPersist) {
        await persistRegistryToDisk(
          instance.dataDir,
          instance.registryPath,
          instance.prevPath,
          snapshot
        );
      }
      return instance;
    } catch (err) {
      await fs.unlink(lockPath).catch(() => undefined);
      throw err;
    }
  }

  getSnapshot(): MiniRegistrySnapshot {
    return cloneSnapshot(this.snapshot);
  }

  findUserById(userId: string): MiniUserRecord | null {
    const found = this.snapshot.users.find(entry => entry.userId === userId);
    return found ? structuredClone(found) : null;
  }

  findActiveOrPendingUserByEmail(rawEmail: string): MiniUserRecord | null {
    let email: string;
    try {
      email = normalizeMiniEmail(rawEmail);
    } catch {
      return null;
    }
    const found = this.snapshot.users.find(
      entry => entry.status !== "revoked" && entry.email === email
    );
    return found ? structuredClone(found) : null;
  }

  findClusterById(clusterId: string): MiniClusterRecord | null {
    const found = this.snapshot.clusters.find(entry => entry.clusterId === clusterId);
    return found ? structuredClone(found) : null;
  }

  listClustersForUser(userId: string): MiniClusterRecord[] {
    return this.snapshot.clusters
      .filter(entry => entry.ownerUserId === userId)
      .map(entry => structuredClone(entry));
  }

  findDevice(clusterId: string, innerDeviceId: string): MiniDeviceRecord | null {
    const found = this.snapshot.devices.find(
      entry => entry.clusterId === clusterId && entry.innerDeviceId === innerDeviceId
    );
    return found ? structuredClone(found) : null;
  }

  findDeviceByToken(plaintextToken: string): MiniDeviceRecord | null {
    const hash = sha256Hex(plaintextToken);
    const found = this.snapshot.devices.find(entry =>
      constantTimeStringEqual(entry.tokenHash, hash)
    );
    return found ? structuredClone(found) : null;
  }

  getMembership(userId: string, clusterId: string): MiniMembershipRecord | null {
    const found = this.snapshot.memberships.find(
      entry => entry.userId === userId && entry.clusterId === clusterId
    );
    return found ? structuredClone(found) : null;
  }

  async inviteUser(params: {
    email: string;
    displayName: string;
    initialSlug: string;
    initialClusterName?: string;
    actorId: MiniActorId;
    quotas?: Partial<MiniUserQuotas>;
    nowMs?: number;
  }): Promise<{
    user: MiniUserRecord;
    cluster: MiniClusterRecord;
    membership: MiniMembershipRecord;
    gmailDuplicateEmails: string[];
  }> {
    const email = wrapInputError(() => normalizeMiniEmail(params.email), "invalid_email");
    if (this.blockedEmails.has(email)) {
      throw new MiniRegistryError("email_blocked", "Email address is blocked", 403);
    }
    const displayName = wrapInputError(() => sanitizeMiniDisplayName(params.displayName));
    const slug = wrapInputError(() => normalizeMiniSlug(params.initialSlug), "invalid_slug");
    const clusterName = wrapInputError(() =>
      sanitizeMiniDisplayName(
        params.initialClusterName ?? `${displayName} Primary`,
        "initialClusterName"
      )
    );
    const quotas = wrapInputError(() =>
      MiniUserQuotasSchema.parse({ ...DEFAULT_MINI_USER_QUOTAS, ...params.quotas })
    );
    const gmailKey = canonicalizeGmailForDuplicateHint(email);

    return this.mutate(next => {
      const nowMs = params.nowMs ?? this.now();
      const conflict = next.users.find(
        entry => entry.status !== "revoked" && entry.email === email
      );
      if (conflict) {
        throw new MiniRegistryError(
          "email_already_invited",
          "An active or invited user already uses this email",
          409
        );
      }
      const gmailDuplicateEmails = gmailKey
        ? next.users
            .filter(
              entry =>
                entry.status !== "revoked" &&
                canonicalizeGmailForDuplicateHint(entry.email) === gmailKey
            )
            .map(entry => entry.email)
        : [];

      const userId = generateUniqueId("usr_", new Set(next.users.map(u => u.userId)));
      const clusterId = generateUniqueId("mini_", new Set(next.clusters.map(c => c.clusterId)));

      const user: MiniUserRecord = {
        userId,
        displayName,
        email,
        googleSub: null,
        status: "invited",
        userTokenVersion: 1,
        minTokenSeq: next.revocationSeq,
        defaultClusterId: clusterId,
        canCreateClusters: false,
        quotas,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        createdBy: params.actorId
      };
      const cluster: MiniClusterRecord = {
        clusterId,
        ownerUserId: userId,
        slug,
        displayName: clusterName,
        status: "pending_activation",
        clusterTokenVersion: 1,
        minTokenSeq: next.revocationSeq,
        accessMode: "managed",
        quotas: {
          maxDevices: quotas.maxDevicesPerCluster,
          maxStorageBytes: quotas.maxStorageBytesPerCluster,
          maxFiles: quotas.maxFilesPerCluster
        },
        allowSupportGuests: false,
        ownerCanInviteMembers: false,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        createdBy: params.actorId
      };
      const membership: MiniMembershipRecord = {
        userId,
        clusterId,
        role: "owner",
        status: "active",
        membershipTokenVersion: 1,
        minTokenSeq: next.revocationSeq,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        invitedBy: params.actorId
      };

      next.users.push(user);
      next.clusters.push(cluster);
      next.memberships.push(membership);

      return {
        result: {
          user: structuredClone(user),
          cluster: structuredClone(cluster),
          membership: structuredClone(membership),
          gmailDuplicateEmails
        }
      };
    });
  }

  async completeVerifiedGoogleLogin(params: {
    email: string;
    googleSub: string;
    emailVerified: boolean;
    nowMs?: number;
  }): Promise<{ user: MiniUserRecord; firstActivation: boolean; activatedClusterIds: string[] }> {
    if (params.emailVerified !== true) {
      throw new MiniRegistryError("email_unverified", "Google email must be verified", 403);
    }
    const email = wrapInputError(() => normalizeMiniEmail(params.email), "invalid_email");
    const googleSub = params.googleSub.trim();
    if (!googleSub || googleSub.length > 255) {
      throw new MiniRegistryError("invalid_google_sub", "Invalid Google subject identifier", 400);
    }
    if (this.blockedEmails.has(email)) {
      throw new MiniRegistryError("access_denied", "Access denied", 403);
    }

    const outcome = await this.mutate<{
      kind: "ok" | "expired_rebind";
      user?: MiniUserRecord;
      firstActivation?: boolean;
      activatedClusterIds?: string[];
    }>(next => {
      const nowMs = params.nowMs ?? this.now();
      const user = next.users.find(entry => entry.status !== "revoked" && entry.email === email);
      if (!user) {
        throw new MiniRegistryError("access_denied", "Access denied", 403);
      }
      if (isUserRebindExpired(user, nowMs)) {
        next.revocationSeq += 1;
        user.status = "suspended";
        user.minTokenSeq = next.revocationSeq;
        user.userTokenVersion += 1;
        user.suspendedAtMs = nowMs;
        user.updatedAtMs = nowMs;
        user.statusReason = "rebind_window_expired";
        delete user.rebindExpiresAtMs;
        return {
          result: { kind: "expired_rebind" },
          revocationEvent: {
            kind: "user_suspended",
            revocationSeq: next.revocationSeq,
            userId: user.userId,
            clusterIds: next.clusters
              .filter(c => c.ownerUserId === user.userId && c.status !== "revoked")
              .map(c => c.clusterId),
            closeCode: MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED,
            reason: "rebind_window_expired",
            disconnectDevices: true
          }
        };
      }
      if (user.status === "suspended") {
        throw new MiniRegistryError("user_suspended", "Account is suspended", 403);
      }
      if (user.status === "invited") {
        const subConflict = next.users.find(
          entry =>
            entry.status !== "revoked" &&
            entry.userId !== user.userId &&
            entry.googleSub !== null &&
            constantTimeStringEqual(entry.googleSub, googleSub)
        );
        if (subConflict) {
          throw new MiniRegistryError(
            "google_sub_already_bound",
            "This Google account is already bound to another Mini user",
            409
          );
        }
        user.googleSub = googleSub;
        user.status = "active";
        user.verifiedAtMs = nowMs;
        user.updatedAtMs = nowMs;
        delete user.rebindExpiresAtMs;

        const activatedClusterIds: string[] = [];
        for (const cluster of next.clusters) {
          if (cluster.ownerUserId === user.userId && cluster.status === "pending_activation") {
            cluster.status = "active";
            cluster.activatedAtMs = nowMs;
            cluster.updatedAtMs = nowMs;
            activatedClusterIds.push(cluster.clusterId);
          }
        }
        return {
          result: {
            kind: "ok",
            user: structuredClone(user),
            firstActivation: true,
            activatedClusterIds
          }
        };
      }

      if (user.googleSub === null || !constantTimeStringEqual(user.googleSub, googleSub)) {
        throw new MiniRegistryError("identity_mismatch", "Google account subject mismatch", 403);
      }
      return {
        skipPersist: true,
        result: {
          kind: "ok",
          user: structuredClone(user),
          firstActivation: false,
          activatedClusterIds: []
        }
      };
    });

    if (outcome.kind === "expired_rebind" || !outcome.user) {
      throw new MiniRegistryError("user_suspended", "Re-bind window expired; account suspended", 403);
    }
    this.touchUserLogin(outcome.user.userId, params.nowMs ?? this.now());
    return {
      user: outcome.user,
      firstActivation: outcome.firstActivation ?? false,
      activatedClusterIds: outcome.activatedClusterIds ?? []
    };
  }

  async setUserStatus(params: {
    userId: string;
    status: "active" | "suspended" | "revoked";
    reason?: string;
    actorId: MiniActorId;
    nowMs?: number;
  }): Promise<MiniUserRecord> {
    const reason = sanitizeOptionalReason(params.reason);
    return this.mutate(next => {
      const nowMs = params.nowMs ?? this.now();
      const user = next.users.find(entry => entry.userId === params.userId);
      if (!user) {
        throw new MiniRegistryError("user_not_found", "User not found", 404);
      }
      if (user.status === "revoked") {
        throw new MiniRegistryError("user_revoked_terminal", "Revoked user status is terminal", 409);
      }
      const ownedNonRevoked = next.clusters.filter(
        c => c.ownerUserId === user.userId && c.status !== "revoked"
      );

      if (reason !== undefined) {
        user.statusReason = reason;
      } else {
        delete user.statusReason;
      }

      if (params.status === "active") {
        user.status =
          user.googleSub !== null && user.verifiedAtMs !== undefined ? "active" : "invited";
        delete user.suspendedAtMs;
        user.updatedAtMs = nowMs;
        return { result: structuredClone(user) };
      }

      next.revocationSeq += 1;
      const seq = next.revocationSeq;
      user.minTokenSeq = seq;
      user.userTokenVersion += 1;
      user.updatedAtMs = nowMs;
      delete user.rebindExpiresAtMs;

      if (params.status === "suspended") {
        user.status = "suspended";
        user.suspendedAtMs = nowMs;
        // Preserve individual cluster.status so independent suspensions remain intact on resume.
        return {
          result: structuredClone(user),
          revocationEvent: {
            kind: "user_suspended",
            revocationSeq: seq,
            userId: user.userId,
            clusterIds: ownedNonRevoked.map(c => c.clusterId),
            closeCode: MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED,
            reason: "cluster_suspended",
            disconnectDevices: true
          }
        };
      }

      user.status = "revoked";
      user.revokedAtMs = nowMs;
      user.revokedBy = params.actorId;
      user.defaultClusterId = null;

      const revokedClusterIds: string[] = [];
      for (const cluster of ownedNonRevoked) {
        cluster.status = "revoked";
        cluster.minTokenSeq = seq;
        cluster.clusterTokenVersion += 1;
        cluster.revokedAtMs = nowMs;
        cluster.revokedBy = params.actorId;
        cluster.updatedAtMs = nowMs;
        cluster.statusReason = reason ?? "owner_revoked";
        revokedClusterIds.push(cluster.clusterId);
      }
      const revokedClusterSet = new Set(revokedClusterIds);
      for (const device of next.devices) {
        if (device.status === "active" && revokedClusterSet.has(device.clusterId)) {
          device.status = "revoked";
          device.revokedAtMs = nowMs;
          device.revokedBy = params.actorId;
        }
      }
      for (const membership of next.memberships) {
        if (
          membership.status === "active" &&
          (membership.userId === user.userId || revokedClusterSet.has(membership.clusterId))
        ) {
          membership.status = "removed";
          membership.minTokenSeq = seq;
          membership.membershipTokenVersion += 1;
          membership.removedAtMs = nowMs;
          membership.removedBy = params.actorId;
          membership.updatedAtMs = nowMs;
        }
      }

      return {
        result: structuredClone(user),
        revocationEvent: {
          kind: "user_revoked",
          revocationSeq: seq,
          userId: user.userId,
          clusterIds: revokedClusterIds,
          closeCode: MINI_WS_CLOSE_CODES.CLUSTER_REVOKED,
          reason: "cluster_revoked",
          disconnectDevices: true
        }
      };
    });
  }

  async resetUserSub(params: {
    userId: string;
    reason: string;
    actorId: MiniActorId;
    rebindTtlMs?: number;
    revokeDevices?: boolean;
    nowMs?: number;
  }): Promise<{ user: MiniUserRecord; previousGoogleSub: string | null }> {
    const ttlMs = Math.min(
      Math.max(Math.trunc(params.rebindTtlMs ?? DEFAULT_REBIND_TTL_MS), MIN_REBIND_TTL_MS),
      MAX_REBIND_TTL_MS
    );
    const reason = wrapInputError(() => sanitizeMiniDisplayName(params.reason, "reason"));
    return this.mutate(next => {
      const nowMs = params.nowMs ?? this.now();
      const user = next.users.find(entry => entry.userId === params.userId);
      if (!user) {
        throw new MiniRegistryError("user_not_found", "User not found", 404);
      }
      if (user.status === "revoked") {
        throw new MiniRegistryError(
          "user_revoked_terminal",
          "Cannot reset google_sub on revoked user",
          409
        );
      }
      const previousGoogleSub = user.googleSub;
      next.revocationSeq += 1;
      const seq = next.revocationSeq;
      user.googleSub = null;
      delete user.verifiedAtMs;
      delete user.suspendedAtMs;
      user.status = "invited";
      user.minTokenSeq = seq;
      user.userTokenVersion += 1;
      user.rebindExpiresAtMs = nowMs + ttlMs;
      user.statusReason = reason;
      user.updatedAtMs = nowMs;

      const ownedClusterIds = next.clusters
        .filter(c => c.ownerUserId === user.userId && c.status !== "revoked")
        .map(c => c.clusterId);
      if (params.revokeDevices) {
        const ownedSet = new Set(ownedClusterIds);
        for (const device of next.devices) {
          if (device.status === "active" && ownedSet.has(device.clusterId)) {
            device.status = "revoked";
            device.revokedAtMs = nowMs;
            device.revokedBy = params.actorId;
          }
        }
        for (const clusterId of ownedClusterIds) {
          pruneRevokedDevicesForCluster(next, clusterId);
        }
      }

      return {
        result: { user: structuredClone(user), previousGoogleSub },
        revocationEvent: {
          kind: "user_sub_reset",
          revocationSeq: seq,
          userId: user.userId,
          clusterIds: ownedClusterIds,
          closeCode: params.revokeDevices
            ? MINI_WS_CLOSE_CODES.DEVICE_REVOKED
            : MINI_WS_CLOSE_CODES.SESSION_REVOKED,
          reason: "user_sub_reset",
          disconnectDevices: Boolean(params.revokeDevices)
        }
      };
    });
  }

  async deleteUnverifiedInvite(userId: string): Promise<void> {
    await this.mutate(next => {
      const user = next.users.find(entry => entry.userId === userId);
      if (!user) {
        throw new MiniRegistryError("user_not_found", "User not found", 404);
      }
      if (user.status !== "invited" || user.googleSub !== null || user.verifiedAtMs !== undefined) {
        throw new MiniRegistryError(
          "cannot_delete_verified_user",
          "Only never-verified invited users can be hard-deleted; use revoke instead",
          409
        );
      }
      const ownedClusterIds = new Set(
        next.clusters.filter(c => c.ownerUserId === userId).map(c => c.clusterId)
      );
      if (next.devices.some(d => ownedClusterIds.has(d.clusterId))) {
        throw new MiniRegistryError(
          "cannot_delete_user_with_devices",
          "Cannot hard-delete invite with enrolled devices; use revoke instead",
          409
        );
      }
      next.users = next.users.filter(u => u.userId !== userId);
      next.clusters = next.clusters.filter(c => !ownedClusterIds.has(c.clusterId));
      next.memberships = next.memberships.filter(
        m => m.userId !== userId && !ownedClusterIds.has(m.clusterId)
      );
      next.enrollTokens = next.enrollTokens.filter(t => !ownedClusterIds.has(t.clusterId));
      return { result: undefined };
    });
  }

  async createCluster(params: {
    ownerUserId: string;
    slug: string;
    displayName: string;
    actorId: MiniActorId;
    nowMs?: number;
  }): Promise<MiniClusterRecord> {
    return this.mutate(next =>
      mutateCreateCluster(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async setDefaultCluster(
    userId: string,
    clusterId: string | null,
    nowMs?: number
  ): Promise<MiniUserRecord> {
    return this.mutate(next =>
      mutateSetDefaultCluster(next, userId, clusterId, nowMs ?? this.now())
    );
  }

  async setClusterStatus(params: {
    userId: string;
    clusterId: string;
    status: "active" | "suspended" | "revoked";
    reason?: string;
    actorId: MiniActorId;
    nowMs?: number;
  }): Promise<MiniClusterRecord> {
    return this.mutate(next =>
      mutateSetClusterStatus(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async setClusterAccessMode(params: {
    userId: string;
    clusterId: string;
    callerKind: MiniAccessModeCallerKind;
    accessMode: MiniAccessMode;
    onDemandGrantExpiresAtMs?: number;
    nowMs?: number;
  }): Promise<MiniClusterRecord> {
    return this.mutate(next =>
      mutateSetClusterAccessMode(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async setClusterQuotas(params: {
    userId: string;
    clusterId: string;
    quotas: Partial<MiniClusterQuotas>;
    nowMs?: number;
  }): Promise<MiniClusterRecord> {
    return this.mutate(next =>
      mutateSetClusterQuotas(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async createEnrollToken(params: {
    userId: string;
    clusterId: string;
    actorId: MiniActorId;
    label?: string;
    ttlMs?: number;
    nowMs?: number;
  }): Promise<{ plaintextToken: string; record: MiniEnrollTokenRecord }> {
    return this.mutate(next =>
      mutateCreateEnrollToken(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async redeemEnrollToken(params: {
    plaintextToken: string;
    innerDeviceId: string;
    displayName: string;
    platform: string;
    nowMs?: number;
  }): Promise<{
    deviceToken: string;
    device: MiniDeviceRecord;
    cluster: MiniClusterRecord;
    wireDeviceId: string;
  }> {
    return this.mutate(next =>
      mutateRedeemEnrollToken(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async revokeDevice(params: {
    userId: string;
    clusterId: string;
    innerDeviceId: string;
    actorId: MiniActorId;
    nowMs?: number;
  }): Promise<MiniDeviceRecord> {
    return this.mutate(next =>
      mutateRevokeDevice(next, { ...params, nowMs: params.nowMs ?? this.now() })
    );
  }

  async sweepExpiredRebinds(nowMs = this.now()): Promise<string[]> {
    const events: MiniRevocationEvent[] = [];
    const suspendedIds = await this.mutate<string[]>(next => {
      const expired = next.users.filter(user => isUserRebindExpired(user, nowMs));
      if (expired.length === 0) {
        return { skipPersist: true, result: [] };
      }
      for (const user of expired) {
        next.revocationSeq += 1;
        user.status = "suspended";
        user.minTokenSeq = next.revocationSeq;
        user.userTokenVersion += 1;
        user.suspendedAtMs = nowMs;
        user.updatedAtMs = nowMs;
        user.statusReason = "rebind_window_expired";
        delete user.rebindExpiresAtMs;
        events.push({
          kind: "user_suspended",
          revocationSeq: next.revocationSeq,
          userId: user.userId,
          clusterIds: next.clusters
            .filter(c => c.ownerUserId === user.userId && c.status !== "revoked")
            .map(c => c.clusterId),
          closeCode: MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED,
          reason: "rebind_window_expired",
          disconnectDevices: true
        });
      }
      return { result: expired.map(u => u.userId) };
    });
    for (const event of events) {
      this.onRevocation?.(event);
    }
    return suspendedIds;
  }

  touchDeviceSeen(wireDeviceId: string, nowMs = this.now()): void {
    this.presence.deviceLastSeenAtMs[wireDeviceId] = Math.trunc(nowMs);
    this.schedulePresenceFlush();
  }

  touchUserLogin(userId: string, nowMs = this.now()): void {
    this.presence.userLastLoginAtMs[userId] = Math.trunc(nowMs);
    this.schedulePresenceFlush();
  }

  getPresence(): MiniPresenceSnapshot {
    return structuredClone(this.presence);
  }

  async flushPresence(): Promise<void> {
    if (!this.presenceDirty) return;
    this.presenceDirty = false;
    await persistPresenceToDisk(this.presencePath, this.presence);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.presenceTimer) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = undefined;
    }
    await this.flushPresence();
    await fs.unlink(this.lockPath).catch(() => undefined);
  }

  private schedulePresenceFlush(): void {
    this.presenceDirty = true;
    if (this.closed || this.presenceTimer || this.presenceFlushMs === 0) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = undefined;
      void this.flushPresence();
    }, this.presenceFlushMs);
    this.presenceTimer.unref();
  }

  private async mutate<T>(mutator: (next: MiniRegistrySnapshot) => RegistryMutationOutcome<T>): Promise<T> {
    if (this.closed) {
      throw new MiniRegistryError("registry_closed", "Registry is closed", 500);
    }
    return this.mutex.run(async () => {
      const next = cloneSnapshot(this.snapshot);
      const outcome = mutator(next);
      if (outcome.skipPersist) {
        return outcome.result;
      }
      next.revision = this.snapshot.revision + 1;
      const schemaCheck = MiniRegistrySnapshotSchema.safeParse(next);
      if (!schemaCheck.success) {
        throw new MiniRegistryError(
          "invariant_violation",
          `Refusing to persist invalid snapshot: ${schemaCheck.error.issues[0]?.message ?? "schema error"}`,
          500
        );
      }
      const violations = validateRegistryInvariants(next);
      if (violations.length > 0) {
        throw new MiniRegistryError(
          "invariant_violation",
          `Refusing to persist snapshot invariant violation: ${violations[0]}`,
          500
        );
      }
      await persistRegistryToDisk(this.dataDir, this.registryPath, this.prevPath, next);
      this.snapshot = next;
      if (outcome.revocationEvent) {
        this.onRevocation?.(outcome.revocationEvent);
      }
      return outcome.result;
    });
  }
}

import { z } from "zod";

export const MINI_SCHEMA_VERSION = 1 as const;

export const MINI_USER_ID_RE = /^usr_[a-f0-9]{12}$/;
export const MINI_CLUSTER_ID_HEX_RE = /^mini_[a-f0-9]{12}$/;
export const MINI_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
export const MINI_INNER_DEVICE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const MINI_SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const MINI_ACTOR_ID_RE = /^(?:usr_[a-f0-9]{12}|admin:[^\s\u0000-\u001f]{1,320}|system)$/;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const DISALLOWED_EMAIL_CHARS_RE = /[^\u0021-\u007e]/;
const BASIC_EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const BASIC_EMAIL_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const NESTED_DEVICE_PREFIXES = ["ssh_", "support_", "mini_"] as const;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

export const MINI_WS_CLOSE_CODES = {
  CLUSTER_SUSPENDED: 4003,
  CLUSTER_REVOKED: 4004,
  DEVICE_REVOKED: 4005,
  SESSION_REVOKED: 4008,
  AGENT_VERSION_UNSUPPORTED: 4009
} as const;

export type MiniWsCloseCode = (typeof MINI_WS_CLOSE_CODES)[keyof typeof MINI_WS_CLOSE_CODES];

export const DEFAULT_MINI_USER_QUOTAS = {
  maxClusters: 3,
  maxDevicesPerCluster: 5,
  maxStorageBytesPerCluster: 524_288_000,
  maxFilesPerCluster: 10_000
} as const;

export const MAX_REVOKED_DEVICES_PER_CLUSTER = 50;
export const DEFAULT_ENROLL_TTL_MS = 10 * 60_000;
export const MAX_ENROLL_TTL_MS = 15 * 60_000;
export const DEFAULT_REBIND_TTL_MS = 20 * 60_000;
export const MAX_REBIND_TTL_MS = 30 * 60_000;
export const MAX_ON_DEMAND_GRANT_TTL_MS = 24 * 60 * 60_000;
export const MINI_STORAGE_BLOCK_BYTES = 4_096;
export const MINI_WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const MINI_WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
export const MINI_DEFAULT_MAX_SOCKETS = 256;
export const MINI_DEFAULT_MAX_HOT_TENANTS = 16;
export const MINI_DEFAULT_IDLE_EVICT_MS = 15 * 60_000;
export const MINI_DEFAULT_MAX_CONCURRENT_EXPORTS = 2;
export const MINI_DEFAULT_MAX_EXPORTS_PER_CLUSTER = 1;

export type MiniActorId = `usr_${string}` | `admin:${string}` | "system";

export const MINI_USER_STATUSES = ["invited", "active", "suspended", "revoked"] as const;
export type MiniUserStatus = (typeof MINI_USER_STATUSES)[number];

export const MINI_CLUSTER_STATUSES = [
  "pending_activation",
  "active",
  "suspended",
  "revoked"
] as const;
export type MiniClusterStatus = (typeof MINI_CLUSTER_STATUSES)[number];
export type MiniEffectiveClusterStatus = MiniClusterStatus;

export const MINI_ACCESS_MODES = ["managed", "on-demand", "disabled"] as const;
export type MiniAccessMode = (typeof MINI_ACCESS_MODES)[number];

export const MINI_MEMBERSHIP_ROLES = ["owner", "member"] as const;
export type MiniMembershipRole = (typeof MINI_MEMBERSHIP_ROLES)[number];

export const MINI_MEMBERSHIP_STATUSES = ["active", "removed"] as const;
export type MiniMembershipStatus = (typeof MINI_MEMBERSHIP_STATUSES)[number];

export const MINI_DEVICE_STATUSES = ["active", "revoked"] as const;
export type MiniDeviceStatus = (typeof MINI_DEVICE_STATUSES)[number];

export const MINI_SURFACES = ["main", "main-mini-proxy", "mini-admin", "mini-portal"] as const;
export type MiniSurfaceName = (typeof MINI_SURFACES)[number];

export const MINI_AUTH_CHANNELS = ["main-ed25519", "mini-admin-cf", "kksm2-cli"] as const;
export type MiniAuthChannel = (typeof MINI_AUTH_CHANNELS)[number];

export function isValidMiniInnerDeviceId(raw: string): boolean {
  if (!MINI_INNER_DEVICE_ID_RE.test(raw)) return false;
  if (raw === "." || raw === "..") return false;
  if (raw.includes(":") || raw.includes("/") || raw.includes("\\")) return false;
  for (const prefix of NESTED_DEVICE_PREFIXES) {
    if (raw.startsWith(prefix)) return false;
  }
  return true;
}

export function normalizeMiniEmail(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320) {
    throw new Error("Invalid email length");
  }
  if (DISALLOWED_EMAIL_CHARS_RE.test(trimmed)) {
    throw new Error("Email contains disallowed whitespace, control, or non-ASCII characters");
  }
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) {
    throw new Error("Email must contain exactly one '@'");
  }
  const lower = trimmed.toLowerCase();
  const local = lower.slice(0, atIndex);
  const domain = lower.slice(atIndex + 1);
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw new Error("Email local part has invalid dot placement");
  }
  if (!BASIC_EMAIL_LOCAL_RE.test(local) || !BASIC_EMAIL_DOMAIN_RE.test(domain)) {
    throw new Error("Email format is invalid");
  }
  return `${local}@${domain}`;
}

/**
 * Returns a dot/plus-folded key for @gmail.com / @googlemail.com addresses
 * strictly for non-blocking Admin duplicate warnings at invite time.
 * Never use this as an auth or lookup key across arbitrary Google Workspace domains.
 */
export function canonicalizeGmailForDuplicateHint(normalizedEmail: string): string | null {
  const atIndex = normalizedEmail.indexOf("@");
  if (atIndex <= 0) return null;
  const local = normalizedEmail.slice(0, atIndex);
  const domain = normalizedEmail.slice(atIndex + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") {
    return null;
  }
  const plusIndex = local.indexOf("+");
  const base = (plusIndex >= 0 ? local.slice(0, plusIndex) : local).replace(/\./g, "");
  return base ? `${base}@gmail.com` : null;
}

export function sanitizeMiniDisplayName(raw: string, fieldLabel = "displayName"): string {
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (cleaned.length < 1 || cleaned.length > 80) {
    throw new Error(`${fieldLabel} must be between 1 and 80 printable characters`);
  }
  return cleaned;
}

export function normalizeMiniSlug(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (!MINI_SLUG_RE.test(lower)) {
    throw new Error("slug must match lowercase alphanumeric hyphen format (1-48 chars)");
  }
  return lower;
}

export function isSemverAtLeast(version: string, minVersion: string): boolean {
  const cur = SEMVER_RE.exec(version.trim());
  const min = SEMVER_RE.exec(minVersion.trim());
  if (!cur || !min) return false;
  for (let i = 1; i <= 3; i += 1) {
    const a = Number(cur[i]);
    const b = Number(min[i]);
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

const actorIdSchema = z
  .string()
  .regex(MINI_ACTOR_ID_RE, "Invalid Mini actor identifier") as z.ZodType<MiniActorId>;

const nonNegInt = z.number().int().nonnegative();
const posInt = z.number().int().positive();

export const MiniUserQuotasSchema = z
  .object({
    maxClusters: posInt.max(100),
    maxDevicesPerCluster: posInt.max(100),
    maxStorageBytesPerCluster: posInt.max(100 * 1024 * 1024 * 1024),
    maxFilesPerCluster: posInt.max(1_000_000)
  })
  .strict();

export type MiniUserQuotas = z.infer<typeof MiniUserQuotasSchema>;

export const MiniClusterQuotasSchema = z
  .object({
    maxDevices: posInt.max(100),
    maxStorageBytes: posInt.max(100 * 1024 * 1024 * 1024),
    maxFiles: posInt.max(1_000_000)
  })
  .strict();

export type MiniClusterQuotas = z.infer<typeof MiniClusterQuotasSchema>;

export const MiniUserRecordSchema = z
  .object({
    userId: z.string().regex(MINI_USER_ID_RE),
    displayName: z.string().min(1).max(80),
    email: z.string().min(3).max(320),
    googleSub: z.string().min(1).max(255).nullable(),
    status: z.enum(MINI_USER_STATUSES),
    userTokenVersion: posInt,
    minTokenSeq: nonNegInt,
    defaultClusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE).nullable(),
    canCreateClusters: z.boolean(),
    quotas: MiniUserQuotasSchema,
    rebindExpiresAtMs: nonNegInt.optional(),
    createdAtMs: nonNegInt,
    updatedAtMs: nonNegInt,
    createdBy: actorIdSchema,
    verifiedAtMs: nonNegInt.optional(),
    suspendedAtMs: nonNegInt.optional(),
    revokedAtMs: nonNegInt.optional(),
    revokedBy: actorIdSchema.optional(),
    statusReason: z.string().max(240).optional()
  })
  .strict();

export type MiniUserRecord = z.infer<typeof MiniUserRecordSchema>;

export const MiniClusterRecordSchema = z
  .object({
    clusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE),
    ownerUserId: z.string().regex(MINI_USER_ID_RE),
    slug: z.string().regex(MINI_SLUG_RE),
    displayName: z.string().min(1).max(80),
    status: z.enum(MINI_CLUSTER_STATUSES),
    clusterTokenVersion: posInt,
    minTokenSeq: nonNegInt,
    accessMode: z.enum(MINI_ACCESS_MODES),
    onDemandGrantExpiresAtMs: nonNegInt.optional(),
    quotas: MiniClusterQuotasSchema,
    allowSupportGuests: z.literal(false),
    ownerCanInviteMembers: z.literal(false),
    createdAtMs: nonNegInt,
    updatedAtMs: nonNegInt,
    createdBy: actorIdSchema,
    activatedAtMs: nonNegInt.optional(),
    suspendedAtMs: nonNegInt.optional(),
    revokedAtMs: nonNegInt.optional(),
    revokedBy: actorIdSchema.optional(),
    statusReason: z.string().max(240).optional()
  })
  .strict();

export type MiniClusterRecord = z.infer<typeof MiniClusterRecordSchema>;

export const MiniMembershipRecordSchema = z
  .object({
    userId: z.string().regex(MINI_USER_ID_RE),
    clusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE),
    role: z.enum(MINI_MEMBERSHIP_ROLES),
    status: z.enum(MINI_MEMBERSHIP_STATUSES),
    membershipTokenVersion: posInt,
    minTokenSeq: nonNegInt,
    createdAtMs: nonNegInt,
    updatedAtMs: nonNegInt,
    invitedBy: actorIdSchema,
    removedAtMs: nonNegInt.optional(),
    removedBy: actorIdSchema.optional()
  })
  .strict();

export type MiniMembershipRecord = z.infer<typeof MiniMembershipRecordSchema>;

export const MiniDeviceRecordSchema = z
  .object({
    clusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE),
    innerDeviceId: z.string().refine(isValidMiniInnerDeviceId, "Invalid innerDeviceId"),
    displayName: z.string().min(1).max(80),
    platform: z.string().min(1).max(64),
    tokenHash: z.string().regex(MINI_SHA256_HEX_RE),
    status: z.enum(MINI_DEVICE_STATUSES),
    enrolledAtMs: nonNegInt,
    enrolledBy: actorIdSchema,
    revokedAtMs: nonNegInt.optional(),
    revokedBy: actorIdSchema.optional(),
    lastAgentVersion: z.string().max(64).optional()
  })
  .strict();

export type MiniDeviceRecord = z.infer<typeof MiniDeviceRecordSchema>;

export const MiniEnrollTokenRecordSchema = z
  .object({
    tokenHash: z.string().regex(MINI_SHA256_HEX_RE),
    clusterId: z.string().regex(MINI_CLUSTER_ID_HEX_RE),
    createdBy: actorIdSchema,
    issuedAtSeq: nonNegInt,
    label: z.string().max(80).optional(),
    createdAtMs: nonNegInt,
    expiresAtMs: nonNegInt,
    usedAtMs: nonNegInt.optional(),
    usedByDeviceId: z.string().max(100).optional()
  })
  .strict();

export type MiniEnrollTokenRecord = z.infer<typeof MiniEnrollTokenRecordSchema>;

export const MiniRegistrySnapshotSchema = z
  .object({
    schemaVersion: z.literal(MINI_SCHEMA_VERSION),
    revision: nonNegInt,
    revocationSeq: nonNegInt,
    users: z.array(MiniUserRecordSchema),
    clusters: z.array(MiniClusterRecordSchema),
    memberships: z.array(MiniMembershipRecordSchema),
    devices: z.array(MiniDeviceRecordSchema),
    enrollTokens: z.array(MiniEnrollTokenRecordSchema)
  })
  .strict();

export type MiniRegistrySnapshot = z.infer<typeof MiniRegistrySnapshotSchema>;

export const MiniPresenceSnapshotSchema = z
  .object({
    deviceLastSeenAtMs: z.record(z.string(), nonNegInt),
    userLastLoginAtMs: z.record(z.string(), nonNegInt)
  })
  .strict();

export type MiniPresenceSnapshot = z.infer<typeof MiniPresenceSnapshotSchema>;

export interface MiniTokenClaims {
  tokenId: string;
  userId: string;
  googleSub: string;
  issuedAtSeq: number;
  userTokenVersion: number;
  boundClusterId?: string;
  clusterTokenVersion?: number;
  membershipTokenVersion?: number;
}

export interface MiniRevocationEvent {
  kind:
    | "user_suspended"
    | "user_revoked"
    | "user_sub_reset"
    | "cluster_suspended"
    | "cluster_revoked"
    | "device_revoked"
    | "membership_removed";
  revocationSeq: number;
  userId?: string;
  clusterIds: readonly string[];
  innerDeviceId?: string;
  closeCode: MiniWsCloseCode;
  reason: string;
  disconnectDevices: boolean;
}

export function isUserRebindExpired(
  user: Pick<MiniUserRecord, "status" | "rebindExpiresAtMs">,
  nowMs: number
): boolean {
  return (
    user.status === "invited" &&
    user.rebindExpiresAtMs !== undefined &&
    nowMs > user.rebindExpiresAtMs
  );
}

export function computeEffectiveClusterStatus(
  cluster: Pick<MiniClusterRecord, "status">,
  owner: Pick<MiniUserRecord, "status" | "rebindExpiresAtMs">,
  nowMs: number
): MiniEffectiveClusterStatus {
  if (cluster.status === "revoked" || owner.status === "revoked") {
    return "revoked";
  }
  if (
    cluster.status === "suspended" ||
    owner.status === "suspended" ||
    isUserRebindExpired(owner, nowMs)
  ) {
    return "suspended";
  }
  if (cluster.status === "pending_activation" || owner.status === "invited") {
    return "pending_activation";
  }
  return "active";
}

export function createEmptyRegistrySnapshot(): MiniRegistrySnapshot {
  return {
    schemaVersion: MINI_SCHEMA_VERSION,
    revision: 0,
    revocationSeq: 0,
    users: [],
    clusters: [],
    memberships: [],
    devices: [],
    enrollTokens: []
  };
}

export function validateRegistryInvariants(snapshot: MiniRegistrySnapshot): string[] {
  const violations: string[] = [];
  const usersById = new Map<string, MiniUserRecord>();
  const activeEmails = new Set<string>();
  const activeGoogleSubs = new Set<string>();

  for (const user of snapshot.users) {
    if (usersById.has(user.userId)) {
      violations.push(`duplicate userId ${user.userId}`);
    }
    usersById.set(user.userId, user);
    try {
      const normalized = normalizeMiniEmail(user.email);
      if (normalized !== user.email) {
        violations.push(`non-normalized email for ${user.userId}`);
      }
    } catch {
      violations.push(`invalid email for ${user.userId}`);
    }
    if (user.minTokenSeq > snapshot.revocationSeq) {
      violations.push(`user ${user.userId} minTokenSeq exceeds revocationSeq`);
    }
    if (user.status === "active" && (user.googleSub === null || user.verifiedAtMs === undefined)) {
      violations.push(`active user ${user.userId} missing googleSub or verifiedAtMs`);
    }
    if (user.status === "revoked" && user.defaultClusterId !== null) {
      violations.push(`revoked user ${user.userId} must have null defaultClusterId`);
    }
    if (user.status !== "revoked") {
      if (activeEmails.has(user.email)) {
        violations.push(`duplicate non-revoked email ${user.email}`);
      }
      activeEmails.add(user.email);
      if (user.googleSub !== null) {
        if (activeGoogleSubs.has(user.googleSub)) {
          violations.push(`duplicate non-revoked googleSub for ${user.userId}`);
        }
        activeGoogleSubs.add(user.googleSub);
      }
    }
  }

  const clustersById = new Map<string, MiniClusterRecord>();
  const activeOwnerSlugs = new Set<string>();
  for (const cluster of snapshot.clusters) {
    if (clustersById.has(cluster.clusterId)) {
      violations.push(`duplicate clusterId ${cluster.clusterId}`);
    }
    clustersById.set(cluster.clusterId, cluster);
    const owner = usersById.get(cluster.ownerUserId);
    if (!owner) {
      violations.push(`cluster ${cluster.clusterId} references missing owner ${cluster.ownerUserId}`);
    }
    if (cluster.minTokenSeq > snapshot.revocationSeq) {
      violations.push(`cluster ${cluster.clusterId} minTokenSeq exceeds revocationSeq`);
    }
    if (cluster.status !== "revoked") {
      if (owner && owner.status === "revoked") {
        violations.push(`non-revoked cluster ${cluster.clusterId} owned by revoked user ${owner.userId}`);
      }
      const slugKey = `${cluster.ownerUserId}:${cluster.slug}`;
      if (activeOwnerSlugs.has(slugKey)) {
        violations.push(`duplicate non-revoked cluster slug ${slugKey}`);
      }
      activeOwnerSlugs.add(slugKey);
    }
  }

  const membershipKeys = new Set<string>();
  const activeMembershipKeys = new Set<string>();
  const activeOwnerCounts = new Map<string, number>();

  for (const membership of snapshot.memberships) {
    const key = `${membership.userId}:${membership.clusterId}`;
    if (membershipKeys.has(key)) {
      violations.push(`duplicate membership ${key}`);
    }
    membershipKeys.add(key);
    if (!usersById.has(membership.userId)) {
      violations.push(`membership ${key} references missing user`);
    }
    const cluster = clustersById.get(membership.clusterId);
    if (!cluster) {
      violations.push(`membership ${key} references missing cluster`);
    }
    if (membership.minTokenSeq > snapshot.revocationSeq) {
      violations.push(`membership ${key} minTokenSeq exceeds revocationSeq`);
    }
    if (membership.status === "active") {
      if (membership.role !== "owner") {
        violations.push(`active non-owner membership ${key} forbidden in v2.1 single-owner mode`);
      }
      if (cluster && membership.role === "owner") {
        if (cluster.ownerUserId !== membership.userId) {
          violations.push(`owner membership ${key} diverges from cluster.ownerUserId`);
        }
        activeOwnerCounts.set(
          cluster.clusterId,
          (activeOwnerCounts.get(cluster.clusterId) ?? 0) + 1
        );
      }
      activeMembershipKeys.add(key);
    }
  }

  for (const cluster of snapshot.clusters) {
    if (cluster.status !== "revoked") {
      const count = activeOwnerCounts.get(cluster.clusterId) ?? 0;
      if (count !== 1) {
        violations.push(`non-revoked cluster ${cluster.clusterId} must have exactly 1 active owner membership (got ${count})`);
      }
    }
  }

  for (const user of snapshot.users) {
    if (user.defaultClusterId !== null) {
      const cluster = clustersById.get(user.defaultClusterId);
      if (!cluster || cluster.status === "revoked") {
        violations.push(`user ${user.userId} defaultClusterId ${user.defaultClusterId} missing or revoked`);
      } else if (!activeMembershipKeys.has(`${user.userId}:${cluster.clusterId}`)) {
        violations.push(`user ${user.userId} lacks active membership for defaultClusterId ${cluster.clusterId}`);
      }
    }
  }

  const deviceKeys = new Set<string>();
  const deviceTokenHashes = new Set<string>();
  for (const device of snapshot.devices) {
    const cluster = clustersById.get(device.clusterId);
    if (!cluster) {
      violations.push(`device ${device.clusterId}:${device.innerDeviceId} references missing cluster`);
    }
    if (!isValidMiniInnerDeviceId(device.innerDeviceId)) {
      violations.push(`device ${device.clusterId}:${device.innerDeviceId} has invalid innerDeviceId`);
    }
    const key = `${device.clusterId}:${device.innerDeviceId}`;
    if (deviceKeys.has(key)) {
      violations.push(`duplicate device ${key}`);
    }
    deviceKeys.add(key);
    if (deviceTokenHashes.has(device.tokenHash)) {
      violations.push(`duplicate device tokenHash on ${key}`);
    }
    deviceTokenHashes.add(device.tokenHash);
    if (device.status === "active" && cluster && cluster.status === "revoked") {
      violations.push(`active device ${key} belongs to revoked cluster`);
    }
  }

  const enrollTokenHashes = new Set<string>();
  for (const token of snapshot.enrollTokens) {
    if (!clustersById.has(token.clusterId)) {
      violations.push(`enrollToken references missing cluster ${token.clusterId}`);
    }
    if (enrollTokenHashes.has(token.tokenHash)) {
      violations.push("duplicate enrollToken tokenHash");
    }
    enrollTokenHashes.add(token.tokenHash);
    if (token.issuedAtSeq > snapshot.revocationSeq) {
      violations.push(`enrollToken for ${token.clusterId} issuedAtSeq exceeds revocationSeq`);
    }
  }

  return violations;
}

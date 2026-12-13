import { formatMiniDeviceId } from "../shared/device-visibility.js";
import {
  DEFAULT_ENROLL_TTL_MS,
  MAX_ENROLL_TTL_MS,
  MINI_WS_CLOSE_CODES,
  MiniClusterQuotasSchema,
  computeEffectiveClusterStatus,
  isValidMiniInnerDeviceId,
  normalizeMiniSlug,
  sanitizeMiniDisplayName,
  type MiniAccessMode,
  type MiniActorId,
  type MiniClusterQuotas,
  type MiniClusterRecord,
  type MiniDeviceRecord,
  type MiniEnrollTokenRecord,
  type MiniRegistrySnapshot,
  type MiniUserRecord
} from "../shared/mini-types.js";
import {
  constantTimeStringEqual,
  validateAccessModeTransition,
  type MiniAccessModeCallerKind
} from "./mini-policy.js";
import {
  MiniRegistryError,
  generateOpaqueSecret,
  generateUniqueId,
  pruneRevokedDevicesForCluster,
  sanitizeOptionalReason,
  sha256Hex,
  wrapInputError,
  type RegistryMutationOutcome
} from "./tenant-registry-store.js";

const MIN_ENROLL_TTL_MS = 30_000;

export function mutateCreateCluster(
  next: MiniRegistrySnapshot,
  params: {
    ownerUserId: string;
    slug: string;
    displayName: string;
    actorId: MiniActorId;
    nowMs: number;
  }
): RegistryMutationOutcome<MiniClusterRecord> {
  const slug = wrapInputError(() => normalizeMiniSlug(params.slug), "invalid_slug");
  const displayName = wrapInputError(() => sanitizeMiniDisplayName(params.displayName));
  const { nowMs } = params;

  const owner = next.users.find(entry => entry.userId === params.ownerUserId);
  if (!owner || owner.status === "revoked") {
    throw new MiniRegistryError("user_not_found", "Owner user not found or revoked", 404);
  }
  const ownedActiveCount = next.clusters.filter(
    c => c.ownerUserId === owner.userId && c.status !== "revoked"
  ).length;
  if (ownedActiveCount >= owner.quotas.maxClusters) {
    throw new MiniRegistryError(
      "max_clusters_exceeded",
      `User reached maxClusters quota (${owner.quotas.maxClusters})`,
      409
    );
  }
  const slugTaken = next.clusters.some(
    c => c.ownerUserId === owner.userId && c.status !== "revoked" && c.slug === slug
  );
  if (slugTaken) {
    throw new MiniRegistryError("slug_already_exists", `Slug "${slug}" already in use`, 409);
  }

  const isVerified = owner.googleSub !== null && owner.verifiedAtMs !== undefined;
  const clusterId = generateUniqueId("mini_", new Set(next.clusters.map(c => c.clusterId)));
  const cluster: MiniClusterRecord = {
    clusterId,
    ownerUserId: owner.userId,
    slug,
    displayName,
    status: isVerified ? "active" : "pending_activation",
    clusterTokenVersion: 1,
    minTokenSeq: next.revocationSeq,
    accessMode: "managed",
    quotas: {
      maxDevices: owner.quotas.maxDevicesPerCluster,
      maxStorageBytes: owner.quotas.maxStorageBytesPerCluster,
      maxFiles: owner.quotas.maxFilesPerCluster
    },
    allowSupportGuests: false,
    ownerCanInviteMembers: false,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    createdBy: params.actorId,
    ...(isVerified ? { activatedAtMs: nowMs } : {})
  };
  next.clusters.push(cluster);
  next.memberships.push({
    userId: owner.userId,
    clusterId,
    role: "owner",
    status: "active",
    membershipTokenVersion: 1,
    minTokenSeq: next.revocationSeq,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    invitedBy: params.actorId
  });
  if (owner.defaultClusterId === null) {
    owner.defaultClusterId = clusterId;
    owner.updatedAtMs = nowMs;
  }
  return { result: structuredClone(cluster) };
}

export function mutateSetDefaultCluster(
  next: MiniRegistrySnapshot,
  userId: string,
  clusterId: string | null,
  nowMs: number
): RegistryMutationOutcome<MiniUserRecord> {
  const user = next.users.find(entry => entry.userId === userId);
  if (!user || user.status === "revoked") {
    throw new MiniRegistryError("user_not_found", "User not found", 404);
  }
  if (clusterId !== null) {
    const cluster = next.clusters.find(c => c.clusterId === clusterId);
    if (!cluster || cluster.ownerUserId !== userId) {
      throw new MiniRegistryError("cluster_not_found", "Cluster not found", 404);
    }
    if (cluster.status === "revoked") {
      throw new MiniRegistryError("cluster_revoked", "Cannot set revoked cluster as default", 409);
    }
  }
  user.defaultClusterId = clusterId;
  user.updatedAtMs = nowMs;
  return { result: structuredClone(user) };
}

export function mutateSetClusterStatus(
  next: MiniRegistrySnapshot,
  params: {
    userId: string;
    clusterId: string;
    status: "active" | "suspended" | "revoked";
    reason?: string;
    actorId: MiniActorId;
    nowMs: number;
  }
): RegistryMutationOutcome<MiniClusterRecord> {
  const { nowMs } = params;
  const reason = sanitizeOptionalReason(params.reason);
  const cluster = next.clusters.find(
    c => c.clusterId === params.clusterId && c.ownerUserId === params.userId
  );
  if (!cluster) {
    throw new MiniRegistryError("cluster_not_found", "Cluster not found for user", 404);
  }
  if (cluster.status === "revoked") {
    throw new MiniRegistryError("cluster_revoked_terminal", "Revoked cluster status is terminal", 409);
  }
  const owner = next.users.find(u => u.userId === cluster.ownerUserId);
  if (!owner) {
    throw new MiniRegistryError("owner_not_found", "Cluster owner missing", 500);
  }

  if (reason !== undefined) {
    cluster.statusReason = reason;
  } else {
    delete cluster.statusReason;
  }

  if (params.status === "active") {
    cluster.status =
      owner.googleSub !== null && owner.verifiedAtMs !== undefined
        ? "active"
        : "pending_activation";
    delete cluster.suspendedAtMs;
    cluster.updatedAtMs = nowMs;
    return { result: structuredClone(cluster) };
  }

  next.revocationSeq += 1;
  const seq = next.revocationSeq;
  cluster.minTokenSeq = seq;
  cluster.clusterTokenVersion += 1;
  cluster.updatedAtMs = nowMs;

  if (params.status === "suspended") {
    cluster.status = "suspended";
    cluster.suspendedAtMs = nowMs;
    // Keep owner.defaultClusterId pinned so /mcp fails closed and recovers cleanly on resume.
    return {
      result: structuredClone(cluster),
      revocationEvent: {
        kind: "cluster_suspended",
        revocationSeq: seq,
        clusterIds: [cluster.clusterId],
        closeCode: MINI_WS_CLOSE_CODES.CLUSTER_SUSPENDED,
        reason: "cluster_suspended",
        disconnectDevices: true
      }
    };
  }

  cluster.status = "revoked";
  cluster.revokedAtMs = nowMs;
  cluster.revokedBy = params.actorId;
  for (const user of next.users) {
    if (user.defaultClusterId === cluster.clusterId) {
      user.defaultClusterId = null;
      user.updatedAtMs = nowMs;
    }
  }
  for (const device of next.devices) {
    if (device.clusterId === cluster.clusterId && device.status === "active") {
      device.status = "revoked";
      device.revokedAtMs = nowMs;
      device.revokedBy = params.actorId;
    }
  }
  for (const membership of next.memberships) {
    if (membership.clusterId === cluster.clusterId && membership.status === "active") {
      membership.status = "removed";
      membership.minTokenSeq = seq;
      membership.membershipTokenVersion += 1;
      membership.removedAtMs = nowMs;
      membership.removedBy = params.actorId;
      membership.updatedAtMs = nowMs;
    }
  }
  return {
    result: structuredClone(cluster),
    revocationEvent: {
      kind: "cluster_revoked",
      revocationSeq: seq,
      clusterIds: [cluster.clusterId],
      closeCode: MINI_WS_CLOSE_CODES.CLUSTER_REVOKED,
      reason: "cluster_revoked",
      disconnectDevices: true
    }
  };
}

export function mutateSetClusterAccessMode(
  next: MiniRegistrySnapshot,
  params: {
    userId: string;
    clusterId: string;
    callerKind: MiniAccessModeCallerKind;
    accessMode: MiniAccessMode;
    onDemandGrantExpiresAtMs?: number;
    nowMs: number;
  }
): RegistryMutationOutcome<MiniClusterRecord> {
  const { nowMs } = params;
  const cluster = next.clusters.find(
    c => c.clusterId === params.clusterId && c.ownerUserId === params.userId
  );
  if (!cluster) {
    throw new MiniRegistryError("cluster_not_found", "Cluster not found for user", 404);
  }
  if (cluster.status === "revoked") {
    throw new MiniRegistryError("cluster_revoked_terminal", "Cluster is revoked", 409);
  }
  const check = validateAccessModeTransition({
    callerKind: params.callerKind,
    currentMode: cluster.accessMode,
    currentExpiresAtMs: cluster.onDemandGrantExpiresAtMs,
    nextMode: params.accessMode,
    nextExpiresAtMs: params.onDemandGrantExpiresAtMs,
    nowMs
  });
  if (!check.ok) {
    throw new MiniRegistryError(
      check.code,
      `Access mode transition denied (${check.code})`,
      check.httpStatus
    );
  }
  cluster.accessMode = params.accessMode;
  if (check.normalizedExpiresAtMs !== undefined) {
    cluster.onDemandGrantExpiresAtMs = check.normalizedExpiresAtMs;
  } else {
    delete cluster.onDemandGrantExpiresAtMs;
  }
  cluster.updatedAtMs = nowMs;
  return { result: structuredClone(cluster) };
}

export function mutateSetClusterQuotas(
  next: MiniRegistrySnapshot,
  params: {
    userId: string;
    clusterId: string;
    quotas: Partial<MiniClusterQuotas>;
    nowMs: number;
  }
): RegistryMutationOutcome<MiniClusterRecord> {
  const cluster = next.clusters.find(
    c => c.clusterId === params.clusterId && c.ownerUserId === params.userId
  );
  if (!cluster) {
    throw new MiniRegistryError("cluster_not_found", "Cluster not found for user", 404);
  }
  cluster.quotas = wrapInputError(() =>
    MiniClusterQuotasSchema.parse({ ...cluster.quotas, ...params.quotas })
  );
  cluster.updatedAtMs = params.nowMs;
  return { result: structuredClone(cluster) };
}

export function mutateCreateEnrollToken(
  next: MiniRegistrySnapshot,
  params: {
    userId: string;
    clusterId: string;
    actorId: MiniActorId;
    label?: string;
    ttlMs?: number;
    nowMs: number;
  }
): RegistryMutationOutcome<{ plaintextToken: string; record: MiniEnrollTokenRecord }> {
  const ttlMs = Math.min(
    Math.max(Math.trunc(params.ttlMs ?? DEFAULT_ENROLL_TTL_MS), MIN_ENROLL_TTL_MS),
    MAX_ENROLL_TTL_MS
  );
  const label =
    params.label !== undefined
      ? wrapInputError(() => sanitizeMiniDisplayName(params.label ?? "", "label"))
      : undefined;
  const { nowMs } = params;

  const cluster = next.clusters.find(
    c => c.clusterId === params.clusterId && c.ownerUserId === params.userId
  );
  if (!cluster) {
    throw new MiniRegistryError("cluster_not_found", "Cluster not found for user", 404);
  }
  const owner = next.users.find(u => u.userId === cluster.ownerUserId);
  if (!owner) {
    throw new MiniRegistryError("owner_not_found", "Owner missing", 500);
  }
  const effective = computeEffectiveClusterStatus(cluster, owner, nowMs);
  if (effective !== "active") {
    throw new MiniRegistryError(`cluster_${effective}`, `Cluster is ${effective}`, 403);
  }

  next.enrollTokens = next.enrollTokens.filter(
    t => t.expiresAtMs > nowMs && t.usedAtMs === undefined
  );
  const { plaintext, tokenHash } = generateOpaqueSecret("nme_");
  const record: MiniEnrollTokenRecord = {
    tokenHash,
    clusterId: cluster.clusterId,
    createdBy: params.actorId,
    issuedAtSeq: next.revocationSeq,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    ...(label !== undefined ? { label } : {})
  };
  next.enrollTokens.push(record);
  return { result: { plaintextToken: plaintext, record: structuredClone(record) } };
}

export function mutateRedeemEnrollToken(
  next: MiniRegistrySnapshot,
  params: {
    plaintextToken: string;
    innerDeviceId: string;
    displayName: string;
    platform: string;
    nowMs: number;
  }
): RegistryMutationOutcome<{
  deviceToken: string;
  device: MiniDeviceRecord;
  cluster: MiniClusterRecord;
  wireDeviceId: string;
}> {
  if (!params.plaintextToken.startsWith("nme_")) {
    throw new MiniRegistryError("invalid_enroll_token", "Invalid enrollment token", 403);
  }
  if (!isValidMiniInnerDeviceId(params.innerDeviceId)) {
    throw new MiniRegistryError("invalid_device_id", "Invalid innerDeviceId format", 400);
  }
  const displayName = wrapInputError(() => sanitizeMiniDisplayName(params.displayName));
  const platform = wrapInputError(() =>
    sanitizeMiniDisplayName(params.platform, "platform")
  ).slice(0, 64);
  const presentedHash = sha256Hex(params.plaintextToken);
  const { nowMs } = params;

  const token = next.enrollTokens.find(entry =>
    constantTimeStringEqual(entry.tokenHash, presentedHash)
  );
  if (!token) {
    throw new MiniRegistryError("invalid_enroll_token", "Invalid enrollment token", 403);
  }
  if (token.usedAtMs !== undefined) {
    throw new MiniRegistryError("enroll_token_used", "Enrollment token already redeemed", 403);
  }
  if (nowMs > token.expiresAtMs) {
    throw new MiniRegistryError("enroll_token_expired", "Enrollment token expired", 403);
  }
  const cluster = next.clusters.find(c => c.clusterId === token.clusterId);
  if (!cluster) {
    throw new MiniRegistryError("cluster_not_found", "Cluster not found", 404);
  }
  const owner = next.users.find(u => u.userId === cluster.ownerUserId);
  if (!owner) {
    throw new MiniRegistryError("owner_not_found", "Owner not found", 500);
  }
  const effective = computeEffectiveClusterStatus(cluster, owner, nowMs);
  if (effective !== "active") {
    throw new MiniRegistryError(`cluster_${effective}`, `Cluster is ${effective}`, 403);
  }

  let requiredSeq = Math.max(cluster.minTokenSeq, owner.minTokenSeq);
  if (token.createdBy.startsWith("usr_")) {
    const creator = next.users.find(u => u.userId === token.createdBy);
    if (!creator || creator.status !== "active") {
      throw new MiniRegistryError("enroll_token_revoked", "Token creator is no longer active", 403);
    }
    requiredSeq = Math.max(requiredSeq, creator.minTokenSeq);
  }
  if (token.issuedAtSeq < requiredSeq) {
    throw new MiniRegistryError("enroll_token_revoked", "Enrollment token was invalidated", 403);
  }

  const activeDeviceCount = next.devices.filter(
    d => d.clusterId === cluster.clusterId && d.status === "active"
  ).length;
  if (activeDeviceCount >= cluster.quotas.maxDevices) {
    throw new MiniRegistryError(
      "max_devices_exceeded",
      `Cluster reached maxDevices quota (${cluster.quotas.maxDevices})`,
      409
    );
  }

  const existingIdx = next.devices.findIndex(
    d => d.clusterId === cluster.clusterId && d.innerDeviceId === params.innerDeviceId
  );
  if (existingIdx >= 0 && next.devices[existingIdx]?.status === "active") {
    throw new MiniRegistryError("device_id_exists", "Active device with this ID already exists", 409);
  }
  if (existingIdx >= 0) {
    next.devices.splice(existingIdx, 1);
  }

  const { plaintext: deviceToken, tokenHash } = generateOpaqueSecret("nmd_");
  const device: MiniDeviceRecord = {
    clusterId: cluster.clusterId,
    innerDeviceId: params.innerDeviceId,
    displayName,
    platform,
    tokenHash,
    status: "active",
    enrolledAtMs: nowMs,
    enrolledBy: token.createdBy
  };
  const wireDeviceId = formatMiniDeviceId(cluster.clusterId, device.innerDeviceId);
  token.usedAtMs = nowMs;
  token.usedByDeviceId = wireDeviceId;
  next.devices.push(device);

  return {
    result: {
      deviceToken,
      device: structuredClone(device),
      cluster: structuredClone(cluster),
      wireDeviceId
    }
  };
}

export function mutateRevokeDevice(
  next: MiniRegistrySnapshot,
  params: {
    userId: string;
    clusterId: string;
    innerDeviceId: string;
    actorId: MiniActorId;
    nowMs: number;
  }
): RegistryMutationOutcome<MiniDeviceRecord> {
  const { nowMs } = params;
  const cluster = next.clusters.find(
    c => c.clusterId === params.clusterId && c.ownerUserId === params.userId
  );
  if (!cluster) {
    throw new MiniRegistryError("cluster_not_found", "Cluster not found for user", 404);
  }
  const device = next.devices.find(
    d => d.clusterId === cluster.clusterId && d.innerDeviceId === params.innerDeviceId
  );
  if (!device) {
    throw new MiniRegistryError("device_not_found", "Device not found", 404);
  }
  if (device.status === "revoked") {
    return { skipPersist: true, result: structuredClone(device) };
  }
  device.status = "revoked";
  device.revokedAtMs = nowMs;
  device.revokedBy = params.actorId;
  const copy = structuredClone(device);
  pruneRevokedDevicesForCluster(next, cluster.clusterId);
  return {
    result: copy,
    revocationEvent: {
      kind: "device_revoked",
      revocationSeq: next.revocationSeq,
      clusterIds: [cluster.clusterId],
      innerDeviceId: device.innerDeviceId,
      closeCode: MINI_WS_CLOSE_CODES.DEVICE_REVOKED,
      reason: "device_revoked",
      disconnectDevices: true
    }
  };
}
